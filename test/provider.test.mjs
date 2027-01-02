import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { providerID, poolMarker, codexBase } from "../lib/provider-config.mjs";
import { accountEligibility, createPoolRuntime, providerCredentials, webEligibility } from "../lib/pool-runtime.mjs";
import { flushProviderStats } from "../lib/provider-stats.mjs";
import { createManager } from "../lib/manager.mjs";
import { createAccountMaintenance } from "../lib/account-maintenance.mjs";
import { acquireAccountLease, releaseAccountLease, changeWithRetry } from "../lib/account-lease.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { responseBody } from "../lib/response-protocol.mjs";

const auth = { type: "api", key: poolMarker };
const initialTime = Date.parse("2026-12-01T12:00:00Z");
const account = (email = "synthetic@example.org", credentials = { accessToken: "synthetic-access" }) =>
  ({ email, group: "normal", meta: { disabled: false, tags: [], note: "" }, addedAt: new Date(initialTime).toISOString(), credentials });
const catalog = slugs => Response.json({ models: slugs.map(slug => ({ slug, display_name: slug, context_window: 128000,
  max_output_tokens: 16000, input_modalities: ["text", "image"], base_instructions: "Synthetic test instructions" })) });
const sse = events => new Response(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join(""), {
  headers: { "Content-Type": "text/event-stream", "Set-Cookie": "synthetic-secret" },
});
const finished = () => sse([{ type: "response.output_text.delta", delta: "Synthetic reply" },
  { type: "response.completed", response: { id: "resp_synthetic", object: "response", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 2 } } }]);
const request = (extra = {}) => ({ method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer must-not-forward" },
  body: JSON.stringify({ model: "synthetic-model", input: "Synthetic request", ...extra }) });
const imageRequest = () => ({ method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-image-2", prompt: "A test image" }) });

test("discovery recovery does not clear generation-origin cooldown history", async context => {
  const root = await fixture(context);
  let clock = initialTime;
  const runtime = createPoolRuntime(root, { now: () => clock });
  const row = (await readVault(root)).rows[0];
  runtime.rejected(row, new Response(null, { status: 429 }), "web", "generation");
  clock += 60001;
  runtime.recovered(row, "web", "discovery");
  runtime.rejected(row, new Response(null, { status: 429 }), "web", "generation");
  clock += 60001;
  assert.equal(runtime.cooling(row, "web"), true);
  clock += 60000;
  assert.equal(runtime.cooling(row, "web"), false);
  runtime.rejected(row, new Response(null, { status: 429 }), "web", "discovery");
  clock += 60001;
  runtime.recovered(row, "web", "discovery");
  runtime.rejected(row, new Response(null, { status: 429 }), "web", "generation");
  clock += 120001;
  assert.equal(runtime.cooling(row, "web"), true);
  clock += 120000;
  assert.equal(runtime.cooling(row, "web"), false);
});

for (const firstSource of ["generation", "discovery"]) test(`${firstSource} cooldown survives overlapping failures and recovery from another source`, async context => {
  const root = await fixture(context);
  let clock = initialTime;
  const runtime = createPoolRuntime(root, { now: () => clock });
  const row = (await readVault(root)).rows[0];
  const otherSource = firstSource === "generation" ? "discovery" : "generation";
  runtime.rejected(row, new Response(null, { status: 429, headers: { "Retry-After": "600" } }), "web", firstSource);
  clock += 1000;
  runtime.rejected(row, new Response(null, { status: 429 }), "web", otherSource);
  clock += 60001;
  assert.equal(runtime.cooling(row, "web"), true);
  runtime.recovered(row, "web", otherSource);
  assert.equal(runtime.cooling(row, "web"), true);
  clock = initialTime + 600001;
  assert.equal(runtime.cooling(row, "web"), false);
});

test("a shorter same-source Retry-After cannot shorten an existing cooldown", async context => {
  const root = await fixture(context);
  let clock = initialTime;
  const runtime = createPoolRuntime(root, { now: () => clock });
  const row = (await readVault(root)).rows[0];
  runtime.rejected(row, new Response(null, { status: 429, headers: { "Retry-After": "600" } }), "web", "generation");
  clock += 1000;
  runtime.rejected(row, new Response(null, { status: 429, headers: { "Retry-After": "1" } }), "web", "generation");
  clock += 120001;
  assert.equal(runtime.cooling(row, "web"), true);
  clock = initialTime + 600001;
  assert.equal(runtime.cooling(row, "web"), false);
});

for (const thirdUsable of [false, true]) test(`image account budget includes ${thirdUsable ? "mixed refresh and generation" : "failed authorization refreshes"}`, async context => {
  const rows = Array.from({ length: 5 }, (_, index) => account(`budget-${index}@example.org`, {
    accessToken: `expired-${index}`, refreshToken: `refresh-${index}`, expiresAt: new Date(initialTime - 1).toISOString() }));
  const root = await fixture(context, rows);
  const refreshes = [];
  let posts = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (String(url).endsWith("/oauth/token")) {
      const token = JSON.parse(init.body).refresh_token;
      refreshes.push(token);
      if (thirdUsable && token === rows[2].credentials.refreshToken) return Response.json({ access_token: "usable-third", expires_in: 3600 });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    posts++;
    return new Response(null, { status: 429 });
  } });
  const options = await loader(hooks);
  const response = await options.fetch(`${codexBase}/images/generations`, imageRequest());
  assert.equal(response.status, thirdUsable ? 429 : 401);
  assert.equal(new Set(refreshes).size, 3);
  assert.equal(refreshes.length, 3);
  assert.equal(posts, thirdUsable ? 1 : 0);
  assert.equal((await readVault(root)).rows.length, 5);
});

