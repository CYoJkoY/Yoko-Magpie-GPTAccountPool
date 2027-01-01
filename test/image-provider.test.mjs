import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { flushProviderStats } from "../lib/provider-stats.mjs";
import { codexBase, poolMarker, providerID } from "../lib/provider-config.mjs";
import { imageCatalog, imageRequest, imageResponse } from "../lib/image-protocol.mjs";

const initialTime = Date.parse("2026-12-01T12:00:00Z");
const auth = { type: "api", key: poolMarker };
const model = (slug, extra = {}) => ({ slug, context_window: 128000, max_output_tokens: 16000,
  input_modalities: ["text", "image"], base_instructions: `Instructions for ${slug}`, ...extra });
const png = "iVBORw0KGgo=";
const finished = (extra = {}) => new Response(`data: ${JSON.stringify({ type: "response.completed", response: {
    id: "resp_image", created_at: 1234567890, status: "completed", output: [{ type: "image_generation_call",
    status: "completed", result: png, output_format: "png", revised_prompt: "A synthetic picture" }], ...extra } })}\n\n`,
{ headers: { "Content-Type": "text/event-stream", "Set-Cookie": "must-not-forward" } });
const generation = (extra = {}) => ({ method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-image-2", prompt: "A synthetic picture", ...extra }) });

async function fixture(context, items = [model("gpt-5.4-mini")], respond = finished) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-images-"));
  context.after(async () => {
    await flushProviderStats(root);
    assert.ok(resolve(root).startsWith(`${resolve(tmpdir())}${sep}gptfree-images-`));
    await rm(root, { recursive: true, force: true });
  });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ email: "image-test@example.org", group: "normal", meta: { disabled: false, tags: [], note: "" },
      addedAt: new Date(initialTime).toISOString(), credentials: { accessToken: "synthetic-image-access" } });
    return { changed: 1 };
  });
  const requests = [];
  const hooks = createPoolProvider(root, { now: () => initialTime, fetcher: async (url, init) => {
    requests.push({ url: String(url), ...init });
    if (String(url).includes("/models?")) return Response.json({ models: items });
    return respond();
  } });
  const options = await hooks.auth.loader(async () => auth);
  return { hooks, options, requests, root };
}

test("chat discovery exposes one Magpie-recognized hosted drawing model", async context => {
  const { hooks } = await fixture(context, [model("gpt-5.4-mini"), model("vision-text"),
    model("upstream-image", { output_modalities: ["image"] }), model("upstream-mixed", { output_modalities: ["text", "image"] })]);
  const models = await hooks.provider.models({}, { providerID, auth });
  assert.deepEqual(models["vision-text"].modalities.output, ["text"]);
  assert.deepEqual(models["upstream-image"].modalities.output, ["image"]);
  assert.deepEqual(models["upstream-mixed"].modalities.output, ["text", "image"]);
  assert.deepEqual(models["gpt-image-2"].modalities, { input: ["text", "image"], output: ["image"] });
  assert.deepEqual(models["gpt-image-2"].capabilities.output, { text: false, image: true });
  assert.equal(models["gpt-image-2"].api.npm, "@ai-sdk/openai-compatible");
  assert.match(models["gpt-image-2"].name, /托管绘图/);
  assert.equal(models["gpt-image-1.5"], undefined);
});

test("valid web sessions never become Codex drawing credentials, even with a successful catalog", async context => {
  const { hooks, options, requests, root } = await fixture(context, [
    model("gpt-reserve", { visibility: "hide" }), model("gpt-6-luna", { visibility: "list" }),
    model("gpt-5.6-luna", { visibility: "list" }), model("codex-auto-review", { visibility: "hide" })]);
  const credentials = { webAccessToken: "synthetic-valid-web-session", webAccountId: "synthetic-account",
    webExpiresAt: new Date(initialTime + 60000).toISOString() };
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials = credentials;
    rows[0].maintenance = { status: "healthy", imageQuota: 5 };
    return { changed: 1 };
  });
  const before = await readVault(root);
  await assert.rejects(hooks.provider.models({}, { auth }), error => error.code === "codex_authorization_required");
  for (const endpoint of ["generations", "edits"]) {
    const response = await options.fetch(`${codexBase}/images/${endpoint}`, generation(endpoint === "edits" ?
      { image: `data:image/png;base64,${png}` } : {}));
    assert.equal(response.status, 403);
    const error = (await response.json()).error;
    assert.equal(error.code, "codex_authorization_required");
    assert.match(error.message, /Codex OAuth/);
    assert.equal(error.message.includes(credentials.webAccessToken), false);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await readVault(root), before);
});

