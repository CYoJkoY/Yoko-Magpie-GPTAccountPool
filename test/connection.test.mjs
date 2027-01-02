import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createManager } from "../lib/manager.mjs";
import { createPoolConnection } from "../lib/pool-connection.mjs";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { startGuiServer } from "../lib/gui-service.mjs";
import { codexBase, poolMarker, providerID, ProviderError } from "../lib/provider-config.mjs";
import { flushProviderStats } from "../lib/provider-stats.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";

async function fixture(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-connect-"));
  const manager = createManager(root, options);
  const connection = createPoolConnection(root, { retryDelays: [], ...options });
  context.after(async () => {
    connection.close();
    await flushProviderStats(root);
    await rm(root, { recursive: true, force: true });
  });
  const add = async (email = "synthetic@example.org", credentials = { accessToken: "synthetic-access" }) => manager.apply({
    action: "import", revision: (await manager.snapshot()).revision, group: "normal", emails: JSON.stringify([{ email, credentials }]),
  });
  return { root, manager, connection, add };
}

test("background reconciliation connects later imports without an open dashboard and stops after closing", async context => {
  const { connection, add } = await fixture(context, { reconcileMs: 10 });
  const writes = [];
  connection.attach({ client: { auth: { set: async input => { writes.push(input); } } } });
  await connection.sync();
  assert.equal(writes.length, 0);
  await add();
  const deadline = Date.now() + 1000;
  while (!writes.length && Date.now() < deadline) await delay(5);
  assert.equal(writes.length, 1);
  assert.equal((await connection.status()).state, "synced");
  await delay(40);
  assert.equal(writes.length, 1);
  connection.close();
  await add("second@example.org");
  await delay(40);
  assert.equal(writes.length, 1);
  assert.equal((await connection.status()).state, "unavailable");
});

test("connection is generated for every registered record and never stores account secrets in host auth", async context => {
  const { connection, manager, add } = await fixture(context);
  const writes = [];
  connection.attach({ client: { auth: { set: async value => writes.push(value) } } });
  await manager.apply({ action: "import", emails: "address@example.org", revision: "", group: "normal" });
  await connection.sync();
  assert.equal((await connection.status()).state, "synced");
  assert.equal(writes.length, 1);
  assert.match(writes[0].body.accountId, /1 个已登记账号$/);
  await add();
  await Promise.all([connection.sync(), connection.sync()]);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].path.id, providerID);
  assert.equal(writes[0].body.key, poolMarker);
  assert.match(writes[1].body.accountId, /2 个已登记账号$/);
  assert.equal(JSON.stringify(writes).includes("synthetic-access"), false);
  assert.equal(JSON.stringify(writes).includes("example.org"), false);
  const value = await connection.status();
  assert.equal(value.state, "synced");
  assert.equal(value.check, null);
  assert.deepEqual(value.accounts, { total: 2, eligible: 1, webEligible: 0,
    reasons: { "missing-token": 1, eligible: 1 }, webReasons: { "missing-web-session": 2 } });
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.accounts.find(row => row.email.startsWith("ad")).provider.state, "missing-token");
  assert.equal(snapshot.accounts.find(row => row.email.startsWith("sy")).provider.state, "eligible");
  await manager.apply({ action: "pause", ids: [snapshot.accounts.find(row => row.email.startsWith("sy")).id], revision: snapshot.revision });
  await connection.sync();
  assert.equal((await connection.status()).state, "synced");
  const paused = await manager.snapshot();
  await manager.apply({ action: "resume", ids: [paused.accounts.find(row => row.email.startsWith("sy")).id], revision: paused.revision });
  await connection.sync();
  assert.equal(writes.length, 2);
});

test("empty registries cannot activate the provider", async context => {
  const { connection } = await fixture(context);
  const writes = [];
  connection.attach({ client: { auth: { set: async value => writes.push(value) } } });
  await connection.sync();
  assert.equal((await connection.status()).state, "empty");
  assert.equal(writes.length, 0);
});

test("background auth writes retain initialization scope, not a different account's request scope", async context => {
  const scope = new AsyncLocalStorage();
  const { connection, add } = await fixture(context);
  const seen = [];
  connection.attach({ client: { auth: { set: async () => seen.push(scope.getStore()) } } });
  await add();
  await scope.run("unrelated-active-account", () => connection.sync());
  assert.deepEqual(seen, [undefined]);
});