async function fixture(context, rows = [account()]) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-provider-"));
  context.after(async () => {
    await flushProviderStats(root);
    for (let attempt = 0; attempt < 20; attempt++) {
      try { await rm(root, { recursive: true, force: true }); return; }
      catch (error) { if (attempt === 19) throw error; await delay(20); }
    }
  });
  await changeVault(root, (await readVault(root)).revision, current => { current.push(...rows); return { changed: rows.length }; });
  return root;
}

async function loader(hooks, getAuth = async () => auth) { return hooks.auth.loader(getAuth); }

test("Codex reasoning requests normalize effort and retain encrypted history without mutating callers", () => {
  const input = { model: "test-model", input: [{ type: "reasoning", id: "old-id", encrypted_content: "opaque-history" }],
    reasoning: { effort: "ultra" }, include: ["other.field", "reasoning.encrypted_content"] };
  const normalized = JSON.parse(responseBody(input, "instructions"));
  assert.deepEqual(normalized.reasoning, { effort: "max", summary: "auto" });
  assert.deepEqual(normalized.include, ["other.field", "reasoning.encrypted_content"]);
  assert.equal(normalized.input[0].encrypted_content, "opaque-history");
  assert.equal(normalized.input[0].id, undefined);
  assert.deepEqual(input.reasoning, { effort: "ultra" });
  assert.equal(input.input[0].id, "old-id");
  assert.equal(JSON.parse(responseBody({ model: "test-model", input: "hello" })).include[0], "reasoning.encrypted_content");
  const disabled = JSON.parse(responseBody({ model: "test-model", input: "hello", reasoning: { effort: "none" } }));
  assert.deepEqual(disabled.reasoning, { effort: "none" });
  assert.equal(disabled.include, undefined);
});

test("Codex rejects malformed reasoning and include configuration locally", () => {
  for (const invalid of [{ reasoning: null }, { reasoning: [] }, { reasoning: "high" }, { include: "reasoning.encrypted_content" }, { include: [null] }]) {
    assert.throws(() => responseBody({ model: "test-model", input: "hello", ...invalid }), { code: "invalid_request", status: 400 });
  }
});

test("native hooks register a distinct provider, preserve overrides and connect without copying credentials", async context => {
  const root = await fixture(context);
  const hooks = createPoolProvider(root, { now: () => initialTime });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider[providerID].api, codexBase);
  config.provider[providerID].name = "Personal label";
  await hooks.config(config);
  assert.equal(config.provider[providerID].name, "Personal label");
  assert.equal(hooks.auth.provider, hooks.provider.id);
  assert.equal(hooks.auth.methods[0].type, "oauth");
  const existingPool = hooks.auth.methods.find(method => method.type === "api");
  assert.equal(existingPool.keyless, true);
  assert.deepEqual(await existingPool.authorize(), { type: "success", key: poolMarker });
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: "unrelated" })), {});
  assert.deepEqual(await hooks.provider.models({}, { auth: { type: "api", key: "unrelated" } }), {});
  assert.equal(JSON.stringify(await loader(hooks)).includes("synthetic-access"), false);
});

test("all registered accounts can activate the provider while runtime eligibility stays strict", async context => {
  const rows = [account("password@example.org", { password: "synthetic-password" }),
    { ...account("paused@example.org"), meta: { disabled: true } },
    { ...account("invalid@example.org"), maintenance: { status: "invalid" } },
    account("expired@example.org", { accessToken: "old", expiresAt: "2020-01-01T00:00:00Z" })];
  const root = await fixture(context, rows);
  const hooks = createPoolProvider(root, { now: () => initialTime });
  const result = await hooks.auth.methods.find(method => method.type === "api").authorize();
  assert.deepEqual(result, { type: "success", key: poolMarker });
  assert.equal(JSON.stringify(result).includes("synthetic-password"), false);
  assert.equal(accountEligibility(account("tokens@example.org", { sessionToken: "web-only" }), initialTime), "web-session-only");
});

test("model discovery is authenticated, coalesced, cloned and invalidated by account eligibility", async context => {
  const root = await fixture(context);
  let calls = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    calls++;
    assert.equal(new URL(url).pathname, "/backend-api/codex/models");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("authorization"), "Bearer synthetic-access");
    await delay(5);
    return catalog(["synthetic-model"]);
  } });
  const results = await Promise.all(Array.from({ length: 6 }, () => hooks.provider.models({}, { auth })));
  assert.equal(calls, 1);
  assert.equal(results[0]["synthetic-model"].api.npm, "@ai-sdk/openai");
  results[0]["synthetic-model"].name = "Changed";
  assert.equal(results[1]["synthetic-model"].name, "synthetic-model");
  await changeVault(root, (await readVault(root)).revision, rows => { rows[0].providerStats = { successCalls: 1 }; return { changed: 1 }; });
  await hooks.provider.models({}, { auth });
  assert.equal(calls, 1);
  await changeVault(root, (await readVault(root)).revision, rows => { rows[0].meta.disabled = true; return { changed: 1 }; });
  await assert.rejects(hooks.provider.models({}, { auth }), /没有可调用账号/);
});

