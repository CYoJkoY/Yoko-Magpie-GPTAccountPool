import assert from "node:assert/strict";
import { webImageModels } from "../lib/web-image-models.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { flushProviderStats } from "../lib/provider-stats.mjs";
import { codexBase, poolMarker, providerID } from "../lib/provider-config.mjs";
import { imageCatalog, imageRequest, imageResponse } from "../lib/image-protocol.mjs";
import { Readable } from "node:stream";
import { writeFile } from "node:fs/promises";
import { WebLoginError } from "../lib/web-login-browser.mjs";

const initialTime = Date.parse("2026-12-01T12:00:00Z");
const auth = { type: "api", key: poolMarker };
const model = (slug, extra = {}) => ({ slug, context_window: 128000, max_output_tokens: 16000,
  input_modalities: ["text", "image"], base_instructions: `Instructions for ${slug}`, ...extra });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const codexToken = "codex-image-fixture-token";
const webToken = "web-image-fixture-token";
const webBase = "https://chatgpt.com/backend-api";
const finished = (extra = {}) => Response.json({ created: 1234567890,
  data: [{ b64_json: png, revised_prompt: "A synthetic picture" }], ...extra },
{ headers: { "Set-Cookie": "must-not-forward" } });
const generation = (extra = {}) => ({ method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-image-2", prompt: "A synthetic picture", ...extra }) });

async function fixture(context, items = [model("gpt-5.4-mini")], respond = finished, webRespond, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-images-"));
  context.after(async () => {
    await flushProviderStats(root);
    assert.ok(resolve(root).startsWith(`${resolve(tmpdir())}${sep}gptfree-images-`));
    await rm(root, { recursive: true, force: true });
  });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ email: "image-test@example.org", group: "normal", meta: { disabled: false, tags: [], note: "" },
      addedAt: new Date(initialTime).toISOString(), credentials: { accessToken: codexToken } });
    return { changed: 1 };
  });
  const requests = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, ...overrides, fetcher: async (url, init) => {
    requests.push({ url: String(url), ...init });
    const address = String(url);
    if (address.startsWith(`${codexBase}/models?`)) return Response.json({ models: items });
    if ([`${codexBase}/images/generations`, `${codexBase}/images/edits`].includes(address)) return respond();
    if (webRespond) return webRespond(address, init);
    if (address === `${webBase}/me`) return Response.json({ email: "image-test@example.org" });
    if (address === `${webBase}/conversation/init`) return Response.json({});
    if (address === `${webBase}/models`) return Response.json({ models: items });
    assert.fail(`Unexpected upstream request: ${address}`);
  } });
  const options = await hooks.auth.loader(async () => auth);
  return { hooks, options, requests, root };
}

async function webOnly(root, maintenance = { status: "healthy", imageQuota: 5 }) {
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials = { webAccessToken: webToken, webAccountId: "web-fixture-account",
      webExpiresAt: new Date(initialTime + 60000).toISOString() };
    rows[0].maintenance = maintenance;
    return { changed: 1 };
  });
}

for (const semantic of [false, true]) test(`web generation changes accounts after ${semantic ? "semantic" : "HTTP"} preflight rate limiting and skips the cooling account`, async context => {
  const limited = [];
  const { options, requests, root } = await fixture(context, [], finished, (address, init) => {
    const token = init.headers.get("Authorization");
    if (address === `${webBase}/sentinel/chat-requirements`) {
      if (!limited.length) limited.push(token);
      if (limited.includes(token)) return semantic ? Response.json({ error: { code: "rate_limit_exceeded" } }) : new Response(null, { status: 429 });
    }
    if (address === `${webBase}/me` && token === "Bearer other-web-token") return Response.json({ email: "other-image@example.org" });
    return webResponse(address);
  });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ ...structuredClone(rows[0]), email: "other-image@example.org", credentials: {
      webAccessToken: "other-web-token", webAccountId: "other-web-account", webExpiresAt: new Date(initialTime + 60000).toISOString() } });
    return { changed: 1 };
  });
  const first = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(first.status, 200, await first.clone().text());
  const firstAttempts = requests.filter(item => item.url === `${webBase}/sentinel/chat-requirements`);
  assert.equal(firstAttempts.length, 2);
  assert.notEqual(firstAttempts[0].headers.get("Authorization"), firstAttempts[1].headers.get("Authorization"));
  const start = requests.length;
  assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }))).status, 200);
  assert.equal(requests.slice(start).some(item => item.headers?.get("Authorization") === limited[0]), false);
  assert.equal(requests.some(item => item.url.startsWith(codexBase)), false);
});

test("web discovery network failures are sanitized and cooled without blaming the vault", async context => {
  const { root, hooks, requests } = await fixture(context, [], finished,
    () => { throw new TypeError("private-network-and-account-diagnostic"); });
  await webOnly(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(hooks.provider.models({}, { auth }), error =>
      error.code === "web_image_unavailable" && !String(error).includes("private-network-and-account-diagnostic"));
  }
  assert.equal(requests.length, 1);
});