test("drawing discovery requires a visible non-Codex conversation route", () => {
  for (const items of [[model("gpt-5.3-codex")], [model("gpt-5.4-mini", { visibility: "hidden" })]]) {
    const models = Object.fromEntries(items.filter(item => item.visibility !== "hidden").map(item => [item.slug, { limit: { context: 1000 } }]));
    assert.equal(imageCatalog(models, items, codexBase).size, 0);
    assert.equal(models["gpt-image-2"], undefined);
  }
  const items = [model("gpt-5.2", { supported_tools: [] }), model("gpt-5.4-mini")];
  const models = Object.fromEntries(items.map(item => [item.slug, { limit: { context: 1000 } }]));
  assert.equal(imageCatalog(models, items, codexBase).get("gpt-image-2"), "gpt-5.2");
});

test("image generations route once through the selected account's Responses image tool", async context => {
  const { options, requests } = await fixture(context);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ quality: "high", size: "1024x1024", n: 1 }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { created: 1234567890, data: [{ b64_json: png, revised_prompt: "A synthetic picture" }] });
  const posts = requests.filter(item => item.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${codexBase}/responses`);
  const body = JSON.parse(posts[0].body);
  assert.equal(body.model, "gpt-5.4-mini");
  assert.equal(body.instructions, "Instructions for gpt-5.4-mini");
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.deepEqual(body.tool_choice, { type: "image_generation" });
  assert.deepEqual(body.tools, [{ type: "image_generation", action: "generate", model: "gpt-image-2", quality: "high", size: "1024x1024" }]);
});

test("image response_format=url returns an inline URL without uploading or downloading", async context => {
  const { options, requests } = await fixture(context);
  const response = await options.fetch(`${codexBase}/images/generations`, generation({ model: "gpt-image-2", response_format: "url" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].url, `data:image/png;base64,${png}`);
  assert.equal(requests.length, 2);
});

test("multipart image edits preserve uploaded bytes and use the edit action", async context => {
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
  assert.equal(body.tools[0].action, "edit");
  assert.equal(body.tools[0].output_format, "webp");
  assert.deepEqual(body.input[0].content[1], { type: "input_image", image_url: `data:image/png;base64,${png}` });
});

test("JSON image edits accept inline references but never fetch external URLs", async context => {
  const { options, requests } = await fixture(context);
  const good = await options.fetch(`${codexBase}/images/edits`, generation({ image: `data:image/png;base64,${png}` }));
  assert.equal(good.status, 200);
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
  assert.equal(wrongImage.status, 403);
  const wrongText = await options.fetch(`${codexBase}/responses`, { method: "POST", body: JSON.stringify({ model: "gpt-image-2", input: "test" }) });
  assert.equal(wrongText.status, 400);
  for (const url of [`${codexBase}-other/images/generations`, `${codexBase}/images/generations?debug=1`,
    "https://example.org/backend-api/codex/images/generations"]) {
    assert.equal((await options.fetch(url, generation())).status, 400);
  }
  assert.equal(requests.filter(item => item.method === "POST").length, 0);
});

test("missing, incomplete and invalid images fail once rather than silently succeeding", async context => {
  for (const extra of [{ output: [] }, { status: "incomplete" },
    { output: [{ type: "image_generation_call", status: "failed", result: png }] },
    { output: [{ type: "image_generation_call", status: "completed", result: "not-a-base64-image" }] }]) {
    const { options, requests } = await fixture(context, undefined, () => finished(extra));
    const response = await options.fetch(`${codexBase}/images/generations`, generation());
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, "image_generation_failed");
    assert.equal(requests.filter(item => item.method === "POST").length, 1);
  }
});

test("upstream image permission failures are sanitized, cooled and not retried", async context => {
  const { options, requests } = await fixture(context, undefined, () => new Response("synthetic-image-access private detail", { status: 403 }));
  const first = await options.fetch(`${codexBase}/images/generations`, generation());
  assert.equal(first.status, 403);
  assert.doesNotMatch(await first.text(), /synthetic-image-access|private detail/);
  const second = await options.fetch(`${codexBase}/images/generations`, generation());
  assert.equal(second.status, 429);
  assert.equal(requests.filter(item => item.method === "POST").length, 1);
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