test("Responses requests use selected registry credentials and aggregate non-streaming output", async context => {
  const root = await fixture(context);
  const revision = (await readVault(root)).revision;
  let posts = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    posts++;
    assert.equal(url, `${codexBase}/responses`);
    assert.equal(init.headers.get("authorization"), "Bearer synthetic-access");
    assert.equal(init.headers.get("x-untrusted"), null);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const body = JSON.parse(init.body);
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(body.instructions, "Synthetic test instructions");
    assert.equal(body.temperature, undefined);
    assert.equal(body.input[0].content[0].text, "Synthetic request");
    return finished();
  } });
  const options = await loader(hooks);
  const response = await options.fetch(`${codexBase}/responses`, request({ temperature: 0.5, max_output_tokens: 20 }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, "resp_synthetic");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(posts, 1);
  let snapshot;
  for (let attempt = 0; attempt < 40; attempt++) {
    snapshot = await createManager(root).snapshot();
    if (snapshot.accounts[0].successCalls === 1) break;
    await delay(10);
  }
  assert.equal(snapshot.accounts[0].successCalls, 1);
  assert.equal(snapshot.accounts[0].textSuccessCalls, 1);
  assert.equal(snapshot.revision, revision);
  assert.equal(JSON.stringify(snapshot).includes("synthetic-access"), false);
});

test("URLs, stateful histories and malformed requests are rejected before upstream access", async context => {
  const root = await fixture(context);
  let calls = 0;
  const hooks = createPoolProvider(root, { fetcher: async () => { calls++; throw new Error("must not call"); } });
  const options = await loader(hooks);
  for (const url of ["https://example.org/responses", `${codexBase}/responses?forward=1`, `${codexBase}/chat/completions`, `${codexBase}/responses#fragment`]) {
    assert.equal((await options.fetch(url, request())).status, 400);
  }
  for (const body of ["null", "[1]", "bad-json", JSON.stringify({ model: "synthetic-model", input: "test", stream: "true" }),
    JSON.stringify({ model: "synthetic-model", input: [{ type: "item_reference", id: "prior" }] }),
    JSON.stringify({ model: "synthetic-model", input: "test", previous_response_id: "prior" })]) {
    assert.equal((await options.fetch(`${codexBase}/responses`, { method: "POST", body })).status, 400);
  }
  assert.equal(calls, 0);
});

test("auth storage failures are sanitized before loading or dispatching a request", async context => {
  const root = await fixture(context);
  const hooks = createPoolProvider(root);
  let available = false;
  const getAuth = async () => {
    if (!available) throw new Error("sensitive-auth-file-content");
    return auth;
  };
  await assert.rejects(hooks.auth.loader(getAuth), error => error.code === "connection_unavailable" && !error.message.includes("sensitive"));
  available = true;
  const options = await hooks.auth.loader(getAuth);
  available = false;
  const response = await options.fetch(codexBase + "/responses", { method: "POST", body: "{}" });
  assert.equal(response.status, 503);
  const result = await response.text();
  assert.match(result, /connection_unavailable/);
  assert.ok(!result.includes("sensitive"));
});

test("native disconnect is checked again for every request", async context => {
  const root = await fixture(context);
  let current = auth;
  let calls = 0;
  const hooks = createPoolProvider(root, { fetcher: async () => { calls++; return finished(); } });
  const options = await loader(hooks, async () => current);
  current = undefined;
  const response = await options.fetch(`${codexBase}/responses`, request());
  assert.equal(response.status, 401);
  assert.equal(calls, 0);
});

test("HTTP failures are sanitized, enter cooldown and never replay a generation", async context => {
  const root = await fixture(context, [account("first@example.org"), account("second@example.org", { accessToken: "second-token" })]);
  const tokens = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    tokens.push(init.headers.get("authorization"));
    return new Response("synthetic-secret-upstream-body", { status: 429, headers: { "Retry-After": "120", "Set-Cookie": "synthetic-secret" } });
  } });
  const options = await loader(hooks);
  const first = await options.fetch(`${codexBase}/responses`, request());
  assert.equal(first.status, 429);
  assert.equal(first.headers.get("retry-after"), "120");
  assert.equal(first.headers.get("set-cookie"), null);
  assert.equal((await first.text()).includes("synthetic-secret"), false);
  assert.equal(tokens.length, 1);
  await options.fetch(`${codexBase}/responses`, request());
  assert.deepEqual(tokens, ["Bearer synthetic-access", "Bearer second-token"]);
});

test("expired-token refresh is shared with maintenance and rotated credentials are saved before use", async context => {
  const root = await fixture(context, [account("synthetic@example.org", { refreshToken: "rt-synthetic" })]);
  let refreshes = 0;
  let posts = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      refreshes++;
      assert.equal(JSON.parse(init.body).refresh_token, "rt-synthetic");
      return Response.json({ access_token: "fresh-token", refresh_token: "rt-rotated", expires_in: 3600 });
    }
    assert.equal((await readVault(root)).rows[0].credentials.refreshToken, "rt-rotated");
    assert.equal(init.headers.get("authorization"), "Bearer fresh-token");
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    posts++;
    return finished();
  } });
  const lease = await acquireAccountLease(root);
  const discovering = hooks.provider.models({}, { auth });
  await delay(50);
  assert.equal(refreshes, 0);
  await releaseAccountLease(root, lease.nonce);
  await discovering;
  const options = await loader(hooks);
  assert.equal((await options.fetch(`${codexBase}/responses`, request())).status, 200);
  assert.equal(refreshes, 1);
  assert.equal(posts, 1);
});

test("disabled refresh never sends stored refresh tokens", async context => {
  const root = await fixture(context, [account("synthetic@example.org", { refreshToken: "rt-synthetic" })]);
  const worker = createAccountMaintenance(root);
  context.after(() => worker.close());
  const state = await worker.status();
  await worker.saveSettings({ revision: state.revision, settings: { ...state.settings, refreshTokens: false } });
  let calls = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async () => { calls++; return finished(); } });
  const options = await loader(hooks);
  assert.equal((await options.fetch(`${codexBase}/responses`, request())).status, 401);
  assert.equal(calls, 0);
});