test("a provider discovery deadline cools a stalled account and releases its reservation", async context => {
  const keepAlive = setTimeout(() => {}, 20000);
  context.after(() => clearTimeout(keepAlive));
  let clock = initialTime;
  let stall = true;
  const { root, hooks, options, requests } = await fixture(context, [], finished, (address, init) => {
    if (stall) return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
    return webResponse(address);
  }, { now: () => clock });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webExpiresAt = new Date(initialTime + 600000).toISOString();
    return { changed: 1 };
  });
  await assert.rejects(hooks.provider.models({}, { auth }), { code: "model_discovery_timeout" });
  await assert.rejects(hooks.provider.models({}, { auth }), { code: "model_discovery_timeout" });
  assert.equal(requests.length, 1);
  assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }))).status, 429);
  assert.equal(requests.length, 1);
  clock += 30001;
  stall = false;
  assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }))).status, 200);
});

for (const reason of ["AbortError", "TimeoutError"]) test(`caller ${reason} cancellation of web discovery does not penalize the account`, async context => {
  const controller = new AbortController();
  let start;
  const started = new Promise(resolve => { start = resolve; });
  let stall = true;
  const { root, options } = await fixture(context, [], finished, (address, init) => {
    if (stall) return new Promise((resolve, reject) => {
      start();
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
    return webResponse(address);
  });
  await webOnly(root);
  const pending = options.fetch(`${codexBase}/images/generations`, { ...generation({ model: "gpt-image-web" }), signal: controller.signal });
  await started;
  controller.abort(new DOMException("Caller cancelled", reason));
  assert.notEqual((await pending).status, 200);
  stall = false;
  assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }))).status, 200);
});

test("the image request deadline cools stalled discovery rather than treating it as caller cancellation", async context => {
  let start;
  const started = new Promise(resolve => { start = resolve; });
  const { root, options, requests } = await fixture(context, [], finished, (address, init) => new Promise((resolve, reject) => {
    start();
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }));
  await webOnly(root);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  await started;
  context.mock.timers.tick(300001);
  assert.equal((await pending).status, 504);
  context.mock.timers.reset();
  const before = requests.length;
  assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }))).status, 429);
  assert.equal(requests.length, before);
});

test("successful web discovery resets discovery backoff", async context => {
  let clock = initialTime;
  let rejectDiscovery = true;
  const { root, hooks, requests } = await fixture(context, [], finished, address => {
    if (address === `${webBase}/me` && rejectDiscovery) return new Response(null, { status: 429 });
    return webResponse(address);
  }, { now: () => clock });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webExpiresAt = new Date(initialTime + 600000).toISOString();
    return { changed: 1 };
  });
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.status === 429);
  clock += 60001;
  rejectDiscovery = false;
  assert.ok((await hooks.provider.models({}, { auth }))["gpt-image-web"]);
  clock += 60001;
  rejectDiscovery = true;
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.status === 429);
  clock += 60001;
  rejectDiscovery = false;
  assert.ok((await hooks.provider.models({}, { auth }))["gpt-image-web"]);
  assert.equal(requests.filter(item => item.url === `${webBase}/me`).length, 4);
});

for (const rediscover of [false, true]) test(`healthy web accounts rotate despite ${rediscover ? "periodic discovery" : "a warm capability cache"}`, async context => {
  let clock = initialTime;
  const { root, hooks, options, requests } = await fixture(context, [], finished, (address, init) => {
    if (address === `${webBase}/me`) {
      const index = init.headers.get("Authorization").slice("Bearer fair-".length);
      return Response.json({ email: `fair-${index}@example.org` });
    }
    return webResponse(address);
  }, { now: () => clock });
  await changeVault(root, (await readVault(root)).revision, rows => {
    const template = rows[0];
    rows.splice(0, rows.length, ...Array.from({ length: 3 }, (_, index) => ({ ...structuredClone(template),
      email: `fair-${index}@example.org`, credentials: { webAccessToken: `fair-${index}`, webAccountId: `fair-id-${index}`,
        webExpiresAt: new Date(initialTime + 3600000).toISOString() } })));
    return { changed: 1 };
  });
  for (let index = 0; index < 6; index++) {
    if (rediscover) {
      clock += 60001;
      await hooks.provider.models({}, { auth });
    }
    const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(response.status, 200, await response.clone().text());
  }
  const submitted = requests.filter(item => item.url === `${webBase}/f/conversation`);
  assert.deepEqual(Array.from({ length: 3 }, (_, index) => submitted.filter(item =>
    item.headers.get("Authorization") === `Bearer fair-${index}`).length), [2, 2, 2]);
});

test("request-specific HTTP400 errors do not falsely claim account cooldown", async context => {
  const { options } = await fixture(context, [model("gpt-image-2")], () => new Response(null, { status: 400 }));
  const response = await options.fetch(`${codexBase}/images/generations`, generation());
  assert.equal(response.status, 502);
  assert.doesNotMatch((await response.json()).error.message, /已进入冷却/);
});

