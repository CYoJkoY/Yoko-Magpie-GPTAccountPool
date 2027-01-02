import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createWebImageClient, parseWebImageEvents } from "../lib/web-image-client.mjs";
import { createWebImageTransportFactory } from "../lib/web-image-transport.mjs";
import { webImageReference } from "../lib/web-image-reference.mjs";
import { webImageModels, webImageCatalog, webImagePrompt } from "../lib/web-image-models.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNuoAAAAASUVORK5CYII=";
const row = { email: "test@example.org", credentials: { webAccessToken: "private-web-access-token" } };
const generated = { conversation_id: "conversation-new", message: { author: { role: "tool", name: "image_gen" },
  content: { parts: [{ content_type: "image_asset_pointer", asset_pointer: "file-service://file-output" }] } } };
const event = value => `data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`;

function webFixture(overrides = {}, withTransport = false) {
  const calls = [], closed = [];
  const fetcher = async (address, options = {}) => {
    const url = new URL(address);
    calls.push({ url, ...options });
    if (overrides[url.pathname]) return overrides[url.pathname](options);
    if (url.pathname === "/") return new Response("<html>official page</html>", { headers: { "content-type": "text/html" } });
    if (url.pathname === "/backend-api/me") return Response.json({ email: row.email });
    if (url.pathname === "/backend-api/conversation/init") return Response.json({ limits_progress: [{ feature_name: "image_gen", remaining: 2 }] });
    if (url.pathname === "/backend-api/models") return Response.json({ default_model_slug: "actual-image-model", models: [{ slug: "actual-image-model" }] });
    if (url.pathname.endsWith("chat-requirements")) return Response.json({ token: "private-sentinel-token" });
    if (url.pathname.endsWith("conversation/prepare")) return Response.json({ conduit_token: "private-conduit-token" });
    if (url.pathname === "/backend-api/files") return Response.json({ file_id: "file-input", upload_url: "https://account.blob.core.windows.net/uploads/reference" });
    if (url.pathname.endsWith("/uploaded")) return Response.json({});
    if (url.hostname.endsWith(".blob.core.windows.net")) return new Response(null, { status: 201 });
    if (url.pathname.endsWith("/f/conversation")) return new Response(event(generated), { headers: { "content-type": "text/event-stream" } });
    if (url.pathname.endsWith("/download") || url.pathname.endsWith("download/file-output")) return Response.json({ download_url: "https://files.oaiusercontent.com/result" });
    if (url.hostname === "files.oaiusercontent.com") return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
    assert.fail(`Unexpected path: ${url.pathname}`);
  };
  const client = createWebImageClient({ fetcher: withTransport ? () => assert.fail("Native fetch used") : fetcher,
    transportFactory: withTransport ? async () => ({ fetch: fetcher, close: () => closed.push(true) }) : undefined });
  return { client, calls, closed };
}

test("migrated web profiles are explicit image/edit routes and preserve the legacy model", () => {
  assert.deepEqual(webImageModels, ["gpt-image-web", "web-gpt-image-2", "web-gpt-image-2.6", "web-gpt-image-2.6-flare", "web-gpt-image-2.6-sunburst"]);
  const catalog = webImageCatalog("https://chatgpt.com/backend-api/codex");
  for (const item of Object.values(catalog)) {
    assert.equal(item.attachment, true);
    assert.equal(item.capabilities.input.image, true);
    assert.deepEqual(item.modalities.output, ["image"]);
  }
  assert.match(webImagePrompt({ prompt: "A cup", size: "1024x1024", quality: "high", background: "transparent", output_format: "png" }), /1024x1024[\s\S]*high[\s\S]*png[\s\S]*transparent/);
  for (const option of [{ mask: {} }, { input_fidelity: "high" }, { output_compression: 50 }, { moderation: "low" }]) {
    assert.throws(() => webImagePrompt({ prompt: "A cup", ...option }), { code: "unsupported_web_image_option" });
  }
});

test("each discovery and generation bootstraps its own Python session and always disposes it", async () => {
  const { client, calls, closed } = webFixture({}, true);
  const capability = await client.discover(row);
  const result = await client.generate(row, capability, { model: "web-gpt-image-2.6", prompt: "A cup" });
  assert.equal((await result.json()).data[0].b64_json, png);
  assert.equal(closed.length, 2);
  const boots = calls.filter(item => item.url.pathname === "/");
  assert.equal(boots.length, 2);
  assert.ok(boots.every(item => !new Headers(item.headers).has("authorization")));
  const submission = calls.find(item => item.url.pathname === "/backend-api/f/conversation");
  assert.equal(JSON.parse(submission.body).model, "auto");
  assert.equal(new Headers(submission.headers).get("OpenAI-Sentinel-Chat-Requirements-Token"), "private-sentinel-token");
  assert.ok(calls.every(item => !item.url.pathname.startsWith("/backend-api/codex")));
});