test("streaming preserves UTF-8 across chunks and handles Request input", async context => {
  const root = await fixture(context);
  const events = new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "中文" })}\r\n\r\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic", status: "completed" } })}\r\n\r\n`);
  const hooks = createPoolProvider(root, { fetcher: async url => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    let offset = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (offset === events.length) { controller.close(); return; }
      controller.enqueue(events.slice(offset, ++offset));
    } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const options = await loader(hooks);
  const response = await options.fetch(new Request(`${codexBase}/responses`, request({ stream: true })));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /中文/);
  assert.match(text, /response.completed/);
});

test("upstream stream errors are sanitized and truncated streams fail rather than replay", async context => {
  const root = await fixture(context);
  let posts = 0;
  const hooks = createPoolProvider(root, { fetcher: async url => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    posts++;
    return posts === 1 ? sse([{ type: "error", message: "synthetic-secret-token", code: "synthetic-secret" }]) :
      sse([{ type: "response.output_text.delta", delta: "partial" }]);
  } });
  const options = await loader(hooks);
  const first = await options.fetch(`${codexBase}/responses`, request({ stream: true }));
  const text = await first.text();
  assert.match(text, /upstream_failed/);
  assert.equal(text.includes("synthetic-secret"), false);
  const second = await options.fetch(`${codexBase}/responses`, request({ stream: true }));
  await assert.rejects(second.text(), /流式连接中断/);
  assert.equal(posts, 2);
});

