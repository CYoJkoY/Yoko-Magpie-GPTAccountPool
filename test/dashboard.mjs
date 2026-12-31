import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuiServer } from "../lib/gui-service.mjs";

test("dashboard supports edits in Magpie's scripts-only frame", { skip: !process.env.TEST_DASHBOARD }, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-dashboard-"));
  const service = await startGuiServer({ port: 0, root });
  const entry = await readFile(new URL("../gui/entry.html", import.meta.url));
  const script = await readFile(new URL("../gui/entry.js", import.meta.url));
  const host = createServer((request, response) => {
    if (request.url === "/") {
      response.setHeader("Content-Type", "text/html");
      return response.end('<iframe width="1200" height="740" sandbox="allow-scripts" src="/entry.html"></iframe>');
    }
    if (request.url === "/entry.html") {
      response.setHeader("Content-Type", "text/html");
      response.setHeader("Content-Security-Policy", `default-src 'none'; script-src http://${request.headers.host}; style-src 'unsafe-inline'`);
      return response.end(entry);
    }
    response.setHeader("Content-Type", "text/javascript");
    if (request.url === "/_magpie/bridge.js") {
      return response.end(`window.magpie = { ready: Promise.resolve(), options: { get: async () => ({ port: ${service.port} }) } };`);
    }
    if (request.url === "/entry.js") return response.end(script);
    response.writeHead(404).end();
  });
  let browser;
  context.after(async () => {
    await browser?.close();
    host.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${host.address().port}/`);
  const frame = page.frameLocator("iframe");
  const click = selector => frame.locator(selector).click();
  async function save(trigger = () => click("#confirm")) {
    const refreshed = page.waitForResponse(response => response.url().endsWith("/api/accounts"));
    await Promise.all([trigger(), refreshed]);
    await frame.locator("#refresh:enabled").waitFor();
  }
  await click("#add");
  await frame.locator("#emails").fill("synthetic@example.org\nsecond@example.org");
  await save();
  await frame.getByText("sy***@example.org").waitFor();
  await click("#list article:first-child .edit");
  await frame.locator("#tags").fill("sample");
  await save(() => frame.locator("#tags").press("Enter"));
  assert.equal(await frame.locator("#list .tag").innerText(), "sample");
  for (const action of ["pause", "resume", "pause", "remove"]) {
    await click("#all");
    await click(`#${action}`);
    await save();
  }
  assert.equal(await frame.locator("#list article").count(), 0);
  assert.deepEqual(errors, []);
});
