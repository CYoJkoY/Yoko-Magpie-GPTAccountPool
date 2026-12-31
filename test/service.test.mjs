import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuiServer } from "../lib/gui-service.mjs";
import * as plugin from "../index.mjs";

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-http-"));
  const service = await startGuiServer({ root, port: 0 });
  context.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${service.port}`;
  const page = await fetch(base + "/ui", { headers: { origin: "null" } });
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const key = (await page.text()).match(/name="page-key" content="([a-f0-9]{64})"/)[1];
  const headers = { "X-GPTFree-Session": key, origin: "null", "content-type": "application/json" };
  return { base, headers };
}

test("Magpie entry, bridge and named plugin hook agree on configuration", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const { page } = manifest.magpie;
  assert.ok(manifest.keywords.includes("magpie-page"));
  assert.equal(page.service.port, 37991);
  assert.match(await readFile(new URL(`../${page.file}`, import.meta.url), "utf8"), /_magpie\/bridge.js/);
  assert.deepEqual(Object.keys(plugin), ["GPTFreeManagerPlugin"]);
  await assert.rejects(plugin.GPTFreeManagerPlugin({}, { port: -1 }), /端口/);
});

test("loopback service checks Host, origin, page key and fixed paths", async context => {
  const { base, headers } = await fixture(context);
  const badHost = await new Promise((resolve, reject) => {
    request(base + "/ui", { headers: { host: "example.org" } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(badHost, 403);
  assert.equal((await fetch(base + "/manager.key")).status, 404);
  assert.equal((await fetch(base + "/api/accounts")).status, 401);
  assert.equal((await fetch(base + "/api/accounts", { headers: { ...headers, origin: "https://example.org" } })).status, 403);
  const preflight = await fetch(base + "/api/actions", { method: "OPTIONS", headers: { origin: "null" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  for (const path of ["app.js", "style.css", "icon.svg"]) assert.equal((await fetch(`${base}/${path}`)).status, 200);
  const png = await fetch(`${base}/icon.png`);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), await readFile(new URL("../icon.png", import.meta.url)));
});

test("API validates body, persists masked accounts and exposes sanitized audit", async context => {
  const { base, headers } = await fixture(context);
  const post = (body, custom = {}) => fetch(base + "/api/actions", { method: "POST", headers: { ...headers, ...custom }, body });
  assert.equal((await post("{" )).status, 400);
  assert.equal((await post("{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await post("x".repeat(262145))).status, 413);
  const body = JSON.stringify({ action: "import", revision: "", emails: "someone@example.org", group: "normal" });
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 409);
  const result = await (await fetch(base + "/api/accounts", { headers })).json();
  assert.equal(result.accounts[0].email, "so***@example.org");
  const audit = await (await fetch(base + "/api/audit", { headers })).json();
  assert.deepEqual(audit[0].details, { count: 1 });
  assert.ok(!JSON.stringify(audit).includes("example.org"));
});