test("caller cancellation releases streaming reservations and aborts the upstream", async context => {
  const root = await fixture(context);
  let cancellations = 0;
  const signals = [];
  const hooks = createPoolProvider(root, { fetcher: async (url, init) => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(["synthetic-model"]);
    signals.push(init.signal);
    return new Response(new ReadableStream({ cancel() { cancellations++; } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const options = await loader(hooks);
  const first = await options.fetch(`${codexBase}/responses`, request({ stream: true }));
  await first.body.cancel();
  const controller = new AbortController();
  const second = await options.fetch(`${codexBase}/responses`, { ...request({ stream: true }), signal: controller.signal });
  controller.abort();
  await assert.rejects(second.text(), /请求已取消/);
  assert.equal(cancellations, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

test("paused accounts and model permissions are rechecked before any generation", async context => {
  const root = await fixture(context, [account("first@example.org"), account("second@example.org", { accessToken: "second-token" })]);
  const tokens = [];
  const hooks = createPoolProvider(root, { fetcher: async (url, init) => {
    if (new URL(url).pathname.endsWith("/models")) return catalog(init.headers.get("authorization") === "Bearer synthetic-access" ? ["other-model"] : ["synthetic-model"]);
    tokens.push(init.headers.get("authorization"));
    return finished();
  } });
  const options = await loader(hooks);
  const result = await options.fetch(`${codexBase}/responses`, request());
  assert.equal(result.status, 200);
  assert.deepEqual(tokens, ["Bearer second-token"]);
  await changeWithRetry(root, rows => { rows.forEach(row => { row.meta.disabled = true; }); return { changed: 2 }; });
  assert.equal((await options.fetch(`${codexBase}/responses`, request())).status, 503);
  assert.equal(tokens.length, 1);
});

test("refresh races preserve a newly imported credential instead of overwriting it", async context => {
  const root = await fixture(context, [account("synthetic@example.org", { refreshToken: "rt-synthetic" })]);
  const hooks = createPoolProvider(root, { fetcher: async url => {
    assert.match(String(url), /oauth\/token/);
    await changeVault(root, (await readVault(root)).revision, rows => { rows[0].credentials = { accessToken: "user-replacement" }; return { changed: 1 }; });
    return Response.json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 });
  } });
  const options = await loader(hooks);
  const result = await options.fetch(`${codexBase}/responses`, request());
  assert.equal(result.status, 409);
  assert.deepEqual((await readVault(root)).rows[0].credentials, { accessToken: "user-replacement" });
});

test("runtime enforces bounded per-host concurrency without overwriting removed records", async context => {
  const root = await fixture(context, [account("one@example.org"), account("two@example.org"), account("three@example.org")]);
  const runtime = createPoolRuntime(root);
  const first = await runtime.reserve();
  const second = await runtime.reserve();
  await assert.rejects(runtime.reserve(), error => error.status === 429 && error.code === "pool_busy");
  assert.notEqual(first.row.email, second.row.email);
  await changeVault(root, (await readVault(root)).revision, rows => { rows.splice(rows.findIndex(row => row.email === first.row.email), 1); return { changed: 1 }; });
  await assert.rejects(runtime.assertCurrent(first.row), /账号在请求发出前已被更改/);
  first.release();
  second.release();
});

test("runtime single-pass selection preserves fair rotation, model filtering and busy errors", async context => {
  const root = await fixture(context, [account("one@example.org"), account("two@example.org"), account("three@example.org")]);
  const runtime = createPoolRuntime(root);
  const order = [];
  for (let index = 0; index < 6; index++) {
    const reservation = await runtime.reserve();
    order.push(reservation.row.email);
    reservation.release();
  }
  assert.deepEqual(order, ["one@example.org", "two@example.org", "three@example.org", "one@example.org", "two@example.org", "three@example.org"]);
  await assert.rejects(runtime.reserve(undefined, () => false), error => error.code === "no_matching_accounts");
  const first = await runtime.reserve(undefined, row => row.email === "one@example.org");
  await assert.rejects(runtime.reserve(undefined, row => row.email === "one@example.org"), error => error.code === "accounts_cooling");
  first.release();
});

test("invalid catalogs, storage corruption and network errors never expose upstream or storage details", async context => {
  const root = await fixture(context);
  const hooks = createPoolProvider(root, { fetcher: async () => { throw new Error("synthetic-secret-path-token"); } });
  await assert.rejects(hooks.provider.models({}, { auth }), error => !error.message.includes("synthetic-secret"));
  await writeFile(join(root, "manager.enc.json"), "broken-file");
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "registry_unavailable");
});

test("safe model discovery skips rejected authorizations and refreshes a rejected token once", async context => {
  const root = await fixture(context, [account("first@example.org"), account("second@example.org", { accessToken: "second-token", refreshToken: "rt-synthetic" })]);
  const requests = [];
  const hooks = createPoolProvider(root, { fetcher: async (url, init) => {
    requests.push(String(url));
    if (String(url).endsWith("/oauth/token")) return Response.json({ access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 });
    const token = init.headers.get("authorization");
    if (token === "Bearer synthetic-access") return new Response("private-error", { status: 403 });
    if (token === "Bearer second-token") return new Response("private-error", { status: 401 });
    assert.equal(token, "Bearer refreshed");
    assert.equal((await readVault(root)).rows[1].credentials.refreshToken, "rotated");
    return catalog(["synthetic-model"]);
  } });
  const models = await hooks.provider.models({}, { auth });
  assert.ok(models["synthetic-model"]);
  assert.equal(requests.filter(url => url.includes("/oauth/token")).length, 1);
  assert.equal(requests.filter(url => url.includes("/models")).length, 3);
  assert.equal(requests.some(url => url.endsWith("/responses")), false);
});

test("generation 401 does not refresh and replay an already sent request", async context => {
  const root = await fixture(context, [account("synthetic@example.org", { accessToken: "unexpired", refreshToken: "rt-synthetic" })]);
  const paths = [];
  const hooks = createPoolProvider(root, { fetcher: async url => {
    paths.push(new URL(url).pathname);
    return String(url).includes("/models?") ? catalog(["synthetic-model"]) : new Response("private-error", { status: 401 });
  } });
  const options = await loader(hooks);
  assert.equal((await options.fetch(`${codexBase}/responses`, request())).status, 401);
  assert.deepEqual(paths, ["/backend-api/codex/models", "/backend-api/codex/responses"]);
});

test("web sessions cannot advertise Codex models or send Responses", async context => {
  const credentials = { password: "synthetic-password", totp: "synthetic-totp", sessionToken: "synthetic-cookie",
    webAccessToken: "synthetic-web-access", webAccountId: "synthetic-web-account", accountId: "unused-oauth-account",
    webExpiresAt: new Date(initialTime + 30000).toISOString() };
  const root = await fixture(context, [account("web@example.org", credentials)]);
  const paths = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async url => {
    paths.push(new URL(url).pathname);
    if (String(url).includes("/models?")) return catalog(["web-model"]);
    return new Response("Unauthorized", { status: 401 });
  } });
  const snapshot = await createManager(root, { now: () => initialTime }).snapshot();
  assert.equal(snapshot.accounts[0].provider.state, "web-session-only");
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "web_session_required");
  const options = await loader(hooks);
  const response = await options.fetch(`${codexBase}/responses`, request({ model: "web-model", stream: false }));
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "codex_authorization_required");
  assert.deepEqual(paths, ["/backend-api/me", "/api/auth/session"]);
  assert.deepEqual((await readVault(root)).rows[0].credentials, credentials);
});

test("web credentials do not override OAuth identity, cooldowns or pauses", () => {
  const jwt = payload => `synthetic.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
  const row = account("web@example.org", { webAccessToken: jwt({ email: "web@example.org", exp: initialTime / 1000 + 60 }),
    webExpiresAt: new Date(initialTime + 3600000).toISOString() });
  assert.equal(accountEligibility(row, initialTime), "web-session-only");
  assert.equal(accountEligibility(row, initialTime + 60000), "web-session-only");
  assert.equal(providerCredentials(row, initialTime), undefined);
  assert.equal(accountEligibility({ ...row, meta: { disabled: true } }, initialTime), "paused");
  assert.equal(providerCredentials({ ...row, meta: { disabled: true } }, initialTime), undefined);
  const mismatch = { ...row, credentials: { ...row.credentials, webAccessToken: jwt({ email: "other@example.org" }) } };
  assert.equal(accountEligibility(mismatch, initialTime), "web-session-only");
  assert.equal(providerCredentials(mismatch, initialTime), undefined);
  assert.equal(accountEligibility(account("web@example.org", { sessionToken: "synthetic-cookie" }), initialTime), "web-session-only");
  const mixed = { ...row, credentials: { ...row.credentials, accessToken: "synthetic-oauth-access", refreshToken: "synthetic-refresh" } };
  assert.equal(providerCredentials(mixed, initialTime).accessToken, "synthetic-oauth-access");
  for (const status of ["invalid", "identity-mismatch", "blocked", "rate-limited", "transient-error"]) {
    const candidate = { ...mixed, maintenance: { status, nextCheckAt: new Date(initialTime + 3600000).toISOString() } };
    assert.equal(accountEligibility(candidate, initialTime), ["invalid", "identity-mismatch"].includes(status) ? "invalid" : "cooldown");
    assert.equal(providerCredentials(candidate, initialTime), undefined);
  }
});

test("expired OAuth refreshes its own credentials rather than falling back to a web session", async context => {
  const credentials = { accessToken: "expired-oauth", refreshToken: "synthetic-refresh",
    expiresAt: new Date(initialTime - 1).toISOString(), webAccessToken: "synthetic-web-access" };
  const root = await fixture(context, [account("web@example.org", credentials)]);
  const paths = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    paths.push(new URL(url).pathname);
    if (String(url).endsWith("/oauth/token")) return Response.json({ access_token: "refreshed-oauth", refresh_token: "rotated-oauth", expires_in: 3600 });
    if (String(url).endsWith("/backend-api/me")) {
      assert.equal(init.headers.get("authorization"), `Bearer ${credentials.webAccessToken}`);
      return new Response(null, { status: 401 });
    }
    assert.equal(init.headers.get("authorization"), "Bearer refreshed-oauth");
    return catalog(["oauth-model"]);
  } });
  assert.ok((await hooks.provider.models({}, { auth }))["oauth-model"]);
  assert.deepEqual(paths, ["/oauth/token", "/backend-api/codex/models", "/backend-api/me"]);
  const saved = (await readVault(root)).rows[0].credentials;
  assert.equal(saved.accessToken, "refreshed-oauth");
  assert.equal(saved.webAccessToken, credentials.webAccessToken);
});

test("discovery skips web sessions and invalid OAuth without mutating either", async context => {
  const rejected = { ...account("first@example.org", { accessToken: "invalid-oauth", refreshToken: "synthetic-refresh",
    webAccessToken: "rejected-web-access" }), maintenance: { status: "invalid" } };
  const root = await fixture(context, [rejected, account("second@example.org", { webAccessToken: "accepted-web-access" }),
    account("oauth@example.org", { accessToken: "accepted-oauth-access" })]);
  const tokens = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    assert.equal(new URL(url).pathname, "/backend-api/codex/models");
    const token = init.headers.get("authorization");
    tokens.push(token);
    return catalog(["oauth-model"]);
  } });
  assert.ok((await hooks.provider.models({}, { auth }))["oauth-model"]);
  assert.deepEqual(tokens, ["Bearer accepted-oauth-access"]);
  assert.deepEqual((await readVault(root)).rows[0].credentials, rejected.credentials);
});

test("model catalogs are invalidated when the selected token changes without a vault write", async context => {
  let now = initialTime;
  const credentials = { accessToken: "short-oauth-access",
    expiresAt: new Date(initialTime + 5000).toISOString(), webAccessToken: "synthetic-web-access" };
  const root = await fixture(context, [account("web@example.org", credentials)]);
  const tokens = [];
  const hooks = createPoolProvider(root, { now: () => now, fetcher: async (url, init) => {
    if (new URL(url).pathname === "/backend-api/me") return new Response("Unauthorized", { status: 401 });
    assert.equal(new URL(url).pathname, "/backend-api/codex/models");
    const token = init.headers.get("authorization");
    tokens.push(token);
    return catalog([token === "Bearer short-oauth-access" ? "oauth-model" : "web-model"]);
  } });
  assert.deepEqual(Object.keys(await hooks.provider.models({}, { auth })).sort(), ["gpt-image-2", "oauth-model"]);
  now += 6000;
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "web_session_required");
  assert.deepEqual(tokens, ["Bearer short-oauth-access"]);
  const options = await loader(hooks);
  assert.notEqual((await options.fetch(`${codexBase}/responses`, request({ model: "oauth-model" }))).status, 200);
  assert.equal(tokens.length, 1);
});

test("web generation is rejected locally without refresh or account replay", async context => {
  const root = await fixture(context, [account("web@example.org", { webAccessToken: "synthetic-web-access" })]);
  const paths = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async url => {
    paths.push(new URL(url).pathname);
    return String(url).includes("/models?") ? catalog(["web-model"]) : new Response("private-error", { status: 401 });
  } });
  const options = await loader(hooks);
  assert.equal((await options.fetch(`${codexBase}/responses`, request({ model: "web-model" }))).status, 403);
  assert.deepEqual(paths, []);
});

test("discovery unions account models and routes with the selected account's own instructions", async context => {
  const root = await fixture(context, [account("one@example.org", { accessToken: "one-access" }),
    account("two@example.org", { accessToken: "two-access" })]);
  const calls = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    const token = init.headers.get("authorization");
    calls.push({ path: new URL(url).pathname, token });
    if (String(url).includes("/models")) {
      const slug = token === "Bearer one-access" ? "model-one" : "model-two";
      return Response.json({ models: [{ slug, base_instructions: `${slug} private instructions` }] });
    }
    const body = JSON.parse(init.body);
    assert.equal(token, `Bearer ${body.model === "model-one" ? "one" : "two"}-access`);
    assert.match(body.instructions, new RegExp(`${body.model} private instructions`));
    return finished();
  } });
  const models = await hooks.provider.models({}, { auth });
  assert.ok(models["model-one"]);
  assert.ok(models["model-two"]);
  assert.equal(calls.length, 2);
  const options = await loader(hooks);
  for (const model of ["model-two", "model-one"]) {
    const response = await options.fetch(`${codexBase}/responses`, request({ model }));
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(calls.length, 4);
});

test("model routing can reach a fourth account without submitting to unauthorized accounts", async context => {
  const rows = Array.from({ length: 5 }, (_, index) => account(`account-${index}@example.org`, { accessToken: `access-${index}` }));
  const root = await fixture(context, rows);
  const models = [], generations = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    const token = init.headers.get("authorization");
    if (String(url).includes("/models")) {
      models.push(token);
      return catalog([token === "Bearer access-3" ? "target-model" : "other-model"]);
    }
    generations.push(token);
    return finished();
  } });
  const options = await loader(hooks);
  const response = await options.fetch(`${codexBase}/responses`, request({ model: "target-model" }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(models.length, 4);
  assert.deepEqual(generations, ["Bearer access-3"]);
  const unavailable = await options.fetch(`${codexBase}/responses`, request({ model: "absent-model" }));
  assert.equal(unavailable.status, 403);
  assert.match(await unavailable.text(), /model_unavailable/);
  assert.equal(generations.length, 1);
});

test("refresh failure before generation falls through to another account and stays cooled", async context => {
  const expired = { accessToken: "expired-access", refreshToken: "invalid-refresh", expiresAt: new Date(initialTime - 1).toISOString() };
  const root = await fixture(context, [account("bad@example.org", expired), account("good@example.org", { accessToken: "good-access" })]);
  let refreshes = 0, generations = 0;
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (String(url).endsWith("/oauth/token")) { refreshes++; return new Response("private-details", { status: 400 }); }
    assert.equal(init.headers.get("authorization"), "Bearer good-access");
    if (String(url).includes("/models")) return catalog(["target-model"]);
    generations++;
    return finished();
  } });
  const options = await loader(hooks);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await options.fetch(`${codexBase}/responses`, request({ model: "target-model" }));
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(refreshes, 1);
  assert.equal(generations, 2);
  assert.deepEqual((await readVault(root)).rows[0].credentials, expired);
});

test("refreshed identity mismatch is not persisted and cannot block a valid account", async context => {
  const jwt = payload => `synthetic.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
  for (const payload of [{ email: "another@example.org" }, { email: "bad@example.org", chatgpt_account_id: "wrong-account" },
    { email: "bad@example.org", exp: initialTime / 1000 - 1 }]) {
    const original = { accessToken: "expired-access", refreshToken: "old-refresh", accountId: "expected-account", expiresAt: new Date(initialTime - 1).toISOString() };
    const root = await fixture(context, [account("bad@example.org", original), account("good@example.org", { accessToken: "good-access" })]);
    const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
      if (String(url).endsWith("/oauth/token")) return Response.json({ access_token: jwt(payload), refresh_token: "must-not-persist" });
      assert.equal(init.headers.get("authorization"), "Bearer good-access");
      return catalog(["good-model"]);
    } });
    assert.ok((await hooks.provider.models({}, { auth }))["good-model"]);
    assert.deepEqual((await readVault(root)).rows[0].credentials, original);
  }
});

