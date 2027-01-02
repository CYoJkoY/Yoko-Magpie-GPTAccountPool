import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { accountHealth } from "../lib/account-health.mjs";
import { credentialSummary, normalizeCredentials } from "../lib/account-credentials.mjs";
import { appendAccountAudit, readAccountAudit } from "../lib/account-audit.mjs";
import { mergeAccountMeta, normalizeAccountMeta } from "../lib/account-meta.mjs";
import { createManager, InputError } from "../lib/manager.mjs";
import { readVault } from "../lib/pool-vault.mjs";
import { decodeFile, firstColumn, parseBatch } from "../lib/import-format.mjs";

const roots = [];
test("browser storage imports preserve encrypted web context rather than truncating it to a token", async () => {
  const path = await root();
  const manager = createManager(path);
  const session = { email: "browser-import@example.org", userAgent: "Test browser/1.0", storageState: { cookies: [
    { name: "__Secure-next-auth.session-token", value: "browser-session-value", domain: ".chatgpt.com", path: "/", expires: -1, secure: true },
    { name: "oai-did", value: "browser-device", domain: "chatgpt.com", path: "/", expires: -1, secure: true },
  ], origins: [{ origin: "https://chatgpt.com", localStorage: [{ name: "unrelated", value: "do-not-import" }] }] } };
  const result = await manager.apply({ action: "import", revision: "", group: "normal", emails: JSON.stringify(session) });
  const { rows } = await readVault(path);
  assert.equal(rows[0].email, session.email);
  const stored = JSON.parse(rows[0].credentials.webSession);
  assert.equal(stored.cookies[0].value, "browser-session-value");
  assert.equal(stored.userAgent, session.userAgent);
  assert.equal(JSON.stringify(rows).includes("do-not-import"), false);
  assert.equal(JSON.stringify(result).includes("browser-session-value"), false);
  assert.equal(credentialSummary(rows[0].credentials).state, "unverified");
  const withToken = parseBatch(JSON.stringify({ ...session, accessToken: "session-access", user: { email: session.email.toUpperCase() } }));
  assert.deepEqual(withToken.errors, []);
  assert.equal(withToken.records[0].credentials.webAccessToken, "session-access");
  assert.ok(withToken.records[0].credentials.webSession);
  assert.equal(parseBatch(JSON.stringify({ ...session, user: { email: "different@example.org" } })).records.length, 0);
  assert.equal(parseBatch(JSON.stringify({ ...session, userAgent: undefined })).records.length, 0);
});

