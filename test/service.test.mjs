import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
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

test("dashboard displays the running service version without caching it", async context => {
  const { base } = await fixture(context);
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const path of ["/ui", "/gptfree-manager-v2"]) {
    const page = await fetch(base + path);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("x-gptfree-version"), version);
    const html = await page.text();
    assert.ok(html.includes(`id="pluginVersion">运行版本 v${version}</small>`));
    assert.ok(!html.includes("__PLUGIN_VERSION__"));
  }
});

test("Magpie entry, bridge and named plugin hook agree on configuration", async context => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const { page } = manifest.magpie;
  assert.ok(manifest.keywords.includes("magpie-page"));
  assert.equal(page.service.port, 37991);
  assert.equal(page.keepAlive, true);
  assert.match(await readFile(new URL(`../${page.file}`, import.meta.url), "utf8"), /_magpie\/bridge.js/);
  assert.deepEqual(Object.keys(plugin), ["GPTFreeManagerPlugin", "GPTFreePoolPlugin"]);
  const warning = context.mock.method(console, "error", () => {});
  assert.deepEqual(await plugin.GPTFreeManagerPlugin({}, { port: -1 }), {});
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[0], /供应商仍可加载/);
  assert.equal((await plugin.GPTFreePoolPlugin()).auth.provider, "gptfree-manager-pool");
});

test("service waits for a previous instance, reports a conflict and cancels pending retries", async context => {
  const old = await startGuiServer({ port: 0 });
  const port = old.port;
  context.after(() => old.close());
  await assert.rejects(startGuiServer({ port, retryMs: 20 }), error =>
    error.code === "EADDRINUSE" && error.message.includes(String(port)));
  const controller = new AbortController();
  await assert.rejects(startGuiServer({ port, signal: controller.signal, onBusy: () => controller.abort() }), { name: "AbortError" });
  const release = setTimeout(() => old.close(), 180);
  context.after(() => clearTimeout(release));
  const starting = await startGuiServer({ port, retryMs: 2000 });
  assert.equal(starting.port, port);
  context.after(() => starting.close());
  const page = await fetch(`http://127.0.0.1:${port}/gptfree-manager-v2`);
  assert.match(await page.text(), /name="page-key" content="[a-f0-9]{64}"/);

  assert.equal(starting.close(), starting.close());
});

async function bootstrap(magpie) {
  const script = await readFile(new URL("../gui/entry.js", import.meta.url), "utf8");
  const view = { hidden: true, addEventListener(event, callback) { this.click = callback; } };
  const done = runInNewContext(script, {
    magpie, URL,
    document: { querySelector: selector => selector === "#retry" ? view : {} },
    location: {
      href: "https://example.org/plugin/entry.html",
      replace: target => { view.target = target; },
      reload: () => { view.reloaded = true; },
    },
    setTimeout: callback => { view.timeout = callback; return 1; }, clearTimeout() {},
  });
  return { view, done };
}

test("entry uses the assigned port or the host service prefix", async () => {
  const desktop = await bootstrap({ options: { get: async () => ({ port: 43100 }) } });
  await desktop.done;
  assert.equal(desktop.view.target, "http://127.0.0.1:43100/gptfree-manager-v2");
  const web = await bootstrap({ service: "../proxy/account-manager" });
  await web.done;
  assert.equal(web.view.target, "https://example.org/proxy/account-manager/gptfree-manager-v2");
});

test("entry reports bridge failure and invalid configuration without navigating", async () => {
  for (const magpie of [{}, { options: { get: () => ({ port: 65536 }) } }]) {
    const { view, done } = await bootstrap(magpie);
    await done;
    assert.equal(view.hidden, false);
    assert.equal(view.target, undefined);
    view.click();
    assert.equal(view.reloaded, true);
  }
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  const { view, done } = await bootstrap({ ready, options: { get: () => ({}) } });
  view.timeout();
  assert.equal(view.hidden, false);
  finish();
  await done;
  assert.equal(view.target, undefined);
});