test("non-object JWT hints never crash provider admission", () => {
  for (const payload of [null, [], 1, "not-claims"]) {
    const token = `synthetic.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.synthetic`;
    assert.equal(accountEligibility(account("one@example.org", { accessToken: token }), initialTime), "eligible");
    assert.equal(webEligibility(account("one@example.org", { webAccessToken: token }), initialTime), "eligible");
  }
});

test("discovery work is bounded and the next discovery visits previously unprobed accounts", async context => {
  const root = await fixture(context, Array.from({ length: 35 }, (_, index) =>
    account(`account-${index}@example.org`, { accessToken: `access-${index}` })));
  let now = initialTime;
  const calls = [];
  const hooks = createPoolProvider(root, { now: () => now, fetcher: async (_url, init) => {
    const token = init.headers.get("authorization").replace("Bearer ", "");
    calls.push(token);
    return catalog([`model-${token}`]);
  } });
  const first = await hooks.provider.models({}, { auth });
  assert.equal(calls.length, 32);
  assert.equal(first["model-access-34"], undefined);
  now += 60001;
  const second = await hooks.provider.models({}, { auth });
  assert.equal(calls.length, 64);
  assert.ok(second["model-access-34"]);
});

test("coalesced discovery never publishes models for an account removed while awaiting another catalog", async context => {
  const root = await fixture(context, [account("one@example.org", { accessToken: "one-access" }), account("two@example.org", { accessToken: "two-access" })]);
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (_url, init) => {
    const first = init.headers.get("authorization") === "Bearer one-access";
    if (!first) await changeVault(root, (await readVault(root)).revision, rows => {
      rows.splice(rows.findIndex(row => row.email === "one@example.org"), 1);
      return { changed: 1 };
    });
    return catalog([first ? "removed-model" : "remaining-model"]);
  } });
  const results = await Promise.all([hooks.provider.models({}, { auth }), hooks.provider.models({}, { auth })]);
  for (const models of results) {
    assert.equal(models["removed-model"], undefined);
    assert.ok(models["remaining-model"]);
  }
});

