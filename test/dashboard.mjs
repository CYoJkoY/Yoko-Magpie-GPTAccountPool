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
import { createDeviceOAuth } from "../lib/device-oauth.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { maintenanceDefaults } from "../lib/account-maintenance.mjs";
import { createPoolProvider } from "../lib/pool-provider.mjs";
import { createPoolConnection } from "../lib/pool-connection.mjs";
import { createManager } from "../lib/manager.mjs";
import { createMaintenanceClient } from "../lib/maintenance-client.mjs";
import { createWebQuotaClient } from "../lib/web-quota-client.mjs";

async function assertDialogLayout(frame, selector, compact) {
  const layout = await frame.locator(selector).evaluate(dialog => {
    const controls = [...dialog.querySelectorAll("button")].map(button => {
      const bounds = button.getBoundingClientRect();
      return { id: button.id, left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, height: bounds.height, width: bounds.width };
    }).filter(bounds => bounds.height > 0 && bounds.width > 0);
    const title = dialog.querySelector("h2").getBoundingClientRect();
    const intro = dialog.querySelector(".dialogIntro").getBoundingClientRect();
    return { controls, introGap: intro.top - title.bottom };
  });
  assert.ok(layout.introGap >= 8, `${selector}: title and introduction touch`);
  for (const [index, control] of layout.controls.entries()) {
    assert.ok(control.height >= (compact ? 44 : 38), `${control.id}: target too small`);
    for (const other of layout.controls.slice(index + 1)) {
      const separation = Math.max(other.left - control.right, control.left - other.right, other.top - control.bottom, control.top - other.bottom);
      assert.ok(separation >= 7.5, `${control.id} and ${other.id}: controls too close (${separation}px)`);
    }
  }
}

for (const importSession of [false, true]) test(`web-session quota query works in the dashboard without Codex OAuth authorization (${importSession ? "official JSON import" : "cookie"})`, { skip: !process.env.TEST_DASHBOARD }, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-web-quota-"));
  const email = "web-quota@example.org";
  const sessionToken = "test-web-session";
  const manager = createManager(root);
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal",
    emails: JSON.stringify([{ email, credentials: importSession ? { password: "synthetic-password" } : { sessionToken } }]) });
  const client = createMaintenanceClient({ fetcher: async url => {
    if (url.endsWith("/api/auth/session")) return Response.json({ accessToken: "test-web-access", user: { email } });
    if (url.endsWith("/me")) return Response.json({ email });
    assert.ok(url.endsWith("/conversation/init"));
    return Response.json({ limits_progress: [{ feature_name: "image_gen", remaining: 7 }] });
  } });
  const service = await startGuiServer({ port: 0, root, maintenanceOptions: { client, quotaClient: client } });
  const host = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<iframe sandbox="allow-scripts" src="http://127.0.0.1:${service.port}/ui"></iframe>`);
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
  await page.goto(`http://127.0.0.1:${host.address().port}`);
  const frame = page.frameLocator("iframe");
  await frame.locator("#list article").waitFor();
  if (importSession) {
    await frame.locator("#quotaCheck").click();
    await frame.locator("#maintenanceQuota:enabled").waitFor();
    await frame.locator("#maintenanceImportSession").click();
    await frame.locator("#modal[open]").waitFor();
    assert.equal(await frame.locator("#maintenanceModal").evaluate(dialog => dialog.open), false);
    assert.equal(await frame.locator("#updateCredentials").isChecked(), true);
    assert.equal(await frame.locator("#webSessionHelp").evaluate(details => details.open), true);
    await frame.locator("#emails").fill(JSON.stringify({ user: { email }, accessToken: "test-imported-web-access", expires: "2099-01-01T00:00:00Z" }));
    await frame.locator("#confirm").click();
    await frame.locator("#modal").waitFor({ state: "hidden" });
  }
  assert.match(await frame.locator("#list").textContent(), /可使用已保存的 ChatGPT 网页会话查询，无需 Codex OAuth 授权/);
  assert.doesNotMatch(await frame.locator("#list").textContent(), /缺少官方授权，尚无法查询余额/);
  await frame.locator("#quotaCheck").click();
  await frame.locator("#maintenanceQuota:enabled").waitFor();
  await frame.locator("#list .quota strong").filter({ hasText: "7 次" }).waitFor();
  await frame.locator("#maintenanceClose").click();
  const snapshot = await manager.snapshot();
  assert.equal(snapshot.accounts[0].auth.status, "authorization-required");
  assert.equal(snapshot.accounts[0].imageQuota, 7);
  assert.match(await frame.locator("#list").textContent(), /待 Codex OAuth 授权/);
  assert.doesNotMatch(await frame.locator("#list").textContent(), /缺少官方授权，尚无法查询余额/);
  assert.equal((await readVault(root)).rows[0].credentials.accessToken, undefined);
  const stored = (await readVault(root)).rows[0].credentials;
  if (importSession) {
    assert.equal(stored.webAccessToken, "test-imported-web-access");
    assert.equal(stored.password, "synthetic-password");
  } else assert.equal(stored.sessionToken, sessionToken);
});