test("official web-session JSON imports as isolated web credentials and never replaces Codex credentials", async () => {
  const path = await root();
  const manager = createManager(path);
  const email = "web-import@example.org";
  const existing = { password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP", accessToken: "synthetic-codex-access", refreshToken: "synthetic-codex-refresh" };
  await manager.apply({ action: "import", revision: "", group: "normal", emails: JSON.stringify({ email, credentials: existing }) });
  const session = { user: { email: email.toUpperCase(), name: "Not retained" }, accessToken: "synthetic-web-access",
    expires: "2099-01-01T00:00:00Z", account: { id: "synthetic-web-account", planType: "free" }, authProvider: "auth0",
    credentials: { refreshToken: "must-not-be-imported" } };
  const batch = parseBatch(JSON.stringify(session));
  assert.deepEqual(batch.errors, []);
  assert.equal(batch.records[0].email, email);
  assert.deepEqual(batch.records[0].credentials, { webAccessToken: session.accessToken,
    webExpiresAt: "2099-01-01T00:00:00.000Z", webAccountId: "synthetic-web-account" });
  const result = await manager.apply({ action: "import", revision: (await manager.snapshot()).revision,
    group: "normal", updateCredentials: true, emails: JSON.stringify(session) });
  assert.equal(result.changed, 1);
  const stored = (await readVault(path)).rows[0];
  assert.deepEqual(stored.credentials, { ...existing, ...batch.records[0].credentials });
  const publicView = JSON.stringify(await manager.snapshot());
  assert.equal(publicView.includes(session.accessToken), false);
  assert.equal(publicView.includes(existing.password), false);
  assert.equal(publicView.includes("must-not-be-imported"), false);
  assert.equal(publicView.includes("Not retained"), false);
  assert.equal(credentialSummary(batch.records[0].credentials, Date.parse("2100-01-01T00:00:00Z")).state, "expired");
});

test("web-session batches validate emails, token values, expiry and safe diagnostics", () => {
  const session = { user: { email: "web-batch@example.org" }, accessToken: "synthetic-web-access", expires: "2099-01-01T00:00:00Z" };
  const second = { ...session, user: { email: "second@example.org" } };
  assert.equal(parseBatch(JSON.stringify([session, second])).records.length, 2);
  assert.equal(parseBatch([session, second].map(value => JSON.stringify(value)).join("\n")).records.length, 2);
  for (const value of [{ ...session, user: {} }, { ...session, email: "other@example.org" },
    { ...session, accessToken: "" }, { ...session, accessToken: 42 }, { ...session, expires: "not-a-date" },
    { ...session, account: { id: 42 } }, { ...session, accessToken: "unsafe\nvalue" }]) {
    const batch = parseBatch(JSON.stringify(value));
    assert.equal(batch.records.length, 0);
    assert.equal(batch.errors.length, 1);
    assert.equal(JSON.stringify(batch.errors).includes(session.accessToken), false);
  }
});

async function root() {
  const path = await mkdtemp(join(tmpdir(), "gptpool-"));
  roots.push(path);
  return path;
}
afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

async function register(manager, emails, group = "normal") {
  const before = await manager.snapshot();
  return manager.apply({ action: "import", revision: before.revision, emails, group });
}

test("imports TXT, CSV, TSV, JSON and JSONL with metadata and first-wins deduplication", async () => {
  const manager = createManager(await root());
  await register(manager, "one@example.org,two@example.org");
  const csv = '\uFEFF邮箱,分组,标签,备注\r\nthree@example.org,备用组,"alpha,Alpha,乙","A, ""quoted""\r\nline"\r\nONE@example.org,备用组,override,override';
  assert.equal((await register(manager, csv)).skipped, 1);
  await register(manager, "note\temail\tgroup\r\nTSV\tfour@example.org\tnormal\r\n");
  await register(manager, JSON.stringify({ accounts: [{ email: "five@example.org", tags: ["JSON"] }] }), "burner");
  await register(manager, '{"email":"six@example.org"}\n{"email":"seven@example.org","group":"burner"}');
  const rows = (await manager.snapshot()).accounts;
  assert.equal(rows.length, 7);
  assert.equal(rows[0].group, "normal");
  assert.equal(rows[0].meta.note, "");
  assert.equal(rows[2].group, "burner");
  assert.deepEqual(rows[2].meta.tags, ["alpha", "乙"]);
  assert.equal(rows[2].meta.note, 'A, "quoted"\nline');
  assert.equal(rows[3].meta.note, "TSV");
  assert.equal(rows[4].group, "burner");
  assert.deepEqual(rows[4].meta.tags, ["JSON"]);
  assert.equal(rows[6].group, "burner");
});

test("preview uses source line numbers, counts case-insensitive duplicates and limits batches", () => {
  const sample = parseBatch('\nemail,note\nfirst@example.org,"A\nB"\nFIRST@example.org,ignored\nbad,value', "normal");
  assert.equal(sample.format, "CSV");
  assert.equal(sample.duplicates, 1);
  assert.deepEqual(sample.counts, { normal: 1, burner: 0 });
  assert.match(sample.errors[0], /第 6 行/);
  assert.equal(parseBatch('["a@example.org", "b@example.org"]', "normal").records.length, 2);
  assert.equal(parseBatch("a@example.org\n".repeat(500), "normal").records.length, 500);
  assert.throws(() => parseBatch("a@example.org\n".repeat(501), "normal"), /500/);
  assert.throws(() => parseBatch("测".repeat(90000), "normal"), /256/);
});

test("spreadsheet imports preserve trailing empty cells and resolve blank groups", () => {
  const tsv = parseBatch("\uFEFF\nemail\tgroup\ttags\tnote\r\na@example.org\t\tteam\t", "burner");
  assert.deepEqual(tsv.records, [{ email: "a@example.org", group: "burner", tags: ["team"], note: "" }]);
  const csv = parseBatch('email;tags;note\na@example.org;first,second;"a;b"');
  assert.deepEqual(csv.records[0].tags, ["first", "second"]);
  assert.equal(csv.records[0].note, "a;b");
  const lines = parseBatch('\n{"email":"ok@example.org"}\nnot-json\n{"email":"two@example.org"}');
  assert.equal(lines.records.length, 2);
  assert.match(lines.errors[0], /第 3 行/);
  assert.throws(() => parseBatch("[]"), /500/);
  assert.throws(() => parseBatch('{"email":"ok@example.org"}\n'.repeat(501)), /500/);
});

test("malformed or unsupported fields reject the entire import without changing the vault", async () => {
  const manager = createManager(await root());
  const initial = await manager.snapshot();
  for (const sample of [
    'email,note\nname@example.org,"unfinished', 'email,邮箱\nfoo@example.org,bar@example.org',
    'email,unknown_field\nname@example.org,unsupported', 'email,group\nname@example.org,other',
    '["first@example.org",{"email":"second@example.org","disabled":true}]',
    '{"email":"name@example.org","tags":[false]}', '{"email":"first@example.org"}\ninvalid',
    'email,group\nname@example.org', JSON.stringify([{ email: "name@example.org", note: "x".repeat(241) }]),
  ]) await assert.rejects(register(manager, sample), InputError);
  assert.equal((await manager.snapshot()).revision, initial.revision);
});

test("dash tables, labeled fields and first-column cleanup keep only registry metadata", async () => {
  const dashed = parseBatch("账号----分组----标签----备注\nfirst@example.org----备用----设计----待核对\nsecond@example.org------------首次");
  assert.equal(dashed.format, "分隔表");
  assert.deepEqual(dashed.records[0], { email: "first@example.org", group: "burner", tags: ["设计"], note: "待核对" });
  assert.equal(dashed.records[1].group, "normal");
  assert.equal(dashed.records[1].note, "首次");
  const omitted = parseBatch("账号----分组----标签----备注\nomitted@example.org------------仅标签");
  assert.deepEqual(omitted.records, [{ email: "omitted@example.org", group: "normal", tags: [], note: "仅标签" }]);
  assert.throws(() => parseBatch("账号----分组\noversized@example.org-----备用"), /分隔符过长/);
  const mixed = parseBatch("账号--分组--标签--备注\nmixed@example.org---备用--设计----混用分隔符");
  assert.deepEqual(mixed.records, [{ email: "mixed@example.org", group: "burner", tags: ["设计"], note: "混用分隔符" }]);
  const labeled = parseBatch("邮箱：third@example.org | 分组：常用 | 标签：测试, 核对");
  assert.equal(labeled.format, "字段文本");
  assert.deepEqual(labeled.records, [{ email: "third@example.org", group: "normal", tags: ["测试", "核对"], note: "" }]);
  const repeated = parseBatch("fourth@example.org\nFourth@example.org");
  assert.deepEqual(repeated.duplicateRows, [{ line: 2, first: 1 }]);
  const tagged = parseBatch("fifth@example.org", "normal", " 12月 批次 ");
  assert.deepEqual(tagged.records[0].tags, ["12月 批次"]);
  const cleanup = firstColumn("# seller list\nsixth@example.org--------2FA----{{SECRET_ab12cd34}}\nseventh@example.org----{{TOKEN_cd56ef78}}");
  assert.deepEqual(cleanup, { text: "sixth@example.org\nseventh@example.org", count: 2 });
  assert.equal(firstColumn("missing@example.org\nnot-an-address"), null);
  assert.equal(firstColumn("eighth@example.org,ninth@example.org"), null);
  assert.deepEqual(firstColumn("tenth@example.org,{{TOKEN_ab12cd34}}\neleventh@example.org----{{SECRET_cd56ef78}}"), {
    text: "tenth@example.org\neleventh@example.org",
    count: 2,
  });
  assert.match(parseBatch("账号----分组\nbad----备用").errors[0], /邮箱格式不正确/);
  assert.throws(() => parseBatch("sixth@example.org", "normal", "a,b"), /批次标签/);
  const manager = createManager(await root());
  await register(manager, cleanup.text);
  const stored = await manager.snapshot();
  assert.equal(stored.accounts.length, 2);
  assert.doesNotMatch(JSON.stringify(stored.accounts), /----2FA|{{SECRET_ab12cd34}}|{{TOKEN_cd56ef78}}/);
});

test("headerless seller rows preserve passwords and all recognized optional columns", () => {
  const secret = { password: "synthetic-test-only", totp: "JBSWY3DPEHPK3PXP", accessToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature", refreshToken: "rt_test-only", mailUrl: "https://mail.example.org/inbox" };
  const separator = "-".repeat(4);
  const result = parseBatch([
    ["seller1@example.org", secret.password, secret.totp, secret.accessToken, secret.refreshToken, secret.mailUrl].join(separator),
    ["seller2@example.org", secret.password].join("-".repeat(2)),
    "# seller batch",
    ["seller3@example.org", secret.password].join("-".repeat(3)),
    ["seller4@example.org", secret.password, secret.totp, secret.mailUrl].join(separator),
    ["seller5@example.org", secret.password, secret.totp, secret.refreshToken, secret.accessToken].join(separator),
  ].join("\n"));
  assert.deepEqual(result.records.map(row => row.email), [
    "seller1@example.org",
    "seller2@example.org",
    "seller3@example.org",
    "seller4@example.org",
    "seller5@example.org",
  ]);
  assert.equal(result.credentialRows, 5);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.records[0].credentials, secret);
  assert.deepEqual(result.records[3].credentials, { password: secret.password, totp: secret.totp, mailUrl: secret.mailUrl });
  assert.deepEqual(result.records[4].credentials, { password: secret.password, totp: secret.totp, accessToken: secret.accessToken, refreshToken: secret.refreshToken });
  const ambiguous = parseBatch(["seller6@example.org", secret.password, "ambiguous-value-09"].join(separator));
  assert.equal(ambiguous.records.length, 0);
  assert.match(ambiguous.errors[0], /第 3 列/);
  for (const sample of [
    ["seller7@example.org", secret.password, secret.totp, "unknown-value"].join(separator),
    ["seller8@example.org", secret.password, secret.totp, secret.accessToken, secret.accessToken].join(separator),
    ["seller9@example.org", secret.password, secret.totp, secret.mailUrl, secret.mailUrl].join(separator),
  ]) {
    const rejected = parseBatch(sample);
    assert.equal(rejected.records.length, 0);
    assert.equal(rejected.errors.length, 1);
  }
  for (const fields of [
    [secret.password, "", secret.accessToken, secret.refreshToken],
    [secret.password, secret.accessToken, secret.refreshToken],
    [secret.password, secret.mailUrl],
  ]) {
    const parsed = parseBatch(["optional@example.org", ...fields].join(separator));
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.records[0].credentials.password, secret.password);
    assert.equal(Object.hasOwn(parsed.records[0].credentials, "totp"), false);
  }
});