test("multiple proven accounts never cause a generation replay and cooling retains its meaning", async context => {
  const root = await fixture(context, [account("one@example.org", { accessToken: "one-access" }), account("two@example.org", { accessToken: "two-access" })]);
  const generations = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    if (String(url).includes("/models")) return catalog(["target-model"]);
    generations.push(init.headers.get("authorization"));
    return new Response("private upstream failure", { status: generations.length === 1 ? 401 : 503 });
  } });
  await hooks.provider.models({}, { auth });
  const options = await loader(hooks);
  assert.equal((await options.fetch(`${codexBase}/responses`, request({ model: "target-model" }))).status, 401);
  assert.equal(generations.length, 1);
  assert.equal((await options.fetch(`${codexBase}/responses`, request({ model: "target-model" }))).status, 502);
  assert.equal(generations.length, 2);
  assert.notEqual(generations[0], generations[1]);
  const cooled = await options.fetch(`${codexBase}/responses`, request({ model: "target-model" }));
  assert.equal(cooled.status, 429);
  assert.match(await cooled.text(), /accounts_cooling/);
  assert.equal(generations.length, 2);
});

test("image generation fails over once per account after an explicit rejection", async context => {
  const root = await fixture(context, [account("first@example.org", { accessToken: "first-access" }),
    account("second@example.org", { accessToken: "second-access" })]);
  const attempts = [];
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYBsAAAAASUVORK5CYII=";
  const hooks = createPoolProvider(root, { fetcher: async (url, init) => {
    attempts.push(init.headers.get("authorization"));
    if (attempts.length === 1) return new Response("private upstream failure", { status: 401 });
    return Response.json({ data: [{ b64_json: png }] });
  } });
  const options = await loader(hooks);
  const result = await options.fetch(`${codexBase}/images/generations`, imageRequest());
  assert.equal(result.status, 200);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
});