test("password-only bulk quota has progress, cancellation and encrypted login without OAuth", { skip: !process.env.TEST_DASHBOARD, timeout: 30000 }, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-bulk-ui-"));
  const email = "bulk-ui@example.org";
  const manager = createManager(root);
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal",
    emails: JSON.stringify([{ email, credentials: { password: "fixture-password" } }]) });
  let loginCalls = 0;
  let started;
  const firstLogin = new Promise(resolve => { started = resolve; });
  const loginClient = createWebQuotaClient(root, { worker: { prepare: async () => {}, run: async (input, { signal }) => {
    if (input.action === "quota") return { quota: { limits_progress: [{ feature_name: "image_gen", remaining: 9 }] } };
    if (++loginCalls === 1) {
      started();
      await new Promise((resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return { credentials: { webAccessToken: "fixture-web-token", webExpiresAt: new Date(Date.now() + 3600000).toISOString() } };
  } } });
  const service = await startGuiServer({ port: 0, root, maintenanceOptions: { loginClient } });
  const host = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<iframe sandbox="allow-scripts" src="http://127.0.0.1:${service.port}/ui"></iframe>`);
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
  await page.goto(`http://127.0.0.1:${host.address().port}`);
  const frame = page.frameLocator("iframe");
  page.setDefaultTimeout(7000);
  await frame.locator("#list article").waitFor();
  await frame.locator("#quotaCheck").click();
  await frame.locator("#maintenanceLoginQuota:enabled").waitFor();
  await frame.locator("#maintenanceLoginQuota").click();
  await firstLogin;
  await frame.locator("#maintenanceCancel:enabled").waitFor();
  assert.equal(await frame.locator("#maintenanceLoginQuota").isEnabled(), false);
  await frame.locator("#maintenanceCancel").click();
  await frame.locator("#maintenanceLoginQuota:enabled").waitFor();
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, undefined);
  await frame.locator("#maintenanceLoginQuota").click();
  await frame.locator("#maintenanceLoginQuota:enabled").waitFor();
  await frame.locator("#list .quota strong").filter({ hasText: "9 次" }).waitFor();
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, "fixture-web-token");
  assert.equal(await frame.locator("body").innerText().then(text => text.includes("fixture-web-token")), false);
  assert.equal(loginCalls, 2);
});