test("100 seller records import without rejecting later source lines", async () => {
  const manager = createManager(await root());
  const password = "synthetic-batch-password";
  const totp = "JBSWY3DPEHPK3PXP";
  const emails = Array.from({ length: 100 }, (_, index) => `batch${index}@example.org----${password}----${totp}`).join("\n");
  const preview = parseBatch(emails);
  assert.equal(preview.records.length, 100);
  assert.equal(preview.credentialRows, 100);
  assert.deepEqual(preview.errors, []);
  const result = await manager.apply({ action: "import", revision: "", emails, group: "normal" });
  assert.equal(result.changed, 100);
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.registeredCount, 100);
  assert.ok(snapshot.accounts.every(account => account.auth.state === "login-required"));
  assert.equal(JSON.stringify(snapshot).includes(password), false);
  assert.equal(JSON.stringify(snapshot).includes(totp), false);
});

test("mixed address lists preserve source lines and never extract part of an invalid line", () => {
  const source = ["# Team", "", "// Updated", "邮箱：One＠Example．org，two@example.org；three@example.org",
    "1. <four@example.org> mailto:five@example.org", "• six@example.org、seven@example.org | ONE@example.org",
    "valid@example.org,unrecognized", "Email Address = eight@example.org", '"nine@example.org"\tten@example.org'].join("\r\n");
  const result = parseBatch(source, "burner");
  assert.equal(result.format, "TXT");
  assert.equal(result.duplicates, 1);
  assert.equal(result.counts.burner, 10);
  assert.deepEqual(result.errorLines, [7]);
  assert.match(result.errors[0], /第 7 行/);
  assert.doesNotMatch(JSON.stringify(result), /valid@example|unrecognized|Team/);
  assert.throws(() => parseBatch("# Only comments\n// skip"), /未找到记录/);
  assert.throws(() => parseBatch("a@example.org，".repeat(501)), /500/);
});