test("reference edits migrate file allocation, signed upload, confirmation and multimodal messages", async () => {
  const { client, calls } = webFixture();
  const result = await client.generate(row, { model: "actual-image-model" }, {
    model: "web-gpt-image-2", prompt: "Make it blue", images: [{ image_url: `data:image/png;base64,${png}` }], quality: "high" });
  assert.equal((await result.json()).data[0].b64_json, png);
  const allocation = calls.find(item => item.url.pathname === "/backend-api/files");
  assert.deepEqual(JSON.parse(allocation.body), { file_name: "reference-1.png", file_size: Buffer.from(png, "base64").length,
    use_case: "multimodal", width: 1, height: 1 });
  const upload = calls.find(item => item.method === "PUT");
  assert.equal(upload.url.hostname, "account.blob.core.windows.net");
  assert.deepEqual(upload.body, Buffer.from(png, "base64"));
  assert.equal(new Headers(upload.headers).get("x-ms-blob-type"), "BlockBlob");
  for (const key of ["authorization", "cookie", "oai-device-id", "chatgpt-account-id", "openai-sentinel-chat-requirements-token"]) {
    assert.equal(new Headers(upload.headers).has(key), false);
  }
  const submitted = JSON.parse(calls.find(item => item.url.pathname === "/backend-api/f/conversation").body);
  assert.equal(submitted.model, "auto");
  assert.equal(submitted.messages[0].content.content_type, "multimodal_text");
  assert.equal(submitted.messages[0].content.parts[0].asset_pointer, "file-service://file-input");
  assert.equal(submitted.messages[0].metadata.attachments[0].id, "file-input");
  assert.match(submitted.messages[0].content.parts[1], /high/);
  assert.ok(calls.findIndex(item => item.url.pathname.endsWith("/uploaded")) < calls.findIndex(item => item.url.pathname.endsWith("conversation/prepare")));
});

test("upload failures and foreign upload destinations never submit an image task", async () => {
  for (const overrides of [
    { "/backend-api/files": () => Response.json({ file_id: "file-input", upload_url: "https://foreign.invalid/steal" }) },
    { "/uploads/reference": () => new Response(null, { status: 403 }) },
  ]) {
    const { client, calls } = webFixture(overrides);
    await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "Edit", images: [{ image_url: `data:image/png;base64,${png}` }] }));
    assert.equal(calls.some(item => item.url.pathname.endsWith("/f/conversation")), false);
    assert.equal(calls.some(item => item.url.hostname === "foreign.invalid"), false);
  }
});

test("file download fallback never resubmits generation or leaks credentials to storage", async () => {
  const { client, calls } = webFixture({ "/backend-api/files/file-output/download": () => new Response(null, { status: 404 }) });
  await client.generate(row, { model: "actual" }, { prompt: "A cup" });
  assert.equal(calls.filter(item => item.url.pathname.endsWith("/f/conversation")).length, 1);
  assert.ok(calls.some(item => item.url.pathname === "/backend-api/files/download/file-output"));
  const download = calls.find(item => item.url.hostname === "files.oaiusercontent.com");
  assert.equal(new Headers(download.headers).has("authorization"), false);
  assert.equal(new Headers(download.headers).has("cookie"), false);
});

test("input attachments and echoed user messages cannot become output images", () => {
  const user = { message: { author: { role: "user" }, content: { parts: [{ content_type: "image_asset_pointer", asset_pointer: "file-service://file-input" }] } } };
  const found = parseWebImageEvents(event(user) + event(generated), new Set(["file-input"]));
  assert.deepEqual([...found.images.values()], [{ kind: "file-service", id: "file-output" }]);
  const echoed = parseWebImageEvents(event({ ...generated, message: { ...generated.message,
    content: { parts: [{ content_type: "image_asset_pointer", asset_pointer: "file-service://file-input" }] } } }), new Set(["file-input"]));
  assert.equal(echoed.images.size, 0);
});