test("dashboard supports edits in Magpie's scripts-only frame", { skip: !process.env.TEST_DASHBOARD }, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-dashboard-"));
  const client = { maintain: async () => ({ status: "healthy", imageQuota: 2 }) };
  const maintenanceOptions = { client, quotaClient: client };
  let authWrites = 0, modelRequests = 0;
  const hooks = createPoolProvider(root, { fetcher: async url => {
    if (!new URL(url).pathname.endsWith("/models")) throw new Error("Unexpected external request blocked");
    modelRequests++;
    return Response.json({ models: [{ slug: "synthetic-codex", supported_in_api: false, visibility: "list", context_window: 128000, input_modalities: ["text"] }] });
  } });
  const poolConnection = createPoolConnection(root, { hooks, retryDelays: [] });
  poolConnection.attach({ client: { auth: { set: async () => { authWrites++; } } } });
  let service = await startGuiServer({ port: 0, root, maintenanceOptions, poolConnection });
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
    poolConnection.close();
    await rm(root, { recursive: true, force: true });
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
  const page = await browser.newPage();
  await page.clock.install();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${host.address().port}/`);
  const frame = page.frameLocator("iframe");
  const click = selector => frame.locator(selector).click();
  const text = selector => frame.locator(selector).innerText();
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(await text("#pluginVersion"), `运行版本 v${version}`);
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
  const heartbeat = page.waitForResponse(response => response.url().endsWith("/api/ping"));
  await page.clock.fastForward(61000);
  assert.equal((await heartbeat).status(), 204);
  await frame.locator("#emails").fill("synthetic@example.org\nsecond@example.org");
  await save();
  await frame.getByText("sy***@example.org").waitFor();
  await click("#providerHelp");
  await frame.locator("#providerStatus").filter({ hasText: "本地供应商连接已同步" }).waitFor();
  assert.equal(await frame.locator("#connectProvider").isDisabled(), false);
  await frame.locator("#providerModal[open]").waitFor();
  if (process.env.DASHBOARD_SCREENSHOT) await page.screenshot({ path: process.env.DASHBOARD_SCREENSHOT });
  assert.equal(await frame.locator(".providerHelp").evaluate(element => element.open), false);
  await click(".providerHelp summary");
  assert.match(await text("#providerModal"), /auth\.openai\.com\/codex\/device/);
  assert.match(await text("#providerModal"), /gptfree-manager-pool/);
  await click(".providerHelp summary");
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [320, 390, 840, 1220]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator("iframe").evaluate((element, pixels) => { element.width = pixels; }, width);
      const overflow = await frame.locator("#providerModal").evaluate(element => ({
        fits: element.scrollWidth <= element.clientWidth,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        elements: [...element.querySelectorAll("*")].filter(child => child.scrollWidth > child.clientWidth || child.getBoundingClientRect().right > element.getBoundingClientRect().left + element.clientWidth).map(child => `${child.tagName}#${child.id}.${child.className}:${child.clientWidth}/${child.scrollWidth}`),
      }));
      assert.ok(overflow.fits, `provider dialog overflow at ${width}px ${scheme}: ${JSON.stringify(overflow)}`);
      await assertDialogLayout(frame, "#providerModal", width <= 640);
    }
  }
  await click("#closeProvider");
  const quotaQuery = page.waitForResponse(response => response.url().endsWith("/api/maintenance/quota"));
  await click("#quotaCheck");
  assert.equal((await quotaQuery).status(), 202);
  await frame.locator("#maintenanceStatus").filter({ hasText: "后台维护未启用" }).waitFor();
  assert.equal(await frame.locator('[name="enabled"]').isChecked(), false);
  assert.equal(await frame.locator("#maintenanceRun").isEnabled(), false);
  assert.equal(await frame.locator("#maintenanceQuota").isEnabled(), true);
  await click("#maintenanceClose");
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1220, height: 900 });
  const unchanged = page.waitForResponse(response => response.url().includes("/api/accounts?since="));
  await click("#refresh");
  assert.equal((await unchanged).status(), 204);
  await frame.locator("#refresh:enabled").waitFor();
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
  service = await startGuiServer({ port: service.port, root, maintenanceOptions, poolConnection });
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
  service = await startGuiServer({ port: service.port, root, maintenanceOptions, poolConnection });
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
  await click("#add");
  await frame.locator("#batchFile").setInputFiles({
    name: "accounts.csv", mimeType: "text/csv", buffer: Buffer.from("邮箱,分组,备注\nfile@example.org,备用组,CSV sample\ninvalid,常用组,bad\nFILE@example.org,常用组,duplicate"),
  });
  await frame.locator("#preview").filter({ hasText: "批内重复 1" }).waitFor();
  await click("#duplicates summary");
  await frame.locator("#duplicateRows").filter({ hasText: "第 4 行重复，保留第 2 行" }).waitFor();
  assert.match(await text("#duplicateRows"), /第 4 行重复，保留第 2 行/);
  await click("#duplicates summary");
  assert.match(await text("#issues"), /第 3 行/);
  await click("#issues button");
  assert.equal(await frame.locator("#emails").evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), "invalid,常用组,bad");
  assert.ok(await frame.locator("#confirm").isDisabled());
  await click("#sample summary");
  await frame.locator("#sampleRows > div").waitFor();
  assert.match(await text("#sampleRows"), /fi\*\*\*@example.org · 备用组/);
  assert.doesNotMatch(await text("#sampleRows"), /duplicate|bad|file@example/);
  const draft = await frame.locator("#emails").inputValue();
  await page.route("**/api/ping", route => route.fulfill({
    status: 503, headers: { "Access-Control-Allow-Origin": "null" }, body: "",
  }), { times: 1 });
  const restored = page.waitForResponse(response => response.url().endsWith("/api/ping") && response.status() === 204);
  await frame.locator("body").evaluate(() => window.dispatchEvent(new Event("online")));
  await frame.locator("#connection").filter({ hasText: "重试" }).waitFor();
  await restored;
  await frame.locator("#connection").waitFor({ state: "hidden" });
  assert.equal(await frame.locator("#emails").inputValue(), draft);
  await click("#skipInvalid");
  const submitted = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/actions"));
  await save();
  assert.doesNotMatch((await submitted).postData(), /invalid|bad/);
  assert.equal(await frame.locator("#list article").count(), 1);
  assert.match(await text("#list"), /CSV sample/);
  assert.match(await text("#notice"), /跳过错误 1/);
  await click("#add");
  await page.locator("iframe").evaluate(element => { element.width = 320; element.height = 650; });
  await page.emulateMedia({ colorScheme: "dark" });
  await frame.locator("#emails").fill("draft@example.org");
  await frame.locator("#dropzone").evaluate(zone => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['[{"email":"drop@example.org","tags":["drop-test"]}]'], "records.json"));
    zone.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true }));
  });
  await frame.locator("#replaceFile").waitFor();
  assert.equal(await frame.locator("#emails").inputValue(), "draft@example.org");
  assert.ok(await frame.locator("#confirm").isDisabled());
  await click("#formats summary");
  assert.ok(await frame.locator("#modal").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth));
  await click("#replaceFile");
  await frame.locator("#preview").filter({ hasText: "JSON" }).waitFor();
  await save();
  await frame.locator("#search").fill("drop-test");
  assert.equal(await frame.locator("#list article").count(), 1);
  await click("#all");
  await frame.locator("#search").fill("");
  assert.equal(await frame.locator("#list article").count(), 2);
  assert.equal(await frame.locator("#list input:checked").count(), 0);
  await frame.locator("body").evaluate(body => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["email\tgroup\nspreadsheet@example.org\tburner"], "records.tsv"));
    body.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true }));
  });
  await frame.locator("#preview").filter({ hasText: "TSV" }).waitFor();
  assert.match(await text("#preview"), /备用 1/);
  await click("#cancel");
  assert.equal(await frame.locator("#list article").count(), 2);
  await click("#add");
  await frame.locator("#batchFile").setInputFiles({
    name: "roster.txt", mimeType: "text/plain", buffer: Buffer.from("\uFEFF# local only\r\n邮箱：third@example.org，fourth@example.org", "utf16le"),
  });
  await frame.locator("#preview").filter({ hasText: "TXT · 有效 2" }).waitFor();
  const clean = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/actions"));
  await save();
  assert.doesNotMatch((await clean).postData(), /local only|邮箱/);
  assert.equal(await frame.locator("#list article").count(), 4);
  await click("#add");
  const credentials = { password: "synthetic-ui-only", totp: "JBSWY3DPEHPK3PXP", accessToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature" };
  await frame.locator("#emails").fill([
    ["seller@example.org", credentials.password, credentials.totp, credentials.accessToken].join("-".repeat(4)),
    ["other@example.org", credentials.password].join("-".repeat(4)),
  ].join("\n"));
  await frame.locator("#preview").filter({ hasText: "有效 2" }).waitFor();
  assert.match(await text("#preview"), /含登录资料 2/);
  await click("#sample summary");
  await frame.locator("#sampleRows").filter({ hasText: "访问令牌" }).waitFor();
  assert.match(await text("#sampleRows"), /密码.*2FA.*访问令牌/);
  for (const secret of Object.values(credentials)) assert.equal((await text("#sampleRows")).includes(secret), false);
  assert.equal(await frame.locator("#columnChoice").isHidden(), true);
  await frame.locator("#batchTag").fill("12月批次");
  const sanitized = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/actions"));
  await save();
  const payload = (await sanitized).postData();
  assert.deepEqual(JSON.parse(JSON.parse(payload).emails)[0].credentials, credentials);
  assert.deepEqual((await readVault(root)).rows.find(row => row.email === "seller@example.org").credentials, credentials);
  for (const secret of Object.values(credentials)) assert.equal((await text("#list")).includes(secret), false);
  assert.match(await text("#list"), /令牌待验证/);
  assert.match(payload, /12月批次/);
  assert.equal(await frame.locator("#list article").count(), 6);
  await frame.locator("#authorizationFilter").selectOption("authorization-required");
  assert.equal(await frame.locator("#list article").count(), 5);
  await frame.locator('#list input[type="checkbox"]').first().check();
  await frame.locator("#authorizationFilter").selectOption("unverified");
  assert.equal(await frame.locator("#list article").count(), 1);
  assert.equal(await frame.locator('#list input:checked').count(), 0);
  await frame.locator("#authorizationFilter").selectOption("");
  assert.equal((await poolConnection.status()).accounts.eligible, 1, JSON.stringify((await poolConnection.status()).accounts));
  assert.ok(authWrites > 0);
  assert.equal(modelRequests, 0);
  await click("#providerHelp");
  await frame.locator("#providerStatus").filter({ hasText: "本地供应商连接已同步" }).waitFor();
  assert.equal(await frame.locator("#connectProvider").isEnabled(), true);
  await click("#connectProvider");
  await frame.locator("#providerCheck").filter({ hasText: "模型发现成功" }).waitFor();
  assert.match(await frame.locator("#providerCheck").innerText(), /分批检查，列表可能不完整/);
  assert.equal(modelRequests, 1);
  assert.equal(await frame.locator("#providerModels .providerModel").count(), 2);
  assert.match(await text("#providerModels"), /Codex 对话/);
  assert.match(await text("#providerModels"), /Codex 绘图/);
  assert.match(await text("#providerModels"), /gpt-image-2/);
  assert.match(await text("#providerModels"), /输入：文字、图片 · 输出：图片/);
  await click("#connectProvider");
  await frame.locator("#providerCheck").filter({ hasText: "模型发现成功" }).waitFor();
  assert.equal(modelRequests, 2);
  for (const width of [320, 950]) {
    await page.locator("iframe").evaluate((element, pixels) => { element.width = pixels; }, width);
    await frame.locator("#providerTitle").scrollIntoViewIfNeeded();
    assert.ok(await frame.locator("#providerModal").evaluate(element => element.scrollWidth <= element.clientWidth));
    await assertDialogLayout(frame, "#providerModal", width <= 640);
    assert.ok(await frame.locator("#providerModels").evaluate(element => element.scrollWidth <= element.clientWidth));
  }
  await page.emulateMedia({ colorScheme: "light" });
  if (process.env.QA_PROVIDER_SCREENSHOT) await page.screenshot({ path: process.env.QA_PROVIDER_SCREENSHOT });
  await click("#closeProvider");
  await frame.locator("#search").fill("12月批次");
  assert.equal(await frame.locator("#list article").count(), 2);
  await frame.locator("#search").fill("");
  assert.deepEqual(errors, []);
  await click("#maintenance");
  await page.clock.resume();
  await frame.locator("#maintenanceForm").waitFor();
  assert.equal(await frame.locator('[name="enabled"]').isChecked(), false);
  assert.equal(await frame.locator("#maintenanceRun").isDisabled(), true);
  await frame.locator('[name="enabled"]').check();
  await frame.locator('[name="invalidPolicy"]').selectOption("remove");
  assert.equal(await frame.locator("#removalConsent").evaluate(element => element.required), true);
  assert.equal(await frame.locator("#maintenanceForm").evaluate(element => element.checkValidity()), false);
  await frame.locator('[name="invalidPolicy"]').selectOption("quarantine");
  assert.equal(await frame.locator("#maintenanceForm").evaluate(element => element.checkValidity()), true,
    JSON.stringify(await frame.locator("#maintenanceForm").evaluate(element => [...element.elements].filter(field => !field.validity.valid).map(field => ({ name: field.name, value: field.value, reason: field.validationMessage })))));
  const savedSettings = page.waitForResponse(response => response.url().endsWith("/api/maintenance/settings"));
  await click("#maintenanceSave");
  assert.equal((await savedSettings).status(), 200);
  await frame.locator("#maintenanceRun:enabled").waitFor();
  const run = page.waitForResponse(response => response.url().endsWith("/api/maintenance/run"));
  await click("#maintenanceRun");
  assert.equal((await run).status(), 202);
  await frame.locator("#maintenanceFields:enabled").waitFor();
  await frame.locator("#maintenanceStatus").filter({ hasText: "后台维护已启用" }).waitFor();
  assert.match(await text("#maintenanceStatus"), /后台维护已启用/);
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [320, 640, 1200]) {
      await page.locator("iframe").evaluate((element, pixels) => { element.width = pixels; }, width);
      assert.ok(await frame.locator("#maintenanceModal").evaluate(element => element.scrollWidth <= element.clientWidth), `maintenance overflow at ${width}px ${scheme}`);
      await assertDialogLayout(frame, "#maintenanceModal", width <= 640);
    }
  }
  if (process.env.QA_MAINTENANCE_SCREENSHOT) await page.screenshot({ path: process.env.QA_MAINTENANCE_SCREENSHOT, animations: "disabled" });
  await frame.locator('[name="enabled"]').uncheck();
  const disabledSettings = page.waitForResponse(response => response.url().endsWith("/api/maintenance/settings"));
  await click("#maintenanceSave");
  assert.equal((await disabledSettings).status(), 200);
  await frame.locator("#maintenanceFields:enabled").waitFor();
  await click("#maintenanceClose");
  assert.deepEqual(errors, []);
});