test("spreadsheet aliases, delimiter hints and Markdown preserve metadata and line numbers", async () => {
  const manager = createManager(await root());
  const table = '# Roster\nsep=;\n"E-mail Address";Group Name;Labels;Remarks\nfirst@example.org;burner;"red,blue";"note; text\n# preserved"';
  assert.equal((await register(manager, table)).changed, 1);
  const markdown = "| 邮箱 | 分组 |\n|:---|---:|\n| second@example.org | 备用 |";
  assert.equal(parseBatch(markdown).format, "Markdown");
  await register(manager, markdown);
  await register(manager, "備註，電子郵件，分組\n樣例，third@example.org，常用組");
  const rows = (await manager.snapshot()).accounts;
  assert.equal(rows[0].meta.note, "note; text\n# preserved");
  assert.deepEqual(rows[0].meta.tags, ["red", "blue"]);
  assert.equal(rows[1].group, "burner");
  assert.equal(rows[2].meta.note, "樣例");
  assert.deepEqual(parseBatch(markdown + "\n| invalid | 常用 |").errorLines, [4]);
  assert.throws(() => parseBatch("E-mail,email_address\na@example.org,b@example.org"), /表头/);
  assert.throws(() => parseBatch("邮箱|未知\na@example.org|unexpected"), /表头/);
});

test("JSON wrappers accept only a single array and keep the record field allowlist", () => {
  for (const key of ["accounts", "items", "data", "records", "emails"]) {
    const values = [{ email_address: "first@example.org", labels: ["green"], notes: "OK" }, "second@example.org"];
    const { records } = parseBatch(JSON.stringify({ [key]: values }));
    assert.equal(records.length, 2);
    assert.equal(records[0].note, "OK");
    assert.deepEqual(records[0].tags, ["green"]);
    assert.throws(() => parseBatch(JSON.stringify({ [key]: values, extra: true })), /数组/);
  }
  const lines = parseBatch('# list\n{"email":"ok@example.org"}\n// next\n{"email":"skip@example.org","unknown":"private"}');
  assert.equal(lines.format, "JSONL");
  assert.deepEqual(lines.errorLines, [4]);
  assert.doesNotMatch(JSON.stringify(lines), /skip@example|private/);
});

test("UTF-8 and BOM-marked UTF-16 files decode consistently without silent replacement", () => {
  const source = "邮箱\t备注\r\na@example.org\t资料";
  const little = Buffer.from("\uFEFF" + source, "utf16le");
  for (const bytes of [Buffer.from(source), little, Buffer.from(little).swap16()]) {
    assert.equal(decodeFile(Uint8Array.from(bytes).buffer), source);
  }
  assert.throws(() => decodeFile(Uint8Array.of(255, 254, 65).buffer));
  assert.throws(() => decodeFile(Uint8Array.of(97, 0, 98).buffer));
});

async function writeSource(path, rows) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()]);
  const source = JSON.stringify({ version: 1, iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
  await writeFile(join(path, "master.key"), key);
  await writeFile(join(path, "pool.enc.json"), source);
  return { key, source };
}

test("normalizes metadata without changing pause timestamps", () => {
  const paused = normalizeAccountMeta({ note: "  test  ", tags: ["A", "a", "b"], disabled: true, disabledAt: "2026-01-01T00:00:00Z" });
  assert.deepEqual(paused.tags, ["A", "b"]);
  assert.equal(mergeAccountMeta(paused, { disabled: true }).disabledAt, paused.disabledAt);
  assert.equal(mergeAccountMeta(paused, { disabled: false }).disabledAt, null);
  assert.equal(normalizeAccountMeta({ note: "x".repeat(300) }).note.length, 240);
});

test("explicit sync preserves supported credentials for new records without modifying the source", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "first@example.com");
  const current = await manager.snapshot();
  await manager.apply({ action: "meta", ids: [current.accounts[0].id], tags: "old", note: "keep", revision: current.revision });
  const { key, source } = await writeSource(path, [
    { email: "First@example.com", group: "burner" },
    { email: "new@example.com", group: "burner", password: "synthetic-sync-password", refreshToken: "rt_synthetic-sync", meta: { note: "private" }, other: "private" },
  ]);
  const sync = async () => manager.apply({ action: "sync", revision: (await manager.snapshot()).revision });
  assert.equal((await manager.snapshot()).registeredCount, 1);
  assert.deepEqual(await sync(), { changed: 1, skipped: 1 });
  assert.deepEqual(await sync(), { changed: 0, skipped: 2 });
  const { rows } = await readVault(path);
  assert.equal(rows[0].meta.note, "keep");
  assert.equal(rows[0].group, "normal");
  assert.equal(rows[1].group, "burner");
  assert.deepEqual(rows[1].credentials, { password: "synthetic-sync-password", refreshToken: "rt_synthetic-sync" });
  assert.equal(JSON.stringify(await manager.snapshot()).includes("synthetic-sync"), false);
  assert.equal(JSON.stringify(rows).includes("private"), false);
  assert.equal(await readFile(join(path, "pool.enc.json"), "utf8"), source);
  assert.deepEqual(await readFile(join(path, "master.key")), key);
  await writeFile(join(path, "master.key"), randomBytes(32));
  await assert.rejects(sync(), InputError);
  assert.equal((await manager.snapshot()).registeredCount, 2);
});