test("web discovery timeouts are not reported as vault failures and keep private diagnostics hidden", async context => {
  for (const name of ["TimeoutError", "AbortError"]) {
    const { root, hooks } = await fixture(context, [], finished,
      () => { throw new DOMException("private-network-and-account-diagnostic", name); });
    await webOnly(root);
    await assert.rejects(hooks.provider.models({}, { auth, refresh: true }), error =>
      error.code === "model_discovery_timeout" && error.status === 504 && !String(error).includes("private-network-and-account-diagnostic"));
  }
});

for (const semantic of [false, true]) test(`a web account is probed again after its ${semantic ? "semantic" : "HTTP"} discovery cooldown expires`, async context => {
  let clock = initialTime;
  let probes = 0;
  const { root, hooks } = await fixture(context, [], finished, address => {
    if (address === `${webBase}/me` && ++probes === 1) return semantic ?
      Response.json({ error: { code: "rate_limit_exceeded" } }) : new Response(null, { status: 429 });
    return webResponse(address);
  }, { now: () => clock });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webExpiresAt = new Date(initialTime + 600000).toISOString();
    return { changed: 1 };
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(hooks.provider.models({}, { auth }), { code: "web_image_rate_limited" });
  }
  assert.equal(probes, 1);
  clock += 60001;
  assert.ok((await hooks.provider.models({}, { auth }))["gpt-image-web"]);
  assert.equal(probes, 2);
});