test("maintenance telemetry refreshes safely without replacing drafts and stops polling expired sessions", {
  skip: !process.env.TEST_DASHBOARD, timeout: 30000,
}, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-maintenance-ui-"));
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ email: "quota-diagnostic@example.invalid", group: "normal", addedAt: new Date().toISOString(),
      credentials: { accessToken: "synthetic-ui-token" },
      maintenance: { status: "quota-unknown", quotaIssue: "access-denied", checkedAt: new Date().toISOString(), imageQuota: null } });
    return { changed: 1 };
  });
  const service = await startGuiServer({ port: 0, root });
  const host = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<style>body{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts" src="http://127.0.0.1:${service.port}/ui"></iframe>`);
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
  await page.setViewportSize({ width: 950, height: 900 });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const instant = Date.now();
  let requests = 0;
  let status = 200;
  let value = { revision: "offline-ui-revision-1", settings: { ...maintenanceDefaults, enabled: true }, running: false,
    lastRunAt: new Date(instant - 10000).toISOString(), lastFinishedAt: new Date(instant).toISOString(), nextRunAt: new Date(instant + 30000).toISOString(),
    summary: { total: 9, processed: 9, checked: 7, healthy: 4, refreshed: 1, failed: 2, invalid: 1, quarantined: 1, removed: 0, skipped: 2, awaitingAuthorization: 1 }, error: null };
  await page.route("**/api/maintenance", route => {
    requests++;
    return route.fulfill({ status, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "null" }, body: JSON.stringify(status === 200 ? value : { error: "页面已过期" }) });
  });
  await page.clock.install({ time: instant });
  await page.goto(`http://127.0.0.1:${host.address().port}`);
  const frame = page.frameLocator("iframe");
  await frame.locator("#list article").waitFor();
  assert.match(await frame.locator("#list").textContent(), /额度未知/);
  assert.match(await frame.locator("#list").textContent(), /官方拒绝额度查询/);
  assert.doesNotMatch(await frame.locator("#list").textContent(), /0 次/);
  await frame.locator("#maintenance").click();
  await frame.locator("#maintenanceForm").waitFor();
  assert.equal(await frame.locator('[data-maintenance-count="healthy"]').textContent(), "4");
  assert.equal(await frame.locator("#maintenanceProgress").getAttribute("max"), "9");
  await frame.locator('[name="intervalMinutes"]').fill("45");
  assert.match(await frame.locator("#maintenanceStatus").textContent(), /未保存/);
  value = { ...value, running: true, lastFinishedAt: null, summary: { ...value.summary, processed: 3, healthy: 2 } };
  await page.clock.runFor(11000);
  await frame.locator("#maintenanceStatus").filter({ hasText: "正在维护" }).waitFor();
  assert.equal(await frame.locator('[name="intervalMinutes"]').inputValue(), "45");
  assert.equal(await frame.locator("#maintenanceProgress").getAttribute("value"), "3");
  await frame.locator("#auto").evaluate(element => {
    window.__pollTimers = new Set();
    const setIntervalNative = window.setInterval.bind(window);
    const clearIntervalNative = window.clearInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      const timer = setIntervalNative(callback, delay, ...args);
      if (delay === 30000) window.__pollTimers.add(timer);
      return timer;
    };
    window.clearInterval = timer => {
      window.__pollTimers.delete(timer);
      return clearIntervalNative(timer);
    };
    element.checked = true;
    element.dispatchEvent(new Event("change", { bubbles: true }));
    if (window.__pollTimers.size !== 1) throw new Error("Expected exactly one dashboard poll timer");
  });
  await frame.locator("body").evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hiddenRequests = requests;
  assert.equal(await frame.locator("body").evaluate(() => window.__pollTimers.size), 0);
  await page.clock.runFor(30000);
  assert.equal(requests, hiddenRequests);
  value = { ...value, revision: "offline-ui-revision-2", running: false, lastFinishedAt: new Date(instant + 30000).toISOString(), summary: { ...value.summary, processed: 9, healthy: 4 } };
  await frame.locator("body").evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(await frame.locator("body").evaluate(() => window.__pollTimers.size), 1);
  await page.clock.runFor(1);
  await frame.locator("#maintenanceStatus").filter({ hasText: "后台设置已变更" }).waitFor();
  assert.equal(await frame.locator('[name="intervalMinutes"]').inputValue(), "45");
  assert.equal(await frame.locator("#maintenanceRun").isDisabled(), true);
  assert.equal(await frame.locator('[data-maintenance-count="healthy"]').textContent(), "4");
  for (const [width, colorScheme] of [[320, "light"], [390, "dark"], [950, "light"]]) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const layout = await frame.locator("#maintenanceModal").evaluate(modal => {
      const bounds = modal.getBoundingClientRect();
      const buttons = [...modal.querySelectorAll("button")].filter(button => button.getClientRects().length);
      return { fits: modal.scrollWidth <= modal.clientWidth + 1,
        buttonsFit: buttons.every(button => {
          const rect = button.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right;
        }),
        targets: buttons.every(button => button.getBoundingClientRect().height >= 44) };
    });
    assert.equal(layout.fits, true, `Maintenance panel overflows at ${width}px`);
    assert.equal(layout.buttonsFit, true, `Maintenance controls overflow at ${width}px`);
    if (width <= 640) assert.equal(layout.targets, true, `Maintenance targets too small at ${width}px`);
    if (width === 390 && process.env.QA_MAINTENANCE_TELEMETRY_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.QA_MAINTENANCE_TELEMETRY_MOBILE_SCREENSHOT, animations: "disabled" });
  }
  if (process.env.QA_MAINTENANCE_TELEMETRY_SCREENSHOT) await page.screenshot({ path: process.env.QA_MAINTENANCE_TELEMETRY_SCREENSHOT, animations: "disabled" });
  status = 401;
  await page.clock.runFor(11000);
  await frame.locator("#maintenanceError").filter({ hasText: "已过期" }).waitFor();
  const expiredRequests = requests;
  await page.clock.runFor(30000);
  assert.equal(requests, expiredRequests);
  assert.deepEqual(errors, []);
});