test("sync rejects an invalid batch without partially importing records", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "first@example.com");
  const before = await manager.snapshot();
  await writeSource(path, [{ email: "second@example.com" }, { email: "third@example" }]);
  await assert.rejects(manager.apply({ action: "sync", revision: before.revision }), InputError);
  assert.equal((await readVault(path)).revision, before.revision);
  assert.equal((await manager.audit()).length, 1);
});

test("parallel writes with the same revision cannot overwrite one another", async () => {
  const path = await root();
  const writes = ["first", "second"].map(name => createManager(path).apply({
    action: "import", group: "normal", revision: "", emails: `${name}@example.org`,
  }));
  const outcomes = await Promise.allSettled(writes);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(result => result.status === "rejected").reason.status, 409);
  assert.equal((await readVault(path)).rows.length, 1);
});

test("a damaged vault cannot be replaced with an empty registry", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "test@example.com");
  const file = join(path, "manager.enc.json");
  const blob = JSON.parse(await readFile(file, "utf8"));
  blob.tag = Buffer.alloc(16).toString("base64");
  await writeFile(file, JSON.stringify(blob));
  await assert.rejects(manager.snapshot());
  await assert.rejects(manager.apply({ action: "import", group: "normal", revision: "", emails: "new@example.org" }));
  assert.equal(await readFile(file, "utf8"), JSON.stringify(blob));
});

test("audit file rolls over at 200 entries, newest first", async () => {
  const path = await root();
  const entries = Array.from({ length: 200 }, (_, count) => JSON.stringify({ action: "group", details: { count } }));
  const file = join(path, "account-audit.jsonl");
  await writeFile(file, entries.join("\n"));
  await appendAccountAudit({ action: "pause", details: { count: 200 } }, { root: path });
  const rows = await readAccountAudit({ root: path, limit: 300 });
  assert.equal(rows[0].details.count, 200);
  assert.equal(rows.at(-1).details.count, 1);
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 200);
});

test("an oversized audit file is preserved and a completed save reports a warning", async () => {
  const path = await root();
  const manager = createManager(path);
  const file = join(path, "account-audit.jsonl");
  const content = " ".repeat(256 * 1024 + 1);
  await writeFile(file, content);
  const result = await register(manager, "first@example.com");
  assert.match(result.warning, /已保存/);
  assert.equal((await manager.snapshot()).registeredCount, 1);
  assert.equal(await readFile(file, "utf8"), content);
  await rm(file);
  await register(manager, "second@example.com");
  assert.equal((await manager.audit()).length, 1);
});

test("health separates unknown, paused, and measured accounts", () => {
  assert.deepEqual(accountHealth({}), { score: null, level: "unknown", reasons: [] });
  assert.deepEqual(accountHealth({ meta: { disabled: true }, successCalls: 0 }), { score: null, level: "paused", reasons: [] });
  const health = accountHealth({ quotaStatus: "limited", successCalls: 1, failCalls: 3, consecutiveFails: 3 }, { nowMs: Date.parse("2026-01-01T00:00:00Z") });
  assert.equal(health.level, "critical");
  assert.deepEqual(health.reasons.map(reason => reason.code), ["limited", "failure_rate", "consecutive_failures"]);
});

test("audit keeps facts only and stays bounded", async () => {
  const path = await root();
  await appendAccountAudit({
    action: "meta", at: "2026-01-01T00:00:00Z",
    details: { count: 2, note: "secret", email: "person@example.com", token: "abc", updated: -1 },
  }, { root: path });
  const [entry] = await readAccountAudit({ root: path });
  assert.deepEqual(entry.details, { count: 2 });
  assert.equal((await readFile(join(path, "account-audit.jsonl"), "utf8")).includes("person@example.com"), false);
  assert.equal(await readAccountAudit({ root: path, limit: 9999 }).then(rows => rows.length), 1);
});

test("import encrypts emails and masks the public snapshot", async () => {
  const path = await root();
  const manager = createManager(path);
  assert.deepEqual(await register(manager, "Person@Example.com\nother@example.org\nperson@example.com"), { changed: 2, skipped: 1 });
  const source = await readFile(join(path, "manager.enc.json"), "utf8");
  assert.equal(source.includes("person@example.com"), false);
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.accounts.length, 2);
  assert.equal(snapshot.accounts[0].email.includes("person@example.com"), false);
  assert.equal(snapshot.accounts[0].id.length, 32);
  assert.equal((await readVault(path)).rows.length, 2);
  assert.equal((await register(manager, "person@example.com")).changed, 0);
});

test("credential validation never includes input secrets in errors", () => {
  const normalized = normalizeCredentials({
    password: "  synthetic password  ",
    totp: "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP",
    expiresAt: 1767225600,
  });
  assert.equal(normalized.password, "  synthetic password  ");
  assert.equal(normalized.totp, "JBSWY3DPEHPK3PXP");
  assert.equal(normalized.expiresAt, "2026-01-01T00:00:00.000Z");
  for (const value of [
    { password: "secret\nline" }, { totp: "not-a-valid-secret!" },
    { mailUrl: "https://secret-user:secret-password@example.org" },
    { accessToken: "secret".repeat(6000) }, { expiresAt: "secret-date" },
    { password: "secret-one", pwd: "secret-two" }, { unknown: "secret-value" },
  ]) {
    assert.throws(() => normalizeCredentials(value), error => !error.message.includes("secret"));
  }
  assert.deepEqual(credentialSummary(null), { fields: [], state: "address-only" });
  assert.equal(credentialSummary({ refreshToken: "rt_synthetic" }).state, "stored");
});