for (const phase of ["discovery", "preflight", "submission-json", "submission-sse"]) for (const dated of [false, true]) {
  test(`${phase} semantic rate limiting preserves ${dated ? "HTTP-date" : "seconds"} Retry-After without replay`, async context => {
    let clock = initialTime;
    let limited = true;
    const path = phase === "discovery" ? "/me" : phase === "preflight" ? "/sentinel/chat-requirements" : "/f/conversation";
    const { root, hooks, options, requests } = await fixture(context, [], finished, address => {
      if (limited && address === `${webBase}${path}`) {
        limited = false;
        const headers = { "Retry-After": dated ? new Date(initialTime + 600000).toUTCString() : "600" };
        const value = { error: { code: "rate_limit_exceeded" } };
        return phase === "submission-sse" ? new Response(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`,
          { headers: { ...headers, "content-type": "text/event-stream" } }) : Response.json(value, { headers });
      }
      return webResponse(address);
    }, { now: () => clock });
    await webOnly(root);
    await changeVault(root, (await readVault(root)).revision, rows => {
      rows[0].credentials.webExpiresAt = new Date(initialTime + 1800000).toISOString();
      return { changed: 1 };
    });
    if (phase === "discovery") {
      await assert.rejects(hooks.provider.models({}, { auth }), { code: "web_image_rate_limited" });
    } else {
      const failed = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
      assert.equal(failed.status, 429);
      assert.equal((await failed.json()).error.code, "web_image_rate_limited");
    }
    const count = requests.length;
    assert.equal(requests.filter(item => item.url === `${webBase}/f/conversation`).length, phase.startsWith("submission") ? 1 : 0);
    clock += 61000;
    const cooling = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(cooling.status, 429);
    assert.equal(requests.length, count);
    clock = initialTime + 600001;
    const recovered = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(recovered.status, 200, await recovered.clone().text());
  });
}

test("web discovery and generation share one half-open account reservation", async context => {
  let clock = initialTime;
  let probes = 0;
  let releaseProbe, startProbe;
  const pending = new Promise(resolve => { releaseProbe = resolve; });
  const started = new Promise(resolve => { startProbe = resolve; });
  context.after(() => releaseProbe());
  const { root, hooks, options } = await fixture(context, [], finished, async address => {
    if (address === `${webBase}/me`) {
      if (++probes === 1) return new Response(null, { status: 429 });
      startProbe();
      await pending;
    }
    return webResponse(address);
  }, { now: () => clock });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webExpiresAt = new Date(initialTime + 600000).toISOString();
    return { changed: 1 };
  });
  await assert.rejects(hooks.provider.models({}, { auth }), { code: "web_image_rate_limited" });
  clock += 60001;
  const discovery = hooks.provider.models({}, { auth });
  try {
    await Promise.race([started, discovery.then(() => assert.fail("Recovery must probe the account"))]);
    const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(response.status, 429);
    assert.equal(probes, 2);
  } finally { releaseProbe(); await discovery; }
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(probes, 2);
});

test("a rejected web generation bootstrap can switch to another account", async context => {
  let transports = 0;
  let submissions = 0;
  const { root, options } = await fixture(context, [], finished, undefined, { webTransportFactory: async () => {
    const index = ++transports;
    return { close() {}, async fetch(url, init) {
      if (url === "https://chatgpt.com/") return new Response("", { status: index === 2 ? 403 : 200 });
      if (url === `${webBase}/me` && init.headers.get("Authorization") === "Bearer other-web-token") {
        return Response.json({ email: "other-image@example.org" });
      }
      if (url === `${webBase}/f/conversation`) submissions++;
      return webResponse(url);
    } };
  } });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ ...structuredClone(rows[0]), email: "other-image@example.org", credentials: {
      ...rows[0].credentials, webAccessToken: "other-web-token", webAccountId: "other-web-account" } });
    return { changed: 1 };
  });
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(transports, 4);
  assert.equal(submissions, 1);
});

for (const challenge of ["json", "cloudflare"]) test(`${challenge} verification on an uncertain web submission never switches accounts`, async context => {
  const { root, options, requests } = await fixture(context, [], finished, (address, init) => {
    if (address === `${webBase}/f/conversation`) return challenge === "json" ?
      Response.json({ error: "verification_required" }, { status: 503 }) :
      new Response("challenge", { status: 503, headers: { "cf-mitigated": "challenge" } });
    if (address === `${webBase}/me` && init.headers.get("Authorization") === "Bearer other-web-token") {
      return Response.json({ email: "other-image@example.org" });
    }
    return webResponse(address);
  });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ ...structuredClone(rows[0]), email: "other-image@example.org", credentials: {
      ...rows[0].credentials, webAccessToken: "other-web-token", webAccountId: "other-web-account" } });
    return { changed: 1 };
  });
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "web_verification_required");
  assert.equal(requests.filter(item => item.url === `${webBase}/f/conversation`).length, 1);
  assert.ok(requests.every(item => !item.url.startsWith(codexBase)));
});

for (const discoverFirst of [false, true]) test(`web routing ${discoverFirst ? "prefers proven capability" : "fails over from missing capability"} before submitting`, async context => {
  const { root, hooks, options, requests } = await fixture(context, [], finished, (address, init) => {
    const capable = init.headers.get("Authorization") === "Bearer capable-web-token";
    if (address === `${webBase}/me` && capable) return Response.json({ email: "capable-image@example.org" });
    if (address === `${webBase}/conversation/init` && !capable) return Response.json({});
    return webResponse(address);
  });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    const capable = { ...structuredClone(rows[0]), email: "capable-image@example.org", credentials: {
      ...rows[0].credentials, webAccessToken: "capable-web-token" } };
    if (discoverFirst) rows.unshift(capable);
    else rows.push(capable);
    return { changed: 1 };
  });
  if (discoverFirst) assert.ok((await hooks.provider.models({}, { auth }))["gpt-image-web"]);
  const start = requests.length;
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 200, await response.clone().text());
  const submitted = requests.slice(start).filter(item => item.url === `${webBase}/f/conversation`);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].headers.get("Authorization"), "Bearer capable-web-token");
  if (discoverFirst) assert.equal(requests.slice(start).some(item => item.headers?.get("Authorization") === `Bearer ${webToken}`), false);
});

for (const verification of [false, true]) test(`HTTP-success submission ${verification ? "verification pauses" : "quota cools"} without automatic replay`, async context => {
  let clock = initialTime;
  const { root, hooks, options, requests } = await fixture(context, [], finished, address => {
    if (address === `${webBase}/f/conversation`) return Response.json({ error: {
      code: verification ? "verification_required" : "rate_limit_exceeded" } });
    return webResponse(address);
  }, { now: () => clock });
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webExpiresAt = new Date(initialTime + 600000).toISOString();
    return { changed: 1 };
  });
  const first = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(first.status, verification ? 403 : 429);
  assert.equal((await first.json()).error.code, verification ? "web_verification_required" : "web_image_rate_limited");
  clock += 31000;
  const second = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(second.status, verification ? 403 : 429);
  assert.equal(requests.filter(item => item.url === `${webBase}/f/conversation`).length, 1);
  if (verification) {
    assert.ok((await hooks.provider.models({}, { auth, refresh: true }))["gpt-image-web"]);
    assert.equal(requests.filter(item => item.url === `${webBase}/me`).length, 2);
  }
});

function webResponse(address) {
  if (address === `${webBase}/me`) return Response.json({ email: "image-test@example.org" });
  if (address === `${webBase}/conversation/init`) return Response.json({ default_model_slug: "web-vision",
    limits_progress: [{ feature_name: "image_gen" }] });
  if (address === `${webBase}/models`) return Response.json({ models: [{ slug: "web-vision" }] });
  if (address === `${webBase}/sentinel/chat-requirements`) return Response.json({ token: "fixture-requirements-token" });
  if (address === `${webBase}/f/conversation/prepare`) return Response.json({ conduit_token: "fixture-conduit-token" });
  if (address === `${webBase}/f/conversation`) return new Response(`data: ${JSON.stringify({ conversation_id: "conversation-fixture",
    message: { content: { content_type: "multimodal_text", parts: [
      { content_type: "image_asset_pointer", asset_pointer: "file-service://file-generated" }] } } })}\n\ndata: [DONE]\n\n`,
  { headers: { "Content-Type": "text/event-stream" } });
  if (address === `${webBase}/files/file-generated/download`) return Response.json({ download_url: "https://files.oaiusercontent.com/generated.png" });
  if (address === "https://files.oaiusercontent.com/generated.png") return new Response(Buffer.from(png, "base64"), { headers: { "Content-Type": "image/png" } });
  assert.fail(`Unexpected web request: ${address}`);
}

test("chat discovery exposes an independent Magpie-recognized Images model", async context => {
  const { hooks } = await fixture(context, [model("gpt-5.4-mini"), model("vision-text"),
    model("upstream-image", { output_modalities: ["image"] }), model("upstream-mixed", { output_modalities: ["text", "image"] })]);
  const models = await hooks.provider.models({}, { providerID, auth });
  assert.deepEqual(models["vision-text"].modalities.output, ["text"]);
  assert.deepEqual(models["upstream-image"].modalities.output, ["image"]);
  assert.deepEqual(models["upstream-mixed"].modalities.output, ["text", "image"]);
  assert.deepEqual(models["gpt-image-2"].modalities, { input: ["text", "image"], output: ["image"] });
  assert.deepEqual(models["gpt-image-2"].capabilities.output, { text: false, image: true });
  assert.equal(models["gpt-image-2"].api.npm, "@ai-sdk/openai-compatible");
  assert.match(models["gpt-image-2"].name, /Codex/);
  assert.deepEqual(models["gpt-image-2"].limit, { context: 0, output: 0 });
  assert.equal(models["gpt-image-web"], undefined);
  assert.equal(models["gpt-image-1.5"], undefined);
});

test("web-only discovery exposes its own image model but never authorizes Codex images", async context => {
  const { hooks, options, requests, root } = await fixture(context, [
    model("gpt-reserve", { visibility: "hide" }), model("gpt-6-luna", { visibility: "list" }),
    model("gpt-5.6-luna", { visibility: "list" }), model("codex-auto-review", { visibility: "hide" })], finished, webResponse);
  await webOnly(root);
  const before = await readVault(root);
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), webImageModels);
  assert.deepEqual(models["gpt-image-web"].modalities, { input: ["text", "image"], output: ["image"] });
  assert.equal(models["gpt-image-web"].attachment, true);
  assert.equal(models["gpt-image-web"].capabilities.input.image, true);
  assert.deepEqual(requests.map(item => [item.url, item.method]), [
    [`${webBase}/me`, "GET"], [`${webBase}/conversation/init`, "POST"], [`${webBase}/models`, "GET"]]);
  for (const endpoint of ["generations", "edits"]) {
    const response = await options.fetch(`${codexBase}/images/${endpoint}`, generation(endpoint === "edits" ?
      { image: `data:image/png;base64,${png}` } : {}));
    assert.equal(response.status, 403);
    const error = (await response.json()).error;
    assert.equal(error.code, "codex_authorization_required");
    assert.match(error.message, /Codex OAuth/);
    assert.equal(error.message.includes(webToken), false);
  }
  assert.equal(requests.length, 3);
  assert.ok(requests.every(item => !item.url.startsWith(codexBase)));
  assert.deepEqual(await readVault(root), before);
});

test("session-cookie-only imports can discover and draw via web without modifying stored credentials or calling Codex", async context => {
  const sessionURL = "https://chatgpt.com/api/auth/session";
  const { root, hooks, options, requests } = await fixture(context, [], finished, (url, init) => {
    if (url === sessionURL) {
      assert.equal(init.headers.has("Authorization"), false);
      assert.match(init.headers.get("Cookie"), /__Secure-next-auth.session-token=/);
      return Response.json({ user: { email: "image-test@example.org" }, accessToken: webToken,
        expires: new Date(initialTime + 60000).toISOString() });
    }
    return webResponse(url);
  });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials = { sessionToken: "web-session-cookie" };
    return { changed: 1 };
  });
  const before = await readVault(root);
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), webImageModels);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].b64_json, png);
  assert.equal(requests.filter(item => item.url === sessionURL).length, 1);
  assert.equal(requests.some(item => item.url.startsWith(codexBase)), false);
  assert.deepEqual((await readVault(root)).rows[0].credentials, before.rows[0].credentials);
});

test("drawing model discovery never selects or inherits a conversation route", () => {
  for (const items of [[], [model("gpt-5.3-codex")], [model("gpt-5.4-mini", { visibility: "hidden" })],
    [model("arbitrary-conversation-model", { base_instructions: "Never inherit this prompt" })]]) {
    const models = Object.fromEntries(items.filter(item => item.visibility !== "hidden").map(item => [item.slug, { limit: { context: 1000 } }]));
    assert.equal(imageCatalog(models, items, codexBase).get("gpt-image-2"), "gpt-image-2");
    assert.deepEqual(models["gpt-image-2"].limit, { context: 0, output: 0 });
    assert.equal(models["gpt-image-2"].instructions, undefined);
  }
});

test("image generations use dedicated Images JSON without discovering conversation models", async context => {
  const { options, requests } = await fixture(context);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ quality: "high", size: "1024x1024", n: 1 }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { created: 1234567890, data: [{ b64_json: png, revised_prompt: "A synthetic picture" }] });
  const posts = requests.filter(item => item.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(posts[0].url, `${codexBase}/images/generations`);
  const body = JSON.parse(posts[0].body);
  assert.deepEqual(body, { model: "gpt-image-2", prompt: "A synthetic picture", n: 1, quality: "high", size: "1024x1024" });
  const headers = new Headers(posts[0].headers);
  assert.equal(headers.get("authorization"), `Bearer ${codexToken}`);
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("originator"), "codex_cli_rs");
  assert.match(headers.get("user-agent"), /codex_cli_rs/);
  assert.equal(headers.has("openai-beta"), false);
  const requestId = headers.get("x-codex-imagegen-request-id");
  const turnId = headers.get("x-codex-image-turn-id");
  for (const value of [requestId, turnId]) assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(requestId, turnId);
  assert.equal(posts[0].redirect, "error");
  assert.equal(posts[0].credentials, "omit");
});

test("arbitrary, hidden or absent conversation models cannot change the Images model or prompt", async context => {
  for (const items of [[], [model("gpt-5.3-codex")], [model("gpt-5.4-mini", { visibility: "hidden" })],
    [model("different-conversation-model", { base_instructions: "Unrelated conversation instructions" })]]) {
    const { options, requests } = await fixture(context, items);
    const response = await options.fetch(`${codexBase}/images/generations`, generation());
    assert.equal(response.status, 200);
    assert.deepEqual(requests.map(item => item.url), [`${codexBase}/images/generations`]);
    assert.deepEqual(JSON.parse(requests[0].body), { model: "gpt-image-2", prompt: "A synthetic picture", n: 1 });
  }
});

test("image response_format=url returns an inline URL without uploading or downloading", async context => {
  const { options, requests } = await fixture(context);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-2", response_format: "url" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].url, `data:image/png;base64,${png}`);
  assert.equal(requests.length, 1);
});

test("multipart image edits preserve uploaded bytes in dedicated Images JSON", async context => {
  const { options, requests } = await fixture(context);
  const form = new FormData();
  form.set("model", "gpt-image-2");
  form.set("prompt", "Edit this synthetic picture");
  form.set("n", "1");
  form.set("output_format", "webp");
  form.append("image[]", new Blob([Buffer.from(png, "base64")], { type: "image/png" }), "example.png");
  const response = await options.fetch(`${codexBase}/images/edits`, { method: "POST", body: form });
  assert.equal(response.status, 200);
  const body = JSON.parse(requests.find(item => item.method === "POST").body);
  assert.deepEqual(requests.map(item => item.url), [`${codexBase}/images/edits`]);
  assert.deepEqual(body, { model: "gpt-image-2", prompt: "Edit this synthetic picture", n: 1,
    output_format: "webp", images: [{ image_url: `data:image/png;base64,${png}` }] });
});

test("JSON image edits accept inline references but never fetch external URLs", async context => {
  const { options, requests } = await fixture(context);
  const good = await options.fetch(`${codexBase}/images/edits`, generation({ image: `data:image/png;base64,${png}` }));
  assert.equal(good.status, 200);
  assert.deepEqual(requests.map(item => item.url), [`${codexBase}/images/edits`]);
  assert.deepEqual(JSON.parse(requests[0].body), { model: "gpt-image-2", prompt: "A synthetic picture", n: 1,
    images: [{ image_url: `data:image/png;base64,${png}` }] });
  const before = requests.length;
  const bad = await options.fetch(`${codexBase}/images/edits`, generation({ image: "https://example.org/private.png" }));
  assert.equal(bad.status, 400);
  assert.equal(requests.length, before);
});

test("invalid drawing options are rejected before accessing the account or upstream", async context => {
  const { options, requests } = await fixture(context);
  for (const extra of [{ n: 2 }, { stream: true }, { response_format: "invalid" }, { mask: "secret" },
    { quality: "invalid" }, { output_compression: 101 }, { size: "invalid" }, { prompt: " " }, { image: png }]) {
    const response = await options.fetch(`${codexBase}/images/generations`, generation(extra));
    assert.equal(response.status, 400);
  }
  assert.equal(requests.length, 0);
});

test("drawing endpoints and text endpoints cannot be silently substituted", async context => {
  const { options, requests } = await fixture(context);
  const wrongImage = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-5.4-mini" }));
  assert.equal(wrongImage.status, 400);
  for (const name of ["gpt-image-1.5", "unknown-image-model"]) {
    assert.equal((await options.fetch(`${codexBase}/images/generations`, generation({ model: name }))).status, 400);
  }
  for (const name of ["gpt-image-2", ...webImageModels]) {
    const wrongText = await options.fetch(`${codexBase}/responses`, { method: "POST", body: JSON.stringify({ model: name, input: "test" }) });
    assert.equal(wrongText.status, 400);
  }
  for (const url of [`${codexBase}-other/images/generations`, `${codexBase}/images/generations?debug=1`,
    "https://example.org/backend-api/codex/images/generations"]) {
    assert.equal((await options.fetch(url, generation())).status, 400);
  }
  assert.equal(requests.length, 0);
});

test("missing, incomplete and invalid images fail once rather than silently succeeding", async context => {
  for (const extra of [{ data: [] }, { data: undefined }, { data: [{}] },
    { data: [{ b64_json: "not-a-base64-image" }] }, { data: [{ b64_json: Buffer.from("not an image").toString("base64") }] },
    { data: undefined, status: "completed", output: [{ type: "image_generation_call", status: "completed", result: png }] }]) {
    const { options, requests } = await fixture(context, undefined, () => finished(extra));
    const response = await options.fetch(`${codexBase}/images/generations`, generation());
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, "image_generation_failed");
    assert.equal(requests.filter(item => item.method === "POST").length, 1);
    assert.deepEqual(requests.map(item => item.url), [`${codexBase}/images/generations`]);
  }
});

test("upstream image permission failures are sanitized, cooled and not retried", async context => {
  const { options, requests } = await fixture(context, undefined, () => new Response("fixture-private-image-access detail", { status: 403 }));
  const first = await options.fetch(`${codexBase}/images/generations`, generation());
  assert.equal(first.status, 403);
  assert.doesNotMatch(await first.text(), /fixture-private-image-access|private detail/);
  const second = await options.fetch(`${codexBase}/images/generations`, generation());
  assert.equal(second.status, 429);
  assert.equal(requests.filter(item => item.method === "POST").length, 1);
  assert.deepEqual(requests.map(item => item.url), [`${codexBase}/images/generations`]);
});

test("web-only generation uses web discovery, conversation and file retrieval without entering Codex", async context => {
  const { hooks, options, requests, root } = await fixture(context, [], finished, webResponse);
  await webOnly(root);
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), webImageModels);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web", response_format: "url" }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).data[0].url, `data:image/png;base64,${png}`);
  assert.deepEqual(requests.map(item => item.url), [`${webBase}/me`, `${webBase}/conversation/init`, `${webBase}/models`,
    `${webBase}/sentinel/chat-requirements`, `${webBase}/f/conversation/prepare`, `${webBase}/f/conversation`,
    `${webBase}/files/file-generated/download`, "https://files.oaiusercontent.com/generated.png"]);
  for (const request of requests.filter(item => item.url.startsWith(webBase))) {
    const headers = new Headers(request.headers);
    assert.equal(headers.get("authorization"), `Bearer ${webToken}`);
    assert.equal(headers.has("x-codex-imagegen-request-id"), false);
    assert.equal(headers.has("x-codex-image-turn-id"), false);
  }
  const conversation = JSON.parse(requests.find(item => item.url === `${webBase}/f/conversation`).body);
  assert.equal(conversation.model, "auto");
  assert.deepEqual(conversation.messages[0].content.parts, ["A synthetic picture"]);
  assert.equal(new Headers(requests.at(-1).headers).has("authorization"), false);
  assert.ok(requests.every(item => !item.url.startsWith(codexBase)));
});

test("plain conversation discovery never becomes implicit web image capability", async context => {
  const { hooks, options, requests, root } = await fixture(context);
  await webOnly(root);
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "web_image_capability_unavailable");
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, "accounts_cooling");
  assert.ok(Number(response.headers.get("Retry-After")) > 0);
  assert.equal(requests.filter(item => item.url === `${webBase}/conversation/init`).length, 1);
  assert.ok(requests.length >= 3);
  assert.ok(requests.every(item => [`${webBase}/me`, `${webBase}/conversation/init`, `${webBase}/models`].includes(item.url)));
});

test("web model capabilities can explicitly enable independent drawing discovery", async context => {
  const { hooks, requests, root } = await fixture(context, [], finished, address => {
    if (address === `${webBase}/me`) return Response.json({ email: "image-test@example.org" });
    if (address === `${webBase}/conversation/init`) return Response.json({});
    if (address === `${webBase}/models`) return Response.json({ models: [{ slug: "web-image-capable", capabilities: { image_gen: true } }] });
    assert.fail(`Unexpected upstream request: ${address}`);
  });
  await webOnly(root);
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), webImageModels);
  assert.deepEqual(requests.map(item => item.url), [`${webBase}/me`, `${webBase}/conversation/init`, `${webBase}/models`]);
});

test("web verification pauses discovery and generation with the specific web error and no Codex fallback", async context => {
  const { hooks, options, requests, root } = await fixture(context, [], finished, () =>
    new Response("<html>Complete verification</html>", { status: 403, headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" } }));
  await webOnly(root);
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "web_verification_required");
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(response.status, 403);
    const error = (await response.json()).error;
    assert.equal(error.code, "web_verification_required");
    assert.doesNotMatch(error.message, /Codex OAuth|codex_authorization_required/);
  }
  assert.deepEqual(requests.map(item => item.url), [`${webBase}/me`]);
});

test("known web verification state blocks requests before contacting either upstream", async context => {
  const { options, requests, root } = await fixture(context);
  await webOnly(root, { status: "blocked", credentialSource: "web", quotaIssue: "verification-required" });
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "web_verification_required");
  assert.equal(requests.length, 0);
});

for (const semantic of [false, true]) test(`explicit model refresh clears a ${semantic ? "JSON" : "Cloudflare"} web verification pause and checks the same session again`, async context => {
  let challenge = true;
  const { hooks, requests, root } = await fixture(context, [], finished, address => {
    if (challenge) return semantic ? Response.json({ error: "verification_required" }, { status: 403 }) :
      new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } });
    if (address === `${webBase}/me`) return Response.json({ email: "image-test@example.org" });
    if (address === `${webBase}/conversation/init`) return Response.json({});
    if (address === `${webBase}/models`) return Response.json({ models: [{ slug: "web-capable", capabilities: { image_gen: true } }] });
    assert.fail(`Unexpected upstream request: ${address}`);
  });
  await webOnly(root);
  await assert.rejects(hooks.provider.models({}, { auth }), { code: "web_verification_required" });
  challenge = false;
  await assert.rejects(hooks.provider.models({}, { auth }), { code: "web_verification_required" });
  assert.equal(requests.length, 1);
  const models = await hooks.provider.models({}, { auth, refresh: true });
  assert.deepEqual(Object.keys(models), webImageModels);
  assert.equal(requests.filter(item => item.url === `${webBase}/me`).length, 2);
});

test("expanded image payloads and aborted conversions remain bounded", async () => {
  const request = new Request(`${codexBase}/images/generations`, generation());
  const bytes = Buffer.from(await request.text());
  await assert.rejects(imageRequest(request, bytes, false, 10), error => error.code === "body_too_large");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(imageRequest(request, bytes, false, 4096, controller.signal));
  await assert.rejects(imageResponse(Response.json({ status: "completed", output: "invalid" }), { format: "b64_json", outputFormat: "png" }),
    error => error.code === "image_generation_failed");
});

function browserPoolFixture(state) {
  return async ({ session }) => {
    const email = JSON.parse(session).cookies[0].value;
    state.launches.push(email);
    let submitted = false;
    function locator(selector, parent = "") {
      const scope = parent + selector;
      const value = { first: () => value, last: () => value, locator: child => locator(child, scope),
        count: async () => scope.includes("message-author") ? Number(submitted) : 1,
        isVisible: async () => true, isEnabled: async () => true, waitFor: async () => {}, fill: async () => {}, hover: async () => {},
        click: async () => {
          if (scope.includes("send-button")) {
            submitted = true;
            state.sends.push(email);
            if (state.uncertain) throw new Error("private browser diagnostic");
          }
        },
      };
      return value;
    }
    const downloadDirectory = await mkdtemp(join(tmpdir(), "magpie-pool-download-test-"));
    const downloadPath = join(downloadDirectory, "generated.png");
    return { close: async () => { await rm(downloadDirectory, { recursive: true, force: true }); }, capture: async () => ({ session: { user: { email } } }), page: {
      url: () => "https://chatgpt.com/", setDefaultTimeout() {}, locator,
      evaluate: async () => ({ challenge: email === state.challenge, limited: false }),
      waitForEvent: async () => ({ path: async () => { await writeFile(downloadPath, Buffer.from(png, "base64")); return downloadPath; } }),
    } };
  };
}

async function browserPoolAccounts(root, multiple = false) {
  await webOnly(root);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.webSession = JSON.stringify({ userAgent: "Test browser/1.0", cookies: [
      { name: "oai-did", value: rows[0].email, domain: "chatgpt.com", path: "/", expires: -1, secure: true },
    ] });
    if (multiple) {
      const second = structuredClone(rows[0]);
      second.email = "healthy-browser@example.org";
      second.credentials.webAccessToken = "other-web-token";
      second.credentials.webSession = second.credentials.webSession.replace(rows[0].email, second.email);
      rows.push(second);
    }
    return { changed: rows.length };
  });
}

test("explicit browser mode routes web drawing through the page without private HTTP calls", async context => {
  const state = { launches: [], sends: [] };
  const { root, options, requests } = await fixture(context, [], finished,
    () => assert.fail("Browser mode must not invoke the private web interface"),
    { webImageMode: "browser", webBrowserLaunch: browserPoolFixture(state) });
  await browserPoolAccounts(root);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).data[0].b64_json, png);
  assert.deepEqual(state.sends, ["image-test@example.org"]);
  assert.ok(requests.every(item => !item.url.startsWith("https://chatgpt.com")));
});

test("browser setup failures retain actionable discovery errors", async context => {
  const { root, hooks } = await fixture(context, [], finished, undefined,
    { webImageMode: "browser", webBrowserLaunch: async () => { throw new WebLoginError("private browser launch detail"); } });
  await browserPoolAccounts(root);
  await assert.rejects(hooks.provider.models({}, { auth }), error =>
    error.code === "web_image_browser_unavailable" && !String(error).includes("private browser"));
});

test("browser verification is isolated and selects a healthy account without hammering", async context => {
  const state = { launches: [], sends: [], challenge: "image-test@example.org" };
  const { root, options } = await fixture(context, [], finished, undefined,
    { webImageMode: "browser", webBrowserLaunch: browserPoolFixture(state) });
  await browserPoolAccounts(root, true);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
    assert.equal(response.status, 200, await response.clone().text());
  }
  assert.equal(state.launches.filter(email => email === state.challenge).length, 1);
  assert.deepEqual(state.sends, ["healthy-browser@example.org", "healthy-browser@example.org"]);
});

test("browser uncertain submission never fails over to another healthy account", async context => {
  const state = { launches: [], sends: [], uncertain: true };
  const { root, options } = await fixture(context, [], finished, undefined,
    { webImageMode: "browser", webBrowserLaunch: browserPoolFixture(state) });
  await browserPoolAccounts(root, true);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-web" }));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "web_image_result_uncertain");
  assert.deepEqual(state.sends, ["image-test@example.org"]);
  assert.ok(!state.launches.includes("healthy-browser@example.org"));
});