test("management-page onboarding, official browser bridge and read-error recovery work in a scripts-only frame", {
  skip: !process.env.TEST_DASHBOARD, timeout: 90000,
}, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-auth-dashboard-"));
  let release;
  let failed = false;
  let aborts = 0;
  let syncs = 0;
  const oauth = createDeviceOAuth(root, {
    sleep: async (_milliseconds, _value, { signal }) => new Promise((resolve, reject) => {
      const cancel = () => { aborts++; reject(signal.reason); };
      signal.addEventListener("abort", cancel, { once: true });
      release = () => { signal.removeEventListener("abort", cancel); resolve(); };
    }),
    fetcher: async url => {
      if (failed) throw new Error("synthetic-private-error");
      if (url.endsWith("/usercode")) return Response.json({ device_auth_id: "synthetic-device", user_code: "ABCD-EFGH", interval: 1 });
      if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "synthetic-code", code_verifier: "a".repeat(43) });
      const claims = { email: "authorized@example.org", email_verified: true, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" } };
      return Response.json({ access_token: "synthetic-ui-access", refresh_token: "synthetic-ui-refresh", expires_in: 3600,
        id_token: `synthetic.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.synthetic` });
    },
  });
  const service = await startGuiServer({ port: 0, root, authorizationOptions: { oauth }, poolConnection: { sync: async () => { syncs++; } } });
  const host = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<html><body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100%;height:100vh" src="http://127.0.0.1:${service.port}/ui"></iframe><script>window.received=[];addEventListener('message', event=>window.received.push(event.data));</script></body></html>`);
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  let browser;
  context.after(async () => {
    await browser?.close();
    await service.close();
    await new Promise(resolve => host.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL, headless: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${host.address().port}`);
  const frame = page.frameLocator("iframe");
  const click = selector => frame.locator(selector).click();
  await frame.locator("#poolReadiness").filter({ hasText: "还没有账号" }).waitFor();
  await click("#authorizeAccount");
  await frame.locator("#authorizationStart:enabled").waitFor();
  await click("#authorizationStart");
  await frame.locator("#authorizationInstructions").filter({ hasText: "ABCD-EFGH" }).waitFor();
  await click("#authorizationOpen");
  await page.waitForFunction(() => window.received.some(message => message.method === "url.open"));
  assert.deepEqual(await page.evaluate(() => window.received.find(message => message.method === "url.open")),
    { magpie: 1, method: "url.open", params: { url: "https://auth.openai.com/codex/device" } });
  await click("#authorizationClose");
  await click("#authorizeAccount");
  await frame.locator("#authorizationInstructions").filter({ hasText: "ABCD-EFGH" }).waitFor();
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [320, 640, 1200]) {
      await page.setViewportSize({ width, height: 1000 });
      assert.ok(await frame.locator("#authorizationModal").evaluate(element => element.scrollWidth <= element.clientWidth), `authorization overflow ${width} ${scheme}`);
      await assertDialogLayout(frame, "#authorizationModal", width <= 640);
      if (process.env.QA_AUTHORIZATION_SCREENSHOT && width === 320 && scheme === "dark") await page.screenshot({ path: process.env.QA_AUTHORIZATION_SCREENSHOT, animations: "disabled" });
    }
  }
  await click("#authorizationCancel");
  await frame.locator("#authorizationStatus").filter({ hasText: "授权已取消" }).waitFor();
  assert.equal(aborts, 1);
  failed = true;
  await click("#authorizationStart");
  await frame.locator("#authorizationStatus").filter({ hasText: "无法完成官方授权" }).waitFor();
  assert.ok(!(await frame.locator("body").textContent()).includes("synthetic-private-error"));
  failed = false;
  await click("#authorizationStart");
  await frame.locator("#authorizationInstructions").filter({ hasText: "ABCD-EFGH" }).waitFor();
  release();
  await frame.locator("#authorizationStatus").filter({ hasText: "授权已加密保存" }).waitFor();
  await frame.locator("#poolReadiness").filter({ hasText: "1 个具备 Codex 本地调用条件" }).waitFor();
  assert.equal(syncs, 1);
  assert.equal(await frame.locator("#list article").count(), 1);
  await click("#authorizationClose");
  await page.route("**/api/accounts**", route => route.abort());
  await click("#refresh");
  await frame.locator("#time").filter({ hasText: "显示上次结果" }).waitFor();
  assert.equal(await frame.locator("#list article").count(), 1);
  assert.equal(await frame.locator("#panel").evaluate(element => element.inert), true);
  await page.unroute("**/api/accounts**");
  await click("#refresh");
  await frame.locator("#time").filter({ hasText: "已检查" }).waitFor();
  assert.equal(await frame.locator("#panel").evaluate(element => element.inert), false);
  await click("#all");
  await click("#batchAuthorize");
  await frame.locator("#authorizationQueue").filter({ hasText: "授权队列 1/1" }).waitFor();
  await frame.locator("#authorizationStatus").filter({ hasText: "队列已建立" }).waitFor();
  assert.match(await frame.locator("#authorizationIntro").textContent(), /只有邮箱匹配/);
  await click("#authorizationStart");
  await frame.locator("#authorizationInstructions").filter({ hasText: "ABCD-EFGH" }).waitFor();
  await click("#authorizationSkip");
  await frame.locator("#authorizationQueue").filter({ hasText: "已跳过 1" }).waitFor();
  assert.match(await frame.locator("#authorizationStart").textContent(), /队列已结束/);
  await click("#authorizationClose");
  await click("#batchAuthorize");
  await frame.locator("#authorizationStatus").filter({ hasText: "队列已建立" }).waitFor();
  await click("#authorizationStart");
  await frame.locator("#authorizationInstructions").filter({ hasText: "ABCD-EFGH" }).waitFor();
  release();
  await frame.locator("#authorizationQueue").filter({ hasText: "已完成 1" }).waitFor();
  await frame.locator("#authorizationStatus").filter({ hasText: "授权已加密保存" }).waitFor();
  assert.equal((await readVault(root)).rows.length, 1);
  assert.equal(syncs, 2);
  await frame.locator(".authorizationHelp summary").focus();
  await frame.locator(".authorizationHelp summary").press("Enter");
  assert.equal(await frame.locator(".authorizationHelp").evaluate(element => element.open), true);
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [320, 640, 1200]) {
      await page.setViewportSize({ width, height: 1000 });
      assert.ok(await frame.locator("#authorizationModal").evaluate(element => element.scrollWidth <= element.clientWidth), `queue overflow ${width} ${scheme}`);
      await assertDialogLayout(frame, "#authorizationModal", width <= 640);
      if (process.env.QA_QUEUE_SCREENSHOT && width === 1200 && scheme === "light") await page.screenshot({ path: process.env.QA_QUEUE_SCREENSHOT, animations: "disabled" });
    }
  }
  await frame.locator("html").evaluate(element => { element.style.fontSize = "28px"; });
  await page.setViewportSize({ width: 320, height: 1000 });
  assert.ok(await frame.locator("#authorizationModal").evaluate(element => element.scrollWidth <= element.clientWidth), "queue overflow at 200% text size");
  await assertDialogLayout(frame, "#authorizationModal", true);
  await frame.locator("html").evaluate(element => { element.style.fontSize = ""; });
  await click("#authorizationClose");
  for (const width of [320, 640, 1200]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await frame.locator("html").evaluate(element => element.scrollWidth <= element.clientWidth), `onboarding overflow ${width}`);
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(200);
  if (process.env.QA_ONBOARDING_SCREENSHOT) await page.screenshot({ path: process.env.QA_ONBOARDING_SCREENSHOT });
  assert.deepEqual(errors, []);
});

test("isolated web login recovery works in the scripts-only manager frame", {
  skip: !process.env.TEST_DASHBOARD, timeout: 60000,
}, async context => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const root = await mkdtemp(join(tmpdir(), "gptfree-web-recovery-dashboard-"));
  const manager = createManager(root);
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal", emails: "browser@example.org" });
  let closes = 0;
  let captures = 0;
  let checks = 0;
  let mismatch = true;
  const service = await startGuiServer({ root, port: 0, webLoginOptions: {
    launch: async ({ channel }) => {
      assert.equal(channel, "chrome");
      return { close: async () => { closes++; }, capture: async () => {
        captures++;
        return { session: { user: { email: mismatch ? "wrong@example.org" : "browser@example.org" },
          accessToken: "synthetic-ui-web-token", expires: "2099-01-01T00:00:00Z" }, userAgent: "Synthetic Browser/1.0",
        cookies: [{ name: "__Secure-next-auth.session-token", value: "synthetic-ui-session-cookie", domain: ".chatgpt.com", path: "/", expires: -1, secure: true }] };
      } };
    },
    check: async () => { checks++; },
  } });
  const host = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<iframe width="1200" height="740" sandbox="allow-scripts" src="http://127.0.0.1:${service.port}/ui"></iframe>`);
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${host.address().port}`);
  const frame = page.frameLocator("iframe");
  await frame.locator("#list article").waitFor();
  await frame.locator('#list input[type="checkbox"]').first().check();
  await frame.locator("#webLoginOpen").click();
  await frame.locator("#webLoginStart:enabled").waitFor();
  await assertDialogLayout(frame, "#webLoginModal", false);
  await frame.locator("#webLoginBrowser").selectOption("chrome");
  await frame.locator("#webLoginStart").click();
  await frame.locator("#webLoginSave:visible:enabled").waitFor();
  assert.equal(captures, 0);
  await frame.locator("#webLoginClose").click();
  await frame.locator("#webLoginModal").waitFor({ state: "hidden" });
  assert.equal(closes, 1);
  assert.equal((await readVault(root)).rows[0].credentials?.webSession, undefined);
  await frame.locator("#webLoginOpen").click();
  await frame.locator("#webLoginStart:enabled").waitFor();
  await frame.locator("#webLoginStart").click();
  await frame.locator("#webLoginSave:visible:enabled").waitFor();
  await frame.locator("#webLoginSave").click();
  await frame.locator("#webLoginStatus").filter({ hasText: "邮箱与所选账号不一致" }).waitFor();
  assert.equal((await readVault(root)).rows[0].credentials?.webSession, undefined);
  mismatch = false;
  await frame.locator("#webLoginSave:visible:enabled").click();
  await frame.locator("#webLoginStatus").filter({ hasText: "绘图模型检查通过" }).waitFor();
  assert.equal(checks, 1);
  assert.equal(closes, 2);
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, "synthetic-ui-web-token");
  assert.ok(!(await frame.locator("body").textContent()).includes("synthetic-ui-session-cookie"));
  await frame.locator("#webLoginClose").click();
  assert.deepEqual(errors, []);
});