test("credential expiry invalidates snapshots and secrets remain encrypted", async () => {
  const path = await root();
  let now = Date.parse("2026-01-01T00:00:00Z");
  const manager = createManager(path, { now: () => now });
  const credentials = { password: "synthetic-password-private", accessToken: "synthetic-access-private",
    refreshToken: "rt_synthetic-private", expiresAt: new Date(now + 1000).toISOString() };
  await manager.apply({ action: "import", revision: "", group: "normal", emails: JSON.stringify({ email: "expiry@example.org", credentials }) });
  const before = await manager.snapshot();
  assert.equal(before.accounts[0].auth.state, "unverified");
  now += 1000;
  const after = await manager.snapshot();
  assert.equal(after.accounts[0].auth.state, "expired");
  assert.notStrictEqual(before, after);
  const publicData = JSON.stringify([before, after, await manager.audit()]);
  const ciphertext = await readFile(join(path, "manager.enc.json"), "utf8");
  assert.equal(after.accounts[0].auth.expiresAt, credentials.expiresAt);
  for (const secret of Object.entries(credentials).filter(([key]) => key !== "expiresAt").map(([, value]) => value)) {
    assert.equal(publicData.includes(secret), false);
    assert.equal(ciphertext.includes(secret), false);
  }
  assert.deepEqual((await readVault(path)).rows[0].credentials, credentials);
});

test("rejects malformed imports and misplaced credential fields", async () => {
  const manager = createManager(await root());
  for (const emails of ["", "not-an-email", "x".repeat(501), JSON.stringify({ email: "person@example.com", totp: "invalid-09" })]) {
    await assert.rejects(register(manager, emails), InputError);
  }
  const imported = await register(manager, JSON.stringify({ email: "person@example.com", password: "synthetic-only" }));
  assert.equal(imported.changed, 1);
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.accounts.length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot.accounts), /synthetic-only/);
  await assert.rejects(manager.apply({ action: "import", revision: "", emails: "a@example.com", group: "normal", password: "x" }), InputError);
});

test("explicit credential updates merge only submitted non-empty fields", async () => {
  const path = await root();
  const manager = createManager(path);
  await manager.apply({ action: "import", revision: "", emails: JSON.stringify({
    email: "person@example.com", group: "burner", tags: ["kept"], note: "kept note", password: "first-password", totp: "JBSWY3DPEHPK3PXP",
  }), group: "normal" });
  let snapshot = await manager.snapshot();
  await manager.apply({ action: "import", revision: snapshot.revision, emails: JSON.stringify({
    email: "person@example.com", password: "second-password", refreshToken: "rt_second",
  }), group: "normal" });
  assert.deepEqual((await readVault(path)).rows[0].credentials, { password: "first-password", totp: "JBSWY3DPEHPK3PXP" });
  snapshot = await manager.snapshot();
  const result = await manager.apply({ action: "import", revision: snapshot.revision, updateCredentials: true, emails: JSON.stringify({
    email: "person@example.com", password: "second-password", refreshToken: "rt_second",
  }), group: "normal" });
  assert.equal(result.changed, 1);
  assert.equal(result.updated, 1);
  const stored = (await readVault(path)).rows[0];
  assert.deepEqual(stored.credentials, { password: "second-password", totp: "JBSWY3DPEHPK3PXP", refreshToken: "rt_second" });
  assert.equal(stored.group, "burner");
  assert.deepEqual(stored.meta.tags, ["kept"]);
  assert.equal(stored.meta.note, "kept note");
  snapshot = await manager.snapshot();
  assert.doesNotMatch(JSON.stringify(snapshot.accounts), /first-password|second-password|rt_second|JBSWY3DPEHPK3PXP/);
  await assert.rejects(manager.apply({ action: "import", revision: "", updateCredentials: true, emails: JSON.stringify({
    email: "person@example.com", password: "stale-password",
  }), group: "normal" }), error => error.status === 409);
  assert.equal((await readVault(path)).rows[0].credentials.password, "second-password");
});

test("group, metadata, pause, resume, and guarded removal", async () => {
  const manager = createManager(await root());
  await register(manager, "one@example.com\ntwo@example.com");
  let snapshot = await manager.snapshot();
  const ids = snapshot.accounts.map(account => account.id);
  await manager.apply({ action: "group", revision: snapshot.revision, ids, group: "burner" });
  snapshot = await manager.snapshot();
  assert.ok(snapshot.accounts.every(account => account.group === "burner"));
  await manager.apply({ action: "meta", revision: snapshot.revision, ids: [ids[0]], tags: "核心, 备用", note: "测试备注" });
  snapshot = await manager.snapshot();
  assert.deepEqual(snapshot.accounts.find(account => account.id === ids[0]).meta.tags, ["核心", "备用"]);
  await assert.rejects(manager.apply({ action: "remove", revision: snapshot.revision, ids }), /先暂停/);
  await manager.apply({ action: "pause", revision: snapshot.revision, ids });
  snapshot = await manager.snapshot();
  assert.ok(snapshot.accounts.every(account => account.health.level === "paused"));
  await manager.apply({ action: "resume", revision: snapshot.revision, ids });
  snapshot = await manager.snapshot();
  assert.ok(snapshot.accounts.every(account => !account.meta.disabled && !account.meta.disabledAt));
  await manager.apply({ action: "pause", revision: snapshot.revision, ids });
  snapshot = await manager.snapshot();
  assert.equal((await manager.apply({ action: "remove", revision: snapshot.revision, ids })).changed, 2);
  assert.equal((await manager.snapshot()).accounts.length, 0);
  assert.equal((await manager.audit()).length, 7);
});