test("reference validation rejects remote URLs, corrupt dimensions and excessive resolution before upload", () => {
  assert.equal(webImageReference({ image_url: `data:image/png;base64,${png}` }, 0).width, 1);
  assert.throws(() => webImageReference({ image_url: "https://foreign.invalid/reference" }, 0), { code: "invalid_web_reference" });
  const huge = Buffer.from(png, "base64");
  huge.writeUInt32BE(100000, 16);
  assert.throws(() => webImageReference({ image_url: `data:image/png;base64,${huge.toString("base64")}` }, 0), { code: "invalid_web_reference" });
});

function fakeProcess(reply) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  child.stdin.on("data", chunk => reply(JSON.parse(chunk), child));
  return child;
}

test("Python transport preserves binary HTTP bodies but never forwards worker diagnostics", async () => {
  let child, command, args, options;
  const factory = createWebImageTransportFactory("fixture", { prepare: async () => {}, launch: (...input) => {
    [command, args, options] = input;
    child = fakeProcess((value, process) => {
      assert.equal(value.body, Buffer.from("request").toString("base64"));
      process.stderr.write("private-cookie-and-token");
      process.stdout.write(JSON.stringify({ id: value.id, status: 200, headers: [["content-type", "image/png"]], body: png }) + "\n");
    });
    return child;
  } });
  const transport = await factory();
  const response = await transport.fetch("https://chatgpt.com/backend-api/files", { method: "POST", body: "request" });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(png, "base64"));
  assert.ok(command.endsWith("python") || command.endsWith("python.exe"));
  assert.deepEqual(args.slice(0, 2), ["-I", "-B"]);
  assert.equal(options.windowsHide, true);
  transport.close();
  assert.equal(child.killed, true);
});

test("transport cancellation kills its worker; preparation and worker errors are sanitized", async () => {
  const controller = new AbortController();
  let child;
  const transport = await createWebImageTransportFactory("fixture", { prepare: async () => {},
    launch: () => child = fakeProcess(() => {}) })(controller.signal);
  const response = transport.fetch("https://chatgpt.com/");
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  assert.equal(child.killed, true);
  await assert.rejects(createWebImageTransportFactory("fixture", { prepare: async () => { throw new Error("private-token"); } })(),
    error => error.code === "web_transport_unavailable" && !String(error).includes("private-token"));
  const broken = await createWebImageTransportFactory("fixture", { prepare: async () => {}, launch: () => fakeProcess((value, process) => {
    process.stdout.write(JSON.stringify({ id: value.id, error: "private-token" }) + "\n");
  }) })();
  await assert.rejects(broken.fetch("https://chatgpt.com/"), error => error.code === "web_transport_failed" && !String(error).includes("private-token"));
});

test("verification during bootstrap closes the transport and never accesses Codex or submits", async () => {
  const { client, calls, closed } = webFixture({ "/": () => new Response("private-detail", { status: 403, headers: { "cf-mitigated": "challenge" } }) }, true);
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  assert.equal(closed.length, 1);
  assert.deepEqual(calls.map(item => item.url.pathname), ["/"]);
  await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A cup" }), { code: "web_verification_required" });
  assert.equal(calls.length, 1);
});

test("per-request cancellation closes the worker and synchronous launch errors remain private", async () => {
  const controller = new AbortController();
  let child;
  const transport = await createWebImageTransportFactory("fixture", { prepare: async () => {},
    launch: () => child = fakeProcess(() => {}) })();
  const response = transport.fetch("https://chatgpt.com/", { signal: controller.signal });
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  assert.equal(child.killed, true);
  await assert.rejects(createWebImageTransportFactory("fixture", { prepare: async () => {},
    launch: () => { throw new Error("private-path-and-token"); } })(),
  error => error.code === "web_transport_failed" && !String(error).includes("private-path-and-token"));
});

test("synchronous worker write failures are sanitized and close the worker without retry", async () => {
  let child, writes = 0;
  const transport = await createWebImageTransportFactory("fixture", { prepare: async () => {}, launch: () => {
    child = fakeProcess(() => {});
    child.stdin.write = () => { writes++; throw new Error("private-token-and-worker-path"); };
    return child;
  } })();
  await assert.rejects(transport.fetch("https://chatgpt.com/"),
    error => error.code === "web_transport_failed" && !String(error).includes("private-token-and-worker-path"));
  assert.equal(writes, 1);
  assert.equal(child.killed, true);
  await assert.rejects(transport.fetch("https://chatgpt.com/"), { code: "web_transport_failed" });
  assert.equal(writes, 1);
});