test("image requests do not replay service or network failures", async context => {
  const root = await fixture(context, ["one", "two", "three", "four"].map(email => account(`${email}@example.org`, { accessToken: `${email}-access` })));
  const attempted = [];
  const hooks = createPoolProvider(root, { fetcher: async (_url, init) => {
    attempted.push(init.headers.get("authorization"));
    return new Response("temporary upstream failure", { status: 503 });
  } });
  const options = await loader(hooks);
  const failed = await options.fetch(`${codexBase}/images/generations`, imageRequest());
  assert.equal(failed.status, 502);
  assert.equal(attempted.length, 1);

  const networkRoot = await fixture(context, [account("network@example.org", { accessToken: "network-access" }),
    account("unused@example.org", { accessToken: "unused-access" })]);
  let networkCalls = 0;
  const networkHooks = createPoolProvider(networkRoot, { fetcher: async () => {
    networkCalls++;
    throw new Error("connection reset");
  } });
  const networkOptions = await loader(networkHooks);
  const networkFailure = await networkOptions.fetch(`${codexBase}/images/generations`, imageRequest());
  assert.equal(networkFailure.status, 503);
  assert.equal(networkCalls, 1);
});

test("image rejection attempts stop at three distinct accounts and preserve the vault", async context => {
  const rows = Array.from({ length: 5 }, (_, index) => account(`bounded-${index}@example.org`, { accessToken: `bounded-${index}` }));
  const root = await fixture(context, rows);
  const before = await readVault(root);
  const tokens = [];
  const options = await loader(createPoolProvider(root, { now: () => initialTime, fetcher: async (_url, init) => {
    tokens.push(init.headers.get("Authorization"));
    return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  } }));
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 429);
  assert.equal(tokens.length, 3);
  assert.equal(new Set(tokens).size, 3);
  assert.deepEqual(await readVault(root), before);
});

test("unknown server failures cool accounts without replaying a generation", async context => {
  const root = await fixture(context, [account("server-a@example.org"), account("server-b@example.org")]);
  let posts = 0;
  const options = await loader(createPoolProvider(root, { now: () => initialTime, fetcher: async () => {
    posts++;
    return new Response(null, { status: 500 });
  } }));
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 502);
  assert.equal(posts, 1);
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 502);
  assert.equal(posts, 2);
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 429);
  assert.equal(posts, 2);
});

test("incomplete successful image responses cool accounts without duplicate submissions", async context => {
  const root = await fixture(context);
  let posts = 0;
  const options = await loader(createPoolProvider(root, { now: () => initialTime, fetcher: async () => {
    posts++;
    return Response.json({ data: [] });
  } }));
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 502);
  assert.equal(posts, 1);
  assert.equal((await options.fetch(`${codexBase}/images/generations`, imageRequest())).status, 429);
  assert.equal(posts, 1);
});

test("cooldown increases, honors HTTP dates, isolates channels and resets after success or credential changes", async context => {
  const root = await fixture(context);
  let clock = initialTime;
  const runtime = createPoolRuntime(root, { now: () => clock });
  const row = (await readVault(root)).rows[0];
  runtime.rejected(row, new Response(null, { status: 503 }));
  assert.equal(runtime.cooling(row), true);
  assert.equal(runtime.cooling(row, "web"), false);
  clock += 30001;
  assert.equal(runtime.cooling(row), false);
  runtime.rejected(row, new Response(null, { status: 503 }));
  clock += 30001;
  assert.equal(runtime.cooling(row), true);
  clock += 30000;
  assert.equal(runtime.cooling(row), false);
  runtime.rejected(row, new Response(null, { status: 429, headers: { "Retry-After": new Date(clock + 600000).toUTCString() } }));
  clock += 599000;
  assert.equal(runtime.cooling(row), true);
  clock += 2000;
  assert.equal(runtime.cooling(row), false);
  runtime.record(row, true);
  runtime.rejected(row, new Response(null, { status: 503 }));
  clock += 30001;
  assert.equal(runtime.cooling(row), false);
  runtime.rejected(row, new Response(null, { status: 401 }));
  assert.equal(runtime.cooling(row), true);
  assert.equal(runtime.cooling({ ...row, credentials: { accessToken: "updated-credential" } }), false);
});

test("cancellation during credential preparation releases the reservation without probing another account", async context => {
  const root = await fixture(context, [account("expired@example.org", { accessToken: "expired-access", refreshToken: "old-refresh", expiresAt: new Date(initialTime - 1).toISOString() }),
    account("good@example.org", { accessToken: "good-access" })]);
  const controller = new AbortController();
  let calls = 0;
  const runtime = createPoolRuntime(root, { now: () => initialTime, fetcher: async () => {
    calls++;
    controller.abort();
    throw controller.signal.reason;
  } });
  await assert.rejects(runtime.reserve(controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  const next = await runtime.reserve(undefined, row => row.email === "good@example.org");
  assert.equal(next.row.email, "good@example.org");
  next.release();
});