test("failed auth synchronization retries without losing the imported registry or leaking errors", async context => {
  const { connection, add, manager } = await fixture(context, { retryDelays: [10, 20] });
  let writes = 0;
  let releaseRetry;
  const retryGate = new Promise(resolve => { releaseRetry = resolve; });
  context.after(() => releaseRetry());
  connection.attach({ client: { auth: { set: async () => {
    if (++writes === 1) throw new Error("synthetic-secret");
    await retryGate;
  } } } });
  await connection.sync();
  await add();
  await connection.sync();
  assert.equal((await connection.status()).state, "error");
  assert.equal(JSON.stringify(await connection.status()).includes("synthetic-secret"), false);
  releaseRetry();
  for (let attempt = 0; attempt < 50 && (await connection.status()).state !== "synced"; attempt++) await delay(10);
  assert.equal((await connection.status()).state, "synced");
  assert.equal((await manager.snapshot()).accounts.length, 1);
  assert.equal(writes, 2);
});

test("local connection and upstream model permissions are separate, with single-flight explicit checks", async context => {
  let checks = 0;
  const hooks = { provider: { models: async () => {
    checks++;
    await delay(10);
    throw new ProviderError("账号授权不可用，请重新授权。", 401, "upstream_auth");
  } } };
  const { connection, add } = await fixture(context, { hooks });
  await add();
  assert.equal((await connection.status()).state, "unavailable");
  connection.attach({ client: { auth: { set: async () => {} } } });
  const [first, second] = await Promise.all([connection.connect(), connection.connect()]);
  assert.deepEqual(first, second);
  assert.equal(checks, 1);
  assert.equal(first.state, "synced");
  assert.equal(first.check.ok, false);
  assert.equal(first.check.code, "upstream_auth");
  assert.equal(first.checking, false);
});

test("expired JWT hints and maintenance cooldown expiry invalidate public provider eligibility", async context => {
  let now = Date.now();
  const { add, manager, root } = await fixture(context, { now: () => now });
  const expires = Math.floor(now / 1000) + 10;
  const token = `header.${Buffer.from(JSON.stringify({ exp: expires })).toString("base64url")}.signature`;
  await add("synthetic@example.org", { accessToken: token });
  assert.equal((await manager.snapshot()).accounts[0].provider.state, "eligible");
  now = expires * 1000 + 1;
  assert.equal((await manager.snapshot()).accounts[0].provider.state, "expired");
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials = { accessToken: "synthetic-access" };
    rows[0].maintenance = { status: "rate-limited", checkedAt: new Date(now).toISOString(), nextCheckAt: new Date(now + 10000).toISOString() };
    return { changed: 1 };
  });
  assert.equal((await manager.snapshot()).accounts[0].provider.state, "cooldown");
  now += 10001;
  assert.equal((await manager.snapshot()).accounts[0].provider.state, "eligible");
});