test("quota state expires without assuming recovery or exposing raw errors", async () => {
  const path = await root();
  const checked = "2026-01-01T00:00:00Z";
  let now = Date.parse(checked);
  const manager = createManager(path, { now: () => now });
  const stats = [
    { imageQuota: 4, textSuccessCalls: 7, textFailCalls: 3, textLastUsedAt: checked },
    { imageQuota: 0, restoreAt: "2026-01-01T00:01:00Z" },
    { imageQuota: 5, limitedUntil: "2026-01-01T00:02:00Z" },
    { imageQuota: 6, quotaCheckedAt: null },
    { imageQuota: 7, quotaError: "private source message" },
    { imageQuota: 8, quotaDeadAt: checked },
    { imageQuota: 9, quotaCheckedAt: "2026-01-01T01:00:00Z" },
    { imageQuota: null },
    { imageQuota: 2, limitedUntil: "2025-12-31T23:58:00Z" },
  ];
  const emails = stats.map((_, index) => `case${index}@example.org`);
  await register(manager, emails.join("\n"));
  const accounts = Object.fromEntries(emails.map((email, index) => [
    "s" + createHash("sha256").update(email).digest("hex").slice(0, 10), { quotaCheckedAt: checked, ...stats[index] },
  ]));
  await writeFile(join(path, "pool-stats.json"), JSON.stringify({ version: 1, accounts }));
  const before = await manager.snapshot();
  assert.deepEqual(before.accounts.map(row => row.quotaState), ["available", "limited", "blocked", "stale", "error", "error", "stale", "unchecked", "available"]);
  assert.equal(before.accounts[0].textSuccessCalls, 7);
  assert.equal(before.accounts[0].textFailCalls, 3);
  assert.equal(before.accounts[0].textLastUsedAt, new Date(checked).toISOString());
  assert.equal(before.accounts[2].health.reasons[0].code, "image_limited");
  assert.equal(before.accounts[3].health.level, "unknown");
  assert.ok(!JSON.stringify(before).includes("private source message"));
  now += 60000;
  assert.equal((await manager.snapshot()).accounts[1].quotaState, "stale");
  now += 60000;
  assert.equal((await manager.snapshot()).accounts[2].quotaState, "stale");
  now = Date.parse(checked) + 3600000;
  assert.equal((await manager.snapshot()).accounts[6].quotaState, "available");
  now = Date.parse(checked) + 86400000;
  assert.equal((await manager.snapshot()).accounts[0].quotaState, "stale");
});

test("batch tags merge and remove atomically while preserving notes and pause state", async () => {
  const manager = createManager(await root());
  await register(manager, "one@example.org\ntwo@example.org\none@example.org");
  assert.equal((await manager.audit())[0].details.skipped, 1);
  const ids = (await manager.snapshot()).accounts.map(row => row.id);
  const apply = async input => manager.apply({ revision: (await manager.snapshot()).revision, ids, ...input });
  await apply({ action: "pause", ids: [ids[1]] });
  await apply({ action: "meta", ids: [ids[1]], tags: "Keep", note: "private note" });
  await apply({ action: "tags", mode: "add", tags: "Alpha,alpha" });
  const before = await manager.snapshot();
  assert.deepEqual(before.accounts[1].meta.tags, ["Keep", "Alpha"]);
  await assert.rejects(apply({ action: "tags", mode: "add", tags: Array.from({ length: 11 }, (_, index) => `new${index}`).join(",") }), /12/);
  await assert.rejects(apply({ action: "tags", mode: "replace", tags: "Alpha" }), InputError);
  await assert.rejects(apply({ action: "tags", mode: "remove", tags: " , " }), InputError);
  assert.equal((await manager.snapshot()).revision, before.revision);
  await apply({ action: "tags", mode: "remove", tags: "ALPHA" });
  const after = await manager.snapshot();
  assert.deepEqual(after.accounts[0].meta.tags, []);
  assert.deepEqual(after.accounts[1].meta.tags, ["Keep"]);
  assert.equal(after.accounts[1].meta.note, "private note");
  assert.equal(after.accounts[1].meta.disabledAt, before.accounts[1].meta.disabledAt);
  const audit = await manager.audit();
  assert.equal(audit[0].action, "tags");
  assert.doesNotMatch(JSON.stringify(audit), /alpha|private note/i);
});

test("rejects stale revisions and oversized metadata", async () => {
  const manager = createManager(await root());
  await register(manager, "one@example.com");
  const snapshot = await manager.snapshot();
  await manager.apply({ action: "pause", revision: snapshot.revision, ids: [snapshot.accounts[0].id] });
  await assert.rejects(manager.apply({ action: "resume", revision: snapshot.revision, ids: [snapshot.accounts[0].id] }), /刷新/);
  const current = await manager.snapshot();
  await assert.rejects(manager.apply({ action: "meta", revision: current.revision, ids: [current.accounts[0].id], tags: Array.from({ length: 13 }, (_, index) => `tag${index}`).join(","), note: "" }), /12/);
  await assert.rejects(manager.apply({ action: "meta", revision: current.revision, ids: [current.accounts[0].id], tags: "", note: "x".repeat(241) }), /240/);
});

test("reads compatible local statistics and tolerates damaged ledgers", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "one@example.com");
  const slot = "s" + createHash("sha256").update("one@example.com").digest("hex").slice(0, 10);
  await writeFile(join(path, "pool-stats.json"), JSON.stringify({ version: 1, accounts: { [slot]: { imageQuota: 4, successCalls: 7, failCalls: 1, quotaCheckedAt: "2026-01-01T00:00:00Z" } } }));
  let snapshot = await manager.snapshot();
  assert.equal(snapshot.accounts[0].imageQuota, 4);
  assert.equal(snapshot.accounts[0].health.level, "good");
  await writeFile(join(path, "pool-stats.json"), "{damaged");
  snapshot = await manager.snapshot();
  assert.match(snapshot.warning, /无法读取本地统计/);
  assert.equal(snapshot.accounts.length, 1);
});