test("dashboard serves the complete browser module dependency graph", async context => {
  const { base } = await fixture(context);
  const pending = [new URL("/app.js", base)];
  const visited = new Set();
  while (pending.length) {
    const url = pending.pop();
    if (visited.has(url.href)) continue;
    visited.add(url.href);
    const response = await fetch(url, { headers: { origin: "null" } });
    assert.equal(response.status, 200, url.pathname);
    assert.match(response.headers.get("content-type"), /javascript/, url.pathname);
    assert.equal(response.headers.get("access-control-allow-origin"), "null", url.pathname);
    const source = await response.text();
    for (const dependency of source.matchAll(/(?:import|export)\s[^;]*?\bfrom\s*["'](\.[^"']+)["']/g)) {
      const target = new URL(dependency[1], url);
      assert.equal(target.origin, base);
      pending.push(target);
    }
  }
  assert.ok(visited.has(new URL("/web-session.mjs", base).href));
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
  assert.equal((await fetch(base + "/api/ping")).status, 401);
  const ping = await fetch(base + "/api/ping", { headers });
  assert.equal(ping.status, 204);
  assert.equal(await ping.text(), "");
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(ping.headers.get("x-gptfree-version"), version);
  for (const path of ["/app.js", "/import-format.mjs", "/account-credentials.mjs"]) {
    const module = await fetch(base + path, { headers: { origin: "null" } });
    assert.equal(module.status, 200);
    assert.match(module.headers.get("content-type"), /javascript/);
    assert.equal(module.headers.get("access-control-allow-origin"), "null");
  }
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
  const empty = await (await fetch(base + "/api/accounts", { headers })).json();
  const check = base + "/api/accounts?since=" + empty.snapshotId;
  assert.equal((await fetch(check)).status, 401);
  const same = await fetch(check, { headers });
  assert.equal(same.status, 204);
  assert.equal(await same.text(), "");
  const post = (body, custom = {}) => fetch(base + "/api/actions", { method: "POST", headers: { ...headers, ...custom }, body });
  assert.equal((await post("{" )).status, 400);
  assert.equal((await post("{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await post("x".repeat(262145))).status, 413);
  const body = JSON.stringify({ action: "import", revision: "", emails: "someone@example.org", group: "normal" });
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 409);
  const result = await (await fetch(check, { headers })).json();
  assert.notEqual(result.snapshotId, empty.snapshotId);
  assert.deepEqual(await (await fetch(base + "/api/accounts", { headers })).json(), result);
  assert.equal(result.accounts[0].email, "so***@example.org");
  const audit = await (await fetch(base + "/api/audit", { headers })).json();
  assert.deepEqual(audit[0].details, { count: 1 });
  assert.ok(!JSON.stringify(audit).includes("example.org"));
});

test("credential imports expose summaries only in HTTP responses", async context => {
  const { base, headers } = await fixture(context);
  const credentials = { password: "synthetic-password-private", accessToken: "synthetic-access-private", refreshToken: "rt_synthetic-private" };
  const response = await fetch(base + "/api/actions", { method: "POST", headers, body: JSON.stringify({
    action: "import", revision: "", group: "normal", emails: JSON.stringify({ email: "private@example.org", credentials }),
  }) });
  assert.equal(response.status, 200);
  const actionText = await response.text();
  const accounts = await (await fetch(base + "/api/accounts", { headers })).json();
  assert.equal(accounts.accounts[0].auth.state, "unverified");
  const auditText = await (await fetch(base + "/api/audit", { headers })).text();
  const exported = actionText + JSON.stringify(accounts) + auditText;
  for (const secret of Object.values(credentials)) assert.equal(exported.includes(secret), false);
  const invalid = await fetch(base + "/api/actions", { method: "POST", headers, body: JSON.stringify({
    action: "import", revision: accounts.revision, group: "normal", emails: JSON.stringify({ email: "invalid@example.org", totp: "synthetic-private-invalid!" }),
  }) });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.text()).includes("synthetic-private-invalid!"), false);
});
