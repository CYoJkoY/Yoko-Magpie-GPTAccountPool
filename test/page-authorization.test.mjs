import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, relative, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startGuiServer } from "../lib/gui-service.mjs";
import { createDeviceOAuth } from "../lib/device-oauth.mjs";
import { readVault } from "../lib/pool-vault.mjs";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { changeWithRetry } from "../lib/account-lease.mjs";
import { createPageAuthorization } from "../lib/page-authorization.mjs";

const jwt = payload => `synthetic.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
const secretTokens = { access_token: "test-device-access-not-a-real-token", refresh_token: "test-device-refresh-not-a-real-token",
  id_token: jwt({ email: "authorization@example.org", email_verified: true, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" } }), expires_in: 3600 };

async function fixture(context, { fail = false, failSync = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "magpie-page-auth-"));
  let release;
  let syncs = 0;
  let aborted = false;
  const oauth = createDeviceOAuth(root, {
    sleep: async (_milliseconds, _value, { signal }) => {
      await new Promise((resolve, reject) => {
        const cancel = () => { aborted = true; reject(signal.reason); };
        signal.addEventListener("abort", cancel, { once: true });
        release = () => { signal.removeEventListener("abort", cancel); resolve(); };
      });
    },
    fetcher: async url => {
      if (fail) throw new Error("private-access-never-display");
      if (url.endsWith("/usercode")) return Response.json({ device_auth_id: "synthetic-device", user_code: "ABCD-EFGH", interval: 1 });
      if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "synthetic-code", code_verifier: "a".repeat(43) });
      return Response.json(secretTokens);
    },
  });
  const service = await startGuiServer({ root, port: 0, authorizationOptions: { oauth }, poolConnection: { sync: async () => {
    syncs++;
    if (failSync) throw new Error("private-model-error");
  } } });
  context.after(async () => { await service.close(); await rm(root, { force: true, recursive: true }); });
  const base = `http://127.0.0.1:${service.port}`;
  async function session() {
    const html = await (await fetch(`${base}/ui`)).text();
    return { "X-GPTFree-Session": html.match(/name="page-key" content="([a-f0-9]+)"/)[1], Origin: "null", "Content-Type": "application/json" };
  }
  const headers = await session();
  const request = (path = "", data, extra = headers) => fetch(`${base}/api/authorization${path}`, {
    method: data === undefined ? "GET" : "POST", headers: extra, ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  async function finish(state) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await (await request()).json();
      if (result.state === state) return result;
      await delay(10);
    }
    assert.fail(`Authorization did not reach ${state}`);
  }
  return { root, base, request, session, service, finish, release: () => release(), syncs: () => syncs, aborted: () => aborted };
}