test("snapshot cache invalidates on external edits and expires time-based health", async () => {
  const path = await root();
  let now = Date.parse("2026-01-01T00:00:00Z");
  const manager = createManager(path, { now: () => now });
  await register(manager, "one@example.com");
  const ledgerPath = join(path, "pool-stats.json");
  const key = "s" + createHash("sha256").update("one@example.com").digest("hex").slice(0, 10);
  const stats = { imageQuota: 3, quotaCheckedAt: new Date(now).toISOString(), cooldownUntil: "2026-01-01T00:00:01Z" };
  await writeFile(ledgerPath, JSON.stringify({ version: 1, accounts: { [key]: stats } }));
  const first = await manager.snapshot();
  assert.equal((await manager.snapshot()), first);
  assert.throws(() => { first.accounts[0].meta.tags.push("mutated"); }, TypeError);
  now += 1001;
  const expired = await manager.snapshot();
  assert.notEqual(expired, first);
  assert.ok(expired.accounts[0].health.score > first.accounts[0].health.score);
  now -= 1001;
  assert.deepEqual((await manager.snapshot()).accounts[0].health, first.accounts[0].health);
  await writeFile(ledgerPath, JSON.stringify({ version: 1, accounts: { [key]: { imageQuota: 0 } } }));
  const changed = await manager.snapshot();
  assert.equal(changed.accounts[0].quotaStatus, "limited");
  assert.notEqual(changed, expired);
});

test("readers refresh health if a cooldown ends during a read", async () => {
  const path = await root();
  let now = Date.parse("2026-01-01T00:00:00Z");
  const manager = createManager(path, { now: () => now });
  const email = "one@example.com";
  await register(manager, email);
  const key = "s" + createHash("sha256").update(email).digest("hex").slice(0, 10);
  const accounts = { [key]: { imageQuota: 3, quotaCheckedAt: new Date(now).toISOString(), cooldownUntil: new Date(now + 1000).toISOString() } };
  await writeFile(join(path, "pool-stats.json"), JSON.stringify({ version: 1, accounts }));
  const reading = manager.snapshot();
  now += 1000;
  const fresh = await reading;
  assert.equal(fresh.accounts[0].health.score, 100);
  assert.equal(await manager.snapshot(), fresh);
});

test("the registry size limit blocks edits until the original file is restored", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "one@example.com");
  const before = await manager.snapshot();
  const file = join(path, "manager.enc.json");
  const original = await readFile(file);
  const size = 8 * 1024 * 1024 + 1;
  await truncate(file, size);
  await assert.rejects(manager.snapshot(), /大小/);
  await assert.rejects(manager.apply({ action: "pause", revision: before.revision, ids: [before.accounts[0].id] }), /大小/);
  assert.equal((await stat(file)).size, size);
  await writeFile(file, original);
  assert.deepEqual(await manager.snapshot(), before);
});

test("partial statistics keep valid rows and recover after repair or removal", async () => {
  const path = await root();
  const manager = createManager(path);
  const emails = ["one@example.com", "two@example.com", "three@example.com"];
  await register(manager, emails.join("\n"));
  const file = join(path, "pool-stats.json");
  const slots = emails.map(email => "s" + createHash("sha256").update(email).digest("hex").slice(0, 10));
  const accounts = { [slots[0]]: null, [slots[1]]: [], [slots[2]]: { imageQuota: 4, cooldownUntil: 42 } };
  await writeFile(file, JSON.stringify({ version: 1, accounts }));
  const partial = await manager.snapshot();
  assert.match(partial.warning, /部分账号/);
  assert.deepEqual(partial.accounts.map(row => row.imageQuota), [null, null, 4]);
  await truncate(file, 8 * 1024 * 1024 + 1);
  assert.match((await manager.snapshot()).warning, /无法读取/);
  await rm(file);
  const missing = await manager.snapshot();
  assert.equal(missing.warning, undefined);
  assert.ok(missing.accounts.every(row => row.quotaStatus === "unchecked"));
  await writeFile(file, JSON.stringify({ version: 1, accounts: { [slots[0]]: { imageQuota: 2 } } }));
  const repaired = await manager.snapshot();
  assert.equal(repaired.revision, partial.revision);
  assert.equal(repaired.warning, undefined);
  assert.equal(repaired.accounts[0].imageQuota, 2);
});

test("concurrent readers share a snapshot but cannot reuse it without the matching key", async () => {
  const path = await root();
  const manager = createManager(path);
  await register(manager, "one@example.com");
  const reads = await Promise.all(Array.from({ length: 8 }, () => manager.snapshot()));
  assert.ok(reads.every(snapshot => snapshot === reads[0]));
  const file = join(path, "manager.key");
  const key = await readFile(file);
  await rm(file);
  await assert.rejects(manager.snapshot());
  await writeFile(file, key);
  assert.deepEqual(await manager.snapshot(), reads[0]);
});

test("snapshot cache invalidates after another manager changes the vault", async () => {
  const path = await root();
  const first = createManager(path);
  const second = createManager(path);
  const initial = await first.snapshot();
  await second.apply({ action: "import", revision: initial.revision, emails: "two@example.com", group: "normal" });
  assert.equal((await first.snapshot()).registeredCount, 1);
  const revision = (await first.snapshot()).revision;
  const next = await second.snapshot();
  await second.apply({ action: "import", revision: next.revision, emails: "three@example.com", group: "normal" });
  const updated = await first.snapshot();
  assert.notEqual(updated.revision, revision);
  assert.equal(updated.registeredCount, 2);
});
