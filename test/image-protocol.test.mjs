import assert from "node:assert/strict";
import { test } from "node:test";
import { imageCatalog, imageModel, imageModelInfo, imageRequest, imageResponse } from "../lib/image-protocol.mjs";
import { providerLimits } from "../lib/provider-config.mjs";

const baseURL = "https://chatgpt.com/backend-api/codex";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const jpeg = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]).toString("base64");
const webp = Buffer.from([82, 73, 70, 70, 4, 0, 0, 0, 87, 69, 66, 80]).toString("base64");
const dataURL = `data:image/png;base64,${png}`;
const defaults = { model: imageModel, prompt: "A blue circle on white" };
const responseRequest = { format: "b64_json", outputFormat: "png" };
const invalidRequest = error => error.status === 400 && error.code === "invalid_image_request";
const failedImage = error => error.code === "image_generation_failed";

async function convert(value, editing = false, limit = providerLimits.requestBytes, signal) {
  const bytes = Buffer.from(JSON.stringify(value));
  const request = new Request(`${baseURL}/images/${editing ? "edits" : "generations"}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: bytes,
  });
  return imageRequest(request, bytes, editing, limit, signal);
}

async function convertForm(fields, limit = providerLimits.requestBytes, signal) {
  const form = new FormData();
  for (const [key, value] of fields) form.append(key, value);
  const request = new Request(`${baseURL}/images/edits`, { method: "POST", body: form });
  const bytes = Buffer.from(await request.clone().arrayBuffer());
  return imageRequest(request, bytes, true, limit, signal);
}

const picture = () => new Blob([Buffer.from(png, "base64")], { type: "image/png" });
const formDefaults = () => [["model", imageModel], ["prompt", defaults.prompt]];

test("image model is independent of any conversation catalog or instructions", () => {
  assert.equal(imageModel, "gpt-image-2");
  const info = imageModelInfo(baseURL);
  assert.equal(info.id, imageModel);
  assert.deepEqual(info.api, { id: imageModel, url: baseURL, npm: "@ai-sdk/openai-compatible" });
  assert.deepEqual(info.limit, { context: 0, output: 0 });
  assert.deepEqual(info.modalities, { input: ["text", "image"], output: ["image"] });
  assert.equal(info.instructions, undefined);
  const custom = imageModelInfo(baseURL, "web-image", "Web drawing");
  assert.equal(custom.id, "web-image");
  assert.equal(custom.api.id, "web-image");
  assert.equal(custom.name, "Web drawing");
  for (const items of [[], [{ slug: "codex-only", visibility: "hidden" }], [{ slug: "conversation" }]]) {
    const models = {};
    assert.deepEqual([...imageCatalog(models, items, baseURL)], [[imageModel, imageModel]]);
    assert.deepEqual(models[imageModel], info);
  }
});

test("generation produces Images JSON and filters local response controls", async () => {
  const result = await convert({ ...defaults, n: 1, stream: false, response_format: "url", size: "1024x1024",
    quality: "high", background: "transparent", output_format: "webp", output_compression: 80, moderation: "low" });
  assert.deepEqual(result, { body: { ...defaults, n: 1, size: "1024x1024", quality: "high", background: "transparent",
    output_format: "webp", output_compression: 80, moderation: "low" }, format: "url", outputFormat: "webp" });
  for (const key of ["input", "tools", "tool_choice", "instructions", "stream", "response_format"]) {
    assert.equal(Object.hasOwn(result.body, key), false);
  }
  assert.deepEqual(await convert(defaults), { body: { ...defaults, n: 1 }, format: "b64_json", outputFormat: "png" });
});

test("the web alias is preserved for the independent provider to route or replace", async () => {
  const generation = await convert({ ...defaults, model: "gpt-image-web" });
  assert.equal(generation.body.model, "gpt-image-web");
  const editing = await convert({ ...defaults, model: "gpt-image-web", images: [{ image_url: dataURL }] }, true);
  assert.equal(editing.body.model, "gpt-image-web");
  assert.deepEqual(editing.body.images, [{ image_url: dataURL }]);
});

test("JSON edits normalize image and images into image_url objects with optional mask or markup", async () => {
  for (const [field, images] of [["image", dataURL], ["image", [dataURL]], ["images", [{ image_url: dataURL }]],
    ["images", [dataURL, { image_url: dataURL }]]]) {
    const result = await convert({ ...defaults, [field]: images, mask: { image_url: dataURL }, input_fidelity: "high" }, true);
    assert.deepEqual(result.body.images, (Array.isArray(images) ? images : [images]).map(() => ({ image_url: dataURL })));
    assert.deepEqual(result.body.mask, { image_url: dataURL });
    assert.equal(result.body.image, undefined);
    assert.equal(result.body.input_fidelity, "high");
  }
  const result = await convert({ ...defaults, images: [{ image_url: dataURL }], markup: { image_url: dataURL } }, true);
  assert.deepEqual(result.body.markup, { image_url: dataURL });
  assert.equal(result.body.mask, undefined);
});

test("multipart edits normalize file arrays, numeric controls, mask and markup into JSON", async () => {
  for (const field of ["image", "image[]", "images", "images[]"]) {
    for (const layer of ["mask", "markup"]) {
      const result = await convertForm([...formDefaults(), [field, picture()], [field, picture()], [layer, picture()],
        ["n", "1"], ["stream", "false"], ["output_compression", "0"], ["response_format", "url"]]);
      assert.deepEqual(result.body, { ...defaults, n: 1, images: [{ image_url: dataURL }, { image_url: dataURL }],
        [layer]: { image_url: dataURL }, output_compression: 0 });
      assert.equal(result.format, "url");
    }
  }
});

test("request parameter and editing validation rejects unsupported inputs", async () => {
  const invalidValues = [null, [], "not an object", { ...defaults, model: " " }, { ...defaults, prompt: " " },
    { ...defaults, prompt: "a".repeat(32001) }, { ...defaults, n: 2 }, { ...defaults, n: "1" },
    { ...defaults, n: 0 }, { ...defaults, stream: true }, { ...defaults, stream: "false" },
    { ...defaults, response_format: "remote_url" }, { ...defaults, size: "0x1024" }, { ...defaults, size: 1024 },
    { ...defaults, quality: "ultra" }, { ...defaults, background: "blue" }, { ...defaults, output_format: "gif" },
    { ...defaults, output_compression: -1 }, { ...defaults, output_compression: 101 },
    { ...defaults, output_compression: 1.5 }, { ...defaults, moderation: "off" }, { ...defaults, input: [] },
    { ...defaults, tools: [] }, { ...defaults, image: dataURL }, { ...defaults, input_fidelity: "high" }];
  for (const value of invalidValues) await assert.rejects(convert(value), invalidRequest);
  for (const fields of [{}, { images: [] }, { images: Array(17).fill(dataURL) }, { image: dataURL, images: [dataURL] },
    { images: [dataURL], mask: dataURL, markup: dataURL }, { images: [dataURL], input_fidelity: "auto" },
    { images: [null] }, { images: [dataURL], mask: {} }]) {
    await assert.rejects(convert({ ...defaults, ...fields }, true), invalidRequest);
  }
});

test("references cannot cause external fetches and must contain matching image magic bytes", async () => {
  const sources = ["https://example.org/image.png", "http://127.0.0.1/private", "file:///image.png",
    "data:image/png;base64,aGVsbG8=", `data:image/jpeg;base64,${png}`, "data:image/png;base64,!!!!",
    "data:image/svg+xml;base64,PHN2Zy8+", { image_url: "https://example.org/image.png" }];
  for (const source of sources) {
    await assert.rejects(convert({ ...defaults, images: [source] }, true), invalidRequest);
    await assert.rejects(convert({ ...defaults, image: dataURL, mask: source }, true), invalidRequest);
    await assert.rejects(convert({ ...defaults, image: dataURL, markup: source }, true), invalidRequest);
  }
});

test("multipart rejects duplicate controls, invalid images and conflicting image arrays", async () => {
  const cases = [
    [["image", picture()], ["n", "1"], ["n", "1"]],
    [["image", picture()], ["images", picture()]],
    [["image", picture()], ["mask", picture()], ["mask", picture()]],
    [["image", new Blob(["not a PNG"], { type: "image/png" })]],
    [["image", new Blob([], { type: "image/png" })]],
    [["image", new Blob([Buffer.from(png, "base64")], { type: "text/plain" })]],
    [["image", "https://example.org/image.png"]],
    [["image", picture()], ["output_compression", ""]],
    [["image", picture()], ["n", ""]],
    [["image", picture()], ["stream", "true"]],
  ];
  for (const fields of cases) await assert.rejects(convertForm([...formDefaults(), ...fields]), invalidRequest);
});

test("malformed JSON and multipart are rejected without network work", async () => {
  const request = new Request(`${baseURL}/images/edits`, { method: "POST", headers: { "Content-Type": "application/json" } });
  await assert.rejects(imageRequest(request, Buffer.from("{"), true, 1024), invalidRequest);
  const multipart = new Request(request.url, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=missing" } });
  await assert.rejects(imageRequest(multipart, Buffer.from("not multipart"), true, 1024), invalidRequest);
  await assert.rejects(imageRequest(multipart, Buffer.from("not multipart"), false, 1024), invalidRequest);
});

test("request size is bounded before parsing and after Images JSON expansion", async () => {
  await assert.rejects(convert(defaults, false, 1), error => error.status === 413 && error.code === "body_too_large");
  const value = { ...defaults, image: dataURL };
  await assert.rejects(convert(value, true, Buffer.byteLength(JSON.stringify(value))),
    error => error.status === 413 && error.code === "body_too_large");
});

test("Images JSON response returns base64, created and revised_prompt without upstream headers", async () => {
  const response = await imageResponse(Response.json({ created: 1234567890, data: [{ b64_json: png, revised_prompt: "A blue circle" }] },
    { headers: { "Set-Cookie": "not-forwarded", "X-Upstream": "private" } }), responseRequest);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-upstream"), null);
  assert.deepEqual(await response.json(), { created: 1234567890, data: [{ b64_json: png, revised_prompt: "A blue circle" }] });
});

test("url output is a local data URL using actual PNG, JPEG or WebP magic rather than format hints", async () => {
  for (const [b64_json, mediaType] of [[png, "image/png"], [jpeg, "image/jpeg"], [webp, "image/webp"]]) {
    const response = await imageResponse(Response.json({ created: 7, output_format: "wrong", data: [{ b64_json, media_type: "text/plain" }] }),
      { format: "url", outputFormat: "jpeg" });
    assert.deepEqual(await response.json(), { created: 7, data: [{ url: `data:${mediaType};base64,${b64_json}` }] });
  }
});

test("response timestamp falls back only for missing or invalid created values", async () => {
  for (const created of [undefined, "7", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const before = Math.floor(Date.now() / 1000);
    const response = await imageResponse(Response.json({ created, data: [{ b64_json: png }] }), responseRequest);
    const value = await response.json();
    assert.ok(value.created >= before && value.created <= Math.floor(Date.now() / 1000));
  }
});

test("invalid or unsuccessful upstream JSON never becomes a successful image result", async () => {
  const values = [null, [], {}, { data: [] }, { data: [null] }, { data: [{}] }, { data: [{ url: "https://example.org/image.png" }] },
    { data: [{ b64_json: "aGVsbG8=" }] }, { data: [{ b64_json: "!!!!" }] }, { data: [{ b64_json: "AAAA=" }] },
    { data: [{ b64_json: png }, { b64_json: "ZmFrZQ==" }] }, { data: [{ b64_json: "aGVsbG9=" }] },
    { error: { message: "sensitive upstream details" }, data: [{ b64_json: png }] },
    { status: "completed", output: [{ type: "image_generation_call", status: "completed", result: png }] }];
  for (const value of values) await assert.rejects(imageResponse(Response.json(value), responseRequest), failedImage);
  await assert.rejects(imageResponse(new Response("data: event\n\n"), responseRequest), failedImage);
  await assert.rejects(imageResponse(new Response("<html>verification</html>"), responseRequest), failedImage);
  for (const status of [400, 401, 403, 429, 500]) {
    await assert.rejects(imageResponse(Response.json({ error: { message: "private upstream text" } }, { status }), responseRequest),
      error => failedImage(error) && error.status === status && !error.message.includes("private upstream text"));
    await assert.rejects(imageResponse(Response.json({ data: [{ b64_json: png }] }, { status }), responseRequest), failedImage);
  }
});

test("response reading stops and cancels beyond the 32 MiB JSON limit", async () => {
  assert.equal(providerLimits.responseBytes, 32 * 1024 * 1024);
  let cancelled = false;
  let reads = 0;
  const stream = new ReadableStream({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(imageResponse(new Response(stream), responseRequest), error => error.status === 413 && error.code === "body_too_large");
  assert.equal(cancelled, true);
  assert.ok(reads <= 34);
});

test("pre-aborted request and response processing preserves the abort reason", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled by test");
  controller.abort(reason);
  await assert.rejects(convert(defaults, false, 4096, controller.signal), error => error === reason);
  await assert.rejects(imageResponse(Response.json({ data: [{ b64_json: png }] }), responseRequest, controller.signal), error => error === reason);
});

test("abort while waiting for upstream JSON cancels the reader without retrying", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel while waiting");
  let cancelled = false;
  const stream = new ReadableStream({
    start(target) { target.enqueue(new TextEncoder().encode('{"data":[')); },
    cancel() { cancelled = true; },
  });
  const pending = imageResponse(new Response(stream), responseRequest, controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(cancelled, true);
});
