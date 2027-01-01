import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createDeviceOAuth } from "../lib/device-oauth.mjs";
import { readVault, MAX_RECORDS } from "../lib/pool-vault.mjs";
import { changeWithRetry } from "../lib/account-lease.mjs";
import { readAccountAudit } from "../lib/account-audit.mjs";
import { poolMarker } from "../lib/provider-config.mjs";

const jwt = payload => `synthetic.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
const json = (value, status = 200) => Response.json(value, { status });
const tokens = (email = "synthetic@example.org") => ({ access_token: "synthetic-access", refresh_token: "synthetic-refresh",
  id_token: jwt({ email, email_verified: true, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" } }), expires_in: 3600 });
const seed = (root, change) => changeWithRetry(root, rows => { change(rows); return { changed: 1 }; });

async function fixture(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "magpie-device-oauth-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, ...init });
    assert.equal(new URL(url).origin, "https://auth.openai.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    if (options.fetcher) return options.fetcher(url, init, calls);
    if (url.endsWith("/usercode")) return json({ device_auth_id: "synthetic-device", usercode: "ABCD-EFGH", interval: "1" });
    if (url.endsWith("/deviceauth/token")) return json({ authorization_code: "synthetic-code", code_verifier: "a".repeat(43) });
    return json(options.tokens || tokens());
  };
  const oauth = createDeviceOAuth(root, { sleep: async () => {}, ...options, fetcher });
  const flow = await oauth.authorize();
  if (flow.cancel) context.after(flow.cancel);
  return { root, oauth, flow, calls };
}

test("official device authorization upgrades an imported account, encrypts tokens and returns only a pool marker", async context => {
  let polls = 0;
  const { root, flow, calls } = await fixture(context, { fetcher: async url => {
    if (url.endsWith("/usercode")) return json({ device_auth_id: "synthetic-device", user_code: "ABCD-EFGH", interval: 1 });
    if (url.endsWith("/deviceauth/token")) return ++polls < 3 ? json({}, polls === 1 ? 403 : 404) : json({ authorization_code: "synthetic-code", code_verifier: "a".repeat(43) });
    return json(tokens());
  } });
  await seed(root, rows => rows.push({ email: "synthetic@example.org", group: "burner", addedAt: 1,
    credentials: { password: "synthetic-password", accessToken: "old-access", refreshToken: "old-refresh" },
    meta: { note: "preserve", tags: ["batch"], disabled: false }, maintenance: { status: "invalid", failures: 3 } }));
  assert.equal(flow.method, "auto");
  assert.equal(flow.url, "https://auth.openai.com/codex/device");
  assert.match(flow.instructions, /ABCD-EFGH/);
  const results = await Promise.all([flow.callback(), flow.callback()]);
  assert.equal(results[0].type, "success");
  assert.equal(results[0].key, poolMarker);
  assert.equal(results[0], results[1]);
  assert.equal(calls.filter(call => call.url.endsWith("/oauth/token")).length, 1);
  const exchanged = new URLSearchParams(calls.at(-1).body);
  assert.equal(exchanged.get("grant_type"), "authorization_code");
  assert.equal(exchanged.get("redirect_uri"), "https://auth.openai.com/deviceauth/callback");
  assert.equal(exchanged.get("code_verifier"), "a".repeat(43));
  const { rows } = await readVault(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].group, "burner");
  assert.equal(rows[0].meta.note, "preserve");
  assert.deepEqual(rows[0].meta.tags, ["batch"]);
  assert.equal(rows[0].credentials.password, "synthetic-password");
  assert.equal(rows[0].credentials.refreshToken, "synthetic-refresh");
  assert.equal(rows[0].maintenance, undefined);
  const encrypted = await readFile(join(root, "manager.enc.json"), "utf8");
  const audit = await readAccountAudit({ root });
  assert.equal(audit[0].action, "oauth");
  for (const secret of ["synthetic@example.org", "synthetic-access", "synthetic-refresh", "synthetic-password"]) {
    assert.equal(encrypted.includes(secret), false);
    assert.equal(JSON.stringify(results).includes(secret), false);
    assert.equal(JSON.stringify(audit).includes(secret), false);
  }
});

test("authorization adds only the actual signed-in identity and never replaces a different imported account", async context => {
  const { root, flow } = await fixture(context);
  await seed(root, rows => rows.push({ email: "other@example.org", credentials: { password: "other-password" } }));
  assert.equal((await flow.callback()).type, "success");
  const { rows } = await readVault(root);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.email === "other@example.org").credentials.password, "other-password");
  assert.equal(rows.find(row => row.email === "synthetic@example.org").credentials.accessToken, "synthetic-access");
});

test("reauthorization clears OAuth fields omitted by the new grant instead of keeping stale credentials", async context => {
  const granted = { access_token: "synthetic-access", id_token: jwt({ email: "synthetic@example.org", email_verified: true }), expires_in: 3600 };
  const { root, flow } = await fixture(context, { tokens: granted });
  await seed(root, rows => rows.push({ email: "synthetic@example.org", credentials: { password: "synthetic-password",
    refreshToken: "previous-grant", accountId: "previous-account", expiresAt: "2000-01-01T00:00:00.000Z" } }));
  assert.equal((await flow.callback()).type, "success");
  const credentials = (await readVault(root)).rows[0].credentials;
  assert.equal(credentials.refreshToken, undefined);
  assert.equal(credentials.accountId, undefined);
  assert.equal(credentials.password, "synthetic-password");
  assert.equal(credentials.idToken, granted.id_token);
  assert.ok(Date.parse(credentials.expiresAt) > Date.now());
});

for (const [name, value] of Object.entries({
  "missing access token": { id_token: tokens().id_token, expires_in: 3600 },
  "unconfirmed identity": { access_token: "opaque", expires_in: 3600 },
  "conflicting email": { ...tokens(), access_token: jwt({ email: "other@example.org" }) },
  "conflicting account ID": { ...tokens(), access_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "other" } }) },
  "unverified email": { ...tokens(), id_token: jwt({ email: "synthetic@example.org", email_verified: false }) },
  "expired token": { ...tokens(), access_token: jwt({ exp: 1 }) },
  "no expiry": { ...tokens(), expires_in: undefined },
})) test(`authorization rejects ${name} without changing the vault`, async context => {
  const { root, flow } = await fixture(context, { tokens: value });
  assert.equal((await flow.callback()).type, "failed");
  assert.deepEqual((await readVault(root)).rows, []);
});

test("cancellation, replacement and callback cancellation never save unfinished authorizations", async context => {
  const { root, flow, oauth, calls } = await fixture(context);
  flow.cancel();
  assert.match((await flow.callback()).error, /取消/);
  const second = await oauth.authorize();
  const third = await oauth.authorize();
  context.after(third.cancel);
  assert.match((await second.callback()).error, /取消/);
  const controller = new AbortController();
  controller.abort();
  assert.match((await third.callback(undefined, { signal: controller.signal })).error, /取消/);
  assert.equal(calls.filter(call => call.url.endsWith("/oauth/token")).length, 0);
  assert.deepEqual((await readVault(root)).rows, []);
});

test("the initial RPC signal is not incorrectly reused for the later callback RPC", async context => {
  const { root, oauth } = await fixture(context);
  const controller = new AbortController();
  const next = await oauth.authorize(undefined, { signal: controller.signal });
  context.after(next.cancel);
  controller.abort();
  assert.equal((await next.callback()).type, "success");
  assert.equal((await readVault(root)).rows.length, 1);
});

test("authorization expires and interrupts pending polling", async context => {
  const { root, flow } = await fixture(context, { lifetimeMs: 25, sleep: delay });
  const result = await flow.callback();
  assert.match(result.error, /取消或超时/);
  assert.deepEqual((await readVault(root)).rows, []);
});

test("unavailable device authorization produces an actionable sanitized error", async context => {
  const { root, flow } = await fixture(context, { fetcher: async () => json({ error: "synthetic-secret" }, 404) });
  assert.equal(flow.type, "failed");
  assert.match(flow.error, /设备码登录/);
  assert.equal(flow.error.includes("synthetic-secret"), false);
  assert.deepEqual((await readVault(root)).rows, []);
});

test("failed token exchange never overwrites existing credentials or exposes an upstream body", async context => {
  const { root, flow } = await fixture(context, { fetcher: async url => url.endsWith("/usercode") ?
    json({ device_auth_id: "synthetic-device", user_code: "ABCD-EFGH" }) : url.endsWith("/deviceauth/token") ?
      json({ authorization_code: "synthetic-code", code_verifier: "a".repeat(43) }) : json({ error: "synthetic-secret" }, 400) });
  await seed(root, rows => rows.push({ email: "synthetic@example.org", credentials: { accessToken: "previous-access" } }));
  const before = await readVault(root);
  const result = await flow.callback();
  assert.equal(result.type, "failed");
  assert.equal(result.error.includes("synthetic-secret"), false);
  assert.equal((await readVault(root)).revision, before.revision);
});

test("reauthorizing a paused account preserves its pause and reports that authorization was saved", async context => {
  const { root, flow } = await fixture(context);
  await seed(root, rows => rows.push({ email: "synthetic@example.org", meta: { disabled: true } }));
  const result = await flow.callback();
  assert.match(result.error, /已安全保存.*暂停/);
  const { rows } = await readVault(root);
  assert.equal(rows[0].meta.disabled, true);
  assert.equal(rows[0].credentials.refreshToken, "synthetic-refresh");
});

test("full vaults reject new identities without dropping accounts", async context => {
  const { root, flow } = await fixture(context);
  await seed(root, rows => {
    for (let index = 0; index < MAX_RECORDS; index++) rows.push({ email: `synthetic${index}@example.org` });
  });
  const before = await readVault(root);
  assert.match((await flow.callback()).error, /账号池已满/);
  assert.equal((await readVault(root)).revision, before.revision);
});

test("selected-account authorization never recreates a removed account and preserves manual pauses", async context => {
  const { root, oauth } = await fixture(context);
  await seed(root, rows => rows.push({ email: "synthetic@example.org", group: "burner", meta: { disabled: true, disabledAt: "2026-01-01T00:00:00.000Z" } }));
  const pausedFlow = await oauth.authorize(undefined, { expectedEmail: "synthetic@example.org" });
  assert.match((await pausedFlow.callback()).error, /已安全保存.*暂停/);
  assert.equal((await readVault(root)).rows[0].meta.disabled, true);
  const selectedFlow = await oauth.authorize(undefined, { expectedEmail: "synthetic@example.org" });
  await seed(root, rows => rows.splice(0));
  const result = await selectedFlow.callback();
  assert.equal(result.type, "failed");
  assert.match(result.error, /队列账号已被移除/);
  assert.equal((await readVault(root)).rows.length, 0);
});

test("invalid selected authorization identities fail before making requests", async context => {
  const { oauth, calls } = await fixture(context);
  const before = calls.length;
  for (const expectedEmail of [null, 42, {}, "invalid", "Mixed@example.org", " leading@example.org"]) {
    const result = await oauth.authorize(undefined, { expectedEmail });
    assert.equal(result.type, "failed");
    assert.match(result.error, /授权目标无效/);
  }
  assert.equal(calls.length, before);
});

test("oversized and malformed authorization responses are rejected without exposing raw input", async context => {
  for (const response of [() => new Response("synthetic-secret"), () => new Response("synthetic-secret".repeat(10000))]) {
    const { flow } = await fixture(context, { fetcher: async () => response() });
    assert.equal(flow.type, "failed");
    assert.equal(flow.error.includes("synthetic-secret"), false);
  }
});