test("Magpie sidebar and native provider icons use supported, packaged formats", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const pageFolder = dirname(manifest.magpie.page.file);
  const icon = relative(pageFolder, manifest.magpie.page.icon);
  assert.ok(!isAbsolute(icon) && icon !== ".." && !icon.startsWith(".."));
  const pageIcon = await readFile(new URL(`../${manifest.magpie.page.icon}`, import.meta.url), "utf8");
  assert.equal(pageIcon, await readFile(new URL("../icon.svg", import.meta.url), "utf8"));
  const provider = createPoolProvider("unused-synthetic-root");
  assert.match(provider.auth.icon, /^data:image\/svg\+xml;base64,/);
  assert.match(manifest.magpie.icon, /^data:image\/svg\+xml;base64,/);
  const normalizeIcon = dataUri => Buffer.from(dataUri.split(",")[1], "base64").toString().replace(/\r\n/g, "\n");
  const providerIcon = normalizeIcon(provider.auth.icon);
  assert.equal(normalizeIcon(manifest.magpie.icon), providerIcon);
  assert.equal(providerIcon, pageIcon.replace(/\r\n/g, "\n"));
  assert.equal((await readFile(new URL("../icon.png", import.meta.url))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});

test("management-page authorization persists encrypted credentials and requests native connection", async context => {
  const { root, request, release, finish, syncs } = await fixture(context);
  assert.deepEqual(await (await request()).json(), { state: "idle" });
  const pending = await (await request("/start", {})).json();
  assert.equal(pending.state, "pending");
  assert.equal(pending.url, "https://auth.openai.com/codex/device");
  assert.match(pending.instructions, /ABCD-EFGH/);
  release();
  const complete = await finish("success");
  assert.equal(syncs(), 1);
  assert.equal((await readVault(root)).rows[0].email, "authorization@example.org");
  assert.equal((await readVault(root)).rows[0].credentials.refreshToken, secretTokens.refresh_token);
  const ciphertext = await readFile(join(root, "manager.enc.json"), "utf8");
  for (const value of Object.values(secretTokens).filter(value => typeof value === "string")) {
    assert.ok(!ciphertext.includes(value));
    assert.ok(!JSON.stringify(complete).includes(value));
    assert.ok(!JSON.stringify(pending).includes(value));
  }
  assert.equal(complete.instructions, undefined);
});

test("page authorization belongs to its requesting page and cancellation does not save an account", async context => {
  const { request, session, aborted, root } = await fixture(context);
  await request("/start", {});
  const other = await session();
  assert.deepEqual(await (await request("", undefined, other)).json(), { state: "idle" });
  assert.equal((await request("/start", {}, other)).status, 409);
  assert.deepEqual(await (await request("/cancel", {}, other)).json(), { state: "idle" });
  assert.equal((await (await request()).json()).state, "pending");
  assert.equal((await (await request("/cancel", {})).json()).state, "cancelled");
  assert.equal(aborted(), true);
  assert.equal((await readVault(root)).rows.length, 0);
  assert.equal((await (await request("/start", {})).json()).state, "pending");
});

test("page authorization rejects unsafe requests and sanitizes upstream failures", async context => {
  const { request } = await fixture(context, { fail: true });
  assert.equal((await request("/start", {}, { "Content-Type": "application/json" })).status, 401);
  assert.equal((await request("/start", {}, { Origin: "https://untrusted.example", "Content-Type": "application/json" })).status, 403);
  for (const value of [null, [], { unexpected: "private" }]) assert.equal((await request("/start", value)).status, 400);
  const response = await (await request("/start", {})).json();
  assert.equal(response.state, "failed");
  assert.ok(!JSON.stringify(response).includes("private-access-never-display"));
});

test("closing the management service cancels pending upstream authorization", async context => {
  const { service, request, aborted, root } = await fixture(context);
  await request("/start", {});
  await service.close();
  assert.equal(aborted(), true);
  assert.equal((await readVault(root)).rows.length, 0);
});

test("a failed native synchronization does not misreport a persisted authorization as lost", async context => {
  const { request, root, release, finish, syncs } = await fixture(context, { failSync: true });
  await request("/start", {});
  release();
  const result = await finish("success");
  assert.match(result.message, /授权已加密保存，但供应商同步失败/);
  assert.ok(!JSON.stringify(result).includes("private-model-error"));
  assert.equal((await readVault(root)).rows[0].credentials.accessToken, secretTokens.access_token);
  assert.equal(syncs(), 1);
});

test("selected-account authorization queues reject mismatched identities and persist only the selected account", async context => {
  const { root, request, session, base, finish, release, syncs } = await fixture(context);
  await changeWithRetry(root, rows => {
    rows.push(...["different@example.org", "authorization@example.org", "last@example.org"].map(email => ({ email, group: "normal", meta: {} })));
    return { changed: 3 };
  });
  const headers = await session();
  const snapshot = await (await fetch(`${base}/api/accounts`, { headers })).json();
  const ids = ["di***@example.org", "au***@example.org", "la***@example.org"].map(email => snapshot.accounts.find(row => row.email === email).id);
  const input = { revision: snapshot.revision, ids };
  assert.equal((await request("/queue", { ...input, revision: "stale" })).status, 409);
  for (const invalid of [null, [], {}, { ...input, ids: [] }, { ...input, ids: [ids[0], ids[0]] }, { ...input, ids: Array(501).fill(ids[0]) }, { ...input, email: "different@example.org" }]) {
    assert.equal((await request("/queue", invalid)).status, 400);
  }
  const ready = await (await request("/queue", input)).json();
  assert.equal(ready.state, "ready");
  assert.equal(ready.queue.position, 1);
  assert.equal(ready.queue.total, 3);
  assert.match(ready.queue.target, /di\*\*\*@example.org/);
  assert.ok(!JSON.stringify(ready).includes("different@example.org"));
  assert.deepEqual(await (await request("", undefined, headers)).json(), { state: "idle" });
  assert.equal((await request("/skip", {}, headers)).status, 409);
  await request("/start", {});
  assert.equal((await request("/queue", input)).status, 409);
  release();
  const mismatch = await finish("failed");
  assert.match(mismatch.message, /授权邮箱与队列中的账号不一致/);
  assert.equal(mismatch.queue.completed, 0);
  assert.equal(syncs(), 0);
  assert.ok((await readVault(root)).rows.every(row => !row.credentials));
  const skipped = await (await request("/skip", {})).json();
  assert.equal(skipped.queue.skipped, 1);
  assert.equal((await request("/skip", {})).status, 409);
  const next = await (await request("/start", {})).json();
  assert.equal(next.queue.position, 2);
  assert.match(next.queue.target, /au\*\*\*@example.org/);
  release();
  const complete = await finish("success");
  assert.equal(complete.queue.completed, 1);
  assert.equal(complete.queue.skipped, 1);
  assert.equal(syncs(), 1);
  const saved = (await readVault(root)).rows;
  assert.equal(saved.length, 3);
  assert.equal(saved.find(row => row.email === "authorization@example.org").credentials.accessToken, secretTokens.access_token);
  assert.ok(!saved.find(row => row.email === "different@example.org").credentials);
  const last = await (await request("/start", {})).json();
  assert.equal(last.queue.position, 3);
  await request("/skip", {});
  await delay(20);
  assert.equal((await (await request()).json()).state, "skipped");
  assert.equal((await (await request()).json()).queue.hasNext, false);
  const standalone = await (await request("/start", {})).json();
  assert.equal(standalone.state, "pending");
  assert.equal(standalone.queue, undefined);
  await request("/cancel", {});
  await changeWithRetry(root, rows => {
    rows.find(row => row.email === "different@example.org").meta.disabled = true;
    return { changed: 1 };
  });
  const paused = await (await fetch(`${base}/api/accounts`, { headers })).json();
  assert.equal((await request("/queue", { revision: paused.revision, ids: [ids[0]] })).status, 400);
  assert.equal((await request("/queue", { revision: paused.revision, ids: ["unknown-account"] })).status, 409);
});

test("queue cancellation and skipping ignore late callback failures and cannot interrupt persisted synchronization", async context => {
  let complete;
  let syncComplete;
  let expected;
  const authorization = createPageAuthorization("unused-test-root", { oauth: {
    async authorize(_inputs, options) {
      expected = options.expectedEmail;
      return { url: "https://auth.openai.com/codex/device", instructions: "Synthetic device instructions",
        callback: () => new Promise(resolve => { complete = resolve; }) };
    },
  }, onAuthorized: () => new Promise(resolve => { syncComplete = resolve; }) });
  context.after(() => authorization.close());
  const targets = [{ email: "queue@example.org", label: "qu***@example.org #synthetic" }];
  authorization.prepare("owner", targets);
  assert.equal(expected, undefined);
  await authorization.start("owner");
  assert.equal(expected, "queue@example.org");
  authorization.skip("owner");
  complete({ type: "failed", error: "late failure" });
  await delay(0);
  assert.equal(authorization.status("owner").state, "skipped");
  assert.equal(authorization.status("owner").queue.skipped, 1);
  authorization.prepare("owner", targets);
  await authorization.start("owner");
  complete({ type: "success" });
  await delay(0);
  assert.equal(authorization.status("owner").state, "saving");
  assert.throws(() => authorization.skip("owner"), error => error.status === 409);
  assert.equal(authorization.cancel("owner").state, "saving");
  syncComplete();
  await delay(0);
  assert.equal(authorization.status("owner").state, "success");
  assert.equal(authorization.status("owner").queue.completed, 1);
});