test("model checks return a credential-free catalog and expire when account eligibility changes", async context => {
  let now = Date.now();
  const token = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 30 })).toString("base64url")}.signature`;
  const hooks = { provider: { models: async () => ({
    "test-chat": { name: "Test chat", reasoning: true, modalities: { input: ["text", "image"], output: ["text"] }, privateInstructions: "do-not-export" },
    "gpt-image-2": { modalities: { input: ["text", "image"], output: ["image"] } },
    "web-gpt-image-2.6": { modalities: { input: ["text", "image"], output: ["image"] } },
  }) } };
  const { connection, root, add } = await fixture(context, { hooks, now: () => now });
  await add("models@example.org", { accessToken: token });
  connection.attach({ client: { auth: { set: async () => {} } } });
  const result = await connection.connect();
  assert.equal(result.check.modelCount, 3);
  assert.deepEqual(result.check.models.map(model => model.channel), ["codex", "codex-image", "web-image"]);
  assert.deepEqual(result.check.models[0], { id: "test-chat", name: "Test chat", channel: "codex", input: ["text", "image"], output: ["text"], reasoning: true });
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(JSON.stringify(result).includes("do-not-export"), false);
  await changeVault(root, (await readVault(root)).revision, rows => { rows[0].meta.disabled = true; return { changed: 1 }; });
  assert.equal((await connection.status()).check, null);
  await connection.sync();
  assert.equal((await connection.status()).check, null);
  await changeVault(root, (await readVault(root)).revision, rows => { rows[0].meta.disabled = false; return { changed: 1 }; });
  assert.equal((await connection.status()).check, null);
  assert.equal((await connection.connect()).check.ok, true);
  now += 31000;
  assert.equal((await connection.status()).check, null);
});

test("model discovery rechecks an eligibility change even when credentials stay the same", async context => {
  let root, checks = 0;
  const hooks = { provider: { models: async () => {
    if (++checks === 1) await changeVault(root, (await readVault(root)).revision, rows => {
      rows[0].meta.disabled = true;
      return { changed: 1 };
    });
    else throw new ProviderError("No eligible account", 503, "pool_empty");
    return { "test-chat": {} };
  } } };
  const fixtureValue = await fixture(context, { hooks });
  root = fixtureValue.root;
  await fixtureValue.add();
  fixtureValue.connection.attach({ client: { auth: { set: async () => {} } } });
  const result = await fixtureValue.connection.connect();
  assert.equal(checks, 2);
  assert.equal(result.check.ok, false);
  assert.equal(result.check.code, "pool_empty");
});

test("a refreshed credential during model discovery is rechecked rather than leaving the pool pending", async context => {
  let checks = 0, root;
  const hooks = { provider: { models: async (_provider, options) => {
    assert.equal(options.refresh, true);
    if (++checks === 1) await changeVault(root, (await readVault(root)).revision, rows => {
      rows[0].credentials.accessToken = "synthetic-rotated-access";
      return { changed: 1 };
    });
    return { "synthetic-model": {} };
  } } };
  const fixtureValue = await fixture(context, { hooks });
  root = fixtureValue.root;
  await fixtureValue.add();
  fixtureValue.connection.attach({ client: { auth: { set: async () => {} } } });
  const result = await fixtureValue.connection.connect();
  assert.equal(result.state, "synced");
  assert.equal(result.check.ok, true);
  assert.equal(checks, 2);
});

test("HTTP import auto-connects a native provider, discovers Codex-only models and serves a complete response", async context => {
  const { root, connection } = await fixture(context);
  let nativeAuth, gets = 0, posts = 0;
  const hooks = createPoolProvider(root, { fetcher: async (url, init) => {
    assert.equal(init.headers.get("authorization"), "Bearer synthetic-access");
    if (url.startsWith(`${codexBase}/models?`)) {
      gets++;
      return Response.json({ models: [
        { slug: "synthetic-codex", supported_in_api: false, visibility: "list", input_modalities: ["text"] },
        { slug: "synthetic-hidden", visibility: "hide" },
      ] });
    }
    assert.equal(url, `${codexBase}/responses`);
    posts++;
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: {
      id: "synthetic-response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic reply" }] }],
    } })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  } });
  const nativeConnection = createPoolConnection(root, { hooks, retryDelays: [] });
  nativeConnection.attach({ client: { auth: { set: async value => { nativeAuth = value.body; } } } });
  const service = await startGuiServer({ port: 0, root, poolConnection: nativeConnection });
  context.after(async () => { await service.close(); nativeConnection.close(); connection.close(); });
  const base = `http://127.0.0.1:${service.port}`;
  const page = await (await fetch(`${base}/ui`)).text();
  const key = page.match(/name="page-key" content="([a-f0-9]{64})"/)[1];
  const headers = { "X-GPTFree-Session": key, origin: "null", "Content-Type": "application/json" };
  assert.equal((await fetch(`${base}/api/provider`)).status, 401);
  assert.equal((await fetch(`${base}/api/provider/connect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
  const imported = await fetch(`${base}/api/actions`, { method: "POST", headers, body: JSON.stringify({ action: "import", revision: "", group: "normal",
    emails: JSON.stringify([{ email: "synthetic@example.org", credentials: { accessToken: "synthetic-access" } }]),
  }) });
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).provider.state, "synced");
  assert.equal(nativeAuth.key, poolMarker);
  assert.equal(gets, 0);
  const checked = await fetch(`${base}/api/provider/connect`, { method: "POST", headers, body: "{}" });
  assert.equal((await checked.json()).check.modelCount, 2);
  assert.equal(gets, 1);
  assert.equal(posts, 0);
  const options = await hooks.auth.loader(async () => nativeAuth);
  const reply = await options.fetch(`${codexBase}/responses`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "synthetic-codex", input: "Synthetic request", stream: false }) });
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).output[0].content[0].text, "Synthetic reply");
  assert.equal(posts, 1);
  assert.equal((await fetch(`${base}/api/provider/connect`, { method: "POST", headers, body: '{"key":"untrusted"}' })).status, 400);
  assert.equal((await fetch(`${base}/provider-ui.js`, { headers: { origin: "null" } })).headers.get("access-control-allow-origin"), "null");
});
