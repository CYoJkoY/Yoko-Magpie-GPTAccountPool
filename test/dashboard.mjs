import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuiServer } from "../lib/gui-service.mjs";

test("dashboard supports edits in Magpie's scripts-only frame", { skip: !process.env.TEST_DASHBOARD }, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-dashboard-"));
  let service = await startGuiServer({ port: 0, root });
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
  const text = selector => frame.locator(selector).innerText();
  const slot = email => "s" + createHash("sha256").update(email).digest("hex").slice(0, 10);
  const accounts = {
    [slot("synthetic@example.org")]: { imageQuota: 4, quotaCheckedAt: new Date().toISOString(), successCalls: 3, failCalls: 1 },
    [slot("second@example.org")]: { imageQuota: 90, quotaCheckedAt: "2020-01-01T00:00:00Z", failCalls: 1, textSuccessCalls: 8, textFailCalls: 2 },
  };
  const writeStats = () => writeFile(join(root, "pool-stats.json"), JSON.stringify({ version: 1, accounts }));
  async function poll() {
    const updated = page.waitForResponse(response => response.url().includes("/api/accounts?since="));
    await frame.locator("#auto").evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return (await updated).status();
  }
  async function save(trigger = () => click("#confirm")) {
    const refreshed = page.waitForResponse(response => response.url().endsWith("/api/accounts"));
    await Promise.all([trigger(), refreshed]);
    await frame.locator("#refresh:enabled").waitFor();
  }
  await click("#add");
  await frame.locator("#emails").fill("synthetic@example.org\nsecond@example.org");
  await save();
  await frame.getByText("sy***@example.org").waitFor();
  assert.equal(await text("#remaining"), "—");
  await click("#auto");
  assert.equal(await poll(), 204);
  await frame.locator("#time").filter({ hasText: "已检查" }).waitFor();
  await writeStats();
  assert.equal(await poll(), 200);
  await frame.locator("#remaining").filter({ hasText: "4 次" }).waitFor();
  assert.equal(await text("#coverage"), "有效记录 1 / 2");
  assert.equal(await text("#reviewCount"), "1 个");
  assert.equal(await text("#imageRate"), "60.0%");
  assert.equal(await text("#textRate"), "80.0%");
  await frame.locator("#quotaFilter").selectOption("available");
  assert.equal(await text("#imageRate"), "75.0%");
  assert.equal(await text("#textRate"), "—");
  await frame.locator("#quotaFilter").selectOption("review");
  assert.equal(await text("#remaining"), "—");
  assert.equal(await frame.locator("#list article").count(), 1);
  assert.doesNotMatch(await text("#list"), /90 次/);
  await frame.locator("#quotaFilter").selectOption("");
  for (const width of [320, 640, 840, 950, 1200]) {
    await page.locator("iframe").evaluate((element, pixels) => { element.width = pixels; }, width);
    assert.ok(await frame.locator("html").evaluate(element => element.scrollWidth <= element.clientWidth), `overflow at ${width}px`);
  }
  await click("#list article:first-child .edit");
  await frame.locator("#tags").fill("sample");
  await frame.locator("#note").fill("preserved");
  await save(() => frame.locator("#tags").press("Enter"));
  assert.equal(await frame.locator("#list .tag").innerText(), "sample");
  for (const mode of ["add", "remove"]) {
    await click("#all");
    await click("#batchTags");
    await frame.locator("#tagMode").selectOption(mode);
    await frame.locator("#tags").fill("batch");
    await save();
    assert.equal(await frame.locator("#list .tag").count(), mode === "add" ? 3 : 1);
    assert.match(await text("#list"), /preserved/);
  }
  await click("#audit");
  await frame.locator("#historyType").selectOption("tags");
  assert.equal(await frame.locator("#history > div").count(), 2);
  assert.doesNotMatch(await text("#history"), /preserved|sample|登记账号/);
  await click("#cancel");
  await click("#auto");
  await click("#list article:first-child .edit");
  await frame.locator("#note").fill("unsaved draft");
  await service.close();
  service = await startGuiServer({ port: service.port, root });
  await click("#confirm");
  await frame.locator("#error").filter({ hasText: /未提交/ }).waitFor();
  assert.equal(await frame.locator("#note").inputValue(), "unsaved draft");
  await click("#cancel");
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/accounts") && response.ok());
  await click("#refresh");
  await refreshed;
  await frame.locator("#list article").first().waitFor();
  assert.match(await text("#list"), /preserved/);
  assert.doesNotMatch(await text("#list"), /unsaved draft/);
  await service.close();
  service = await startGuiServer({ port: service.port, root });
  const reconnected = page.waitForResponse(response => response.url().endsWith("/api/accounts") && response.ok());
  await click("#refresh");
  await reconnected;
  await frame.locator("#list article").first().waitFor();
  for (const action of ["pause", "resume", "pause", "remove"]) {
    await click("#all");
    await click(`#${action}`);
    await save();
  }
  assert.equal(await frame.locator("#list article").count(), 0);
  assert.deepEqual(errors, []);
});
