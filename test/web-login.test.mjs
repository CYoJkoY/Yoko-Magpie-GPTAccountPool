import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createManager } from "../lib/manager.mjs";
import { readVault } from "../lib/pool-vault.mjs";
import { changeWithRetry } from "../lib/account-lease.mjs";
import { createWebLogin } from "../lib/web-login.mjs";
import { launchWebLoginBrowser, WebLoginError } from "../lib/web-login-browser.mjs";
import { startGuiServer } from "../lib/gui-service.mjs";
import { accountEligibility, webEligibility } from "../lib/pool-runtime.mjs";

const email = "login@example.org";
const secrets = { token: "synthetic-web-login-access", cookie: "synthetic-browser-session-cookie", device: "synthetic-browser-device" };
const capturedSession = () => ({ session: { user: { email }, accessToken: secrets.token, expires: "2099-01-01T00:00:00Z",
  account: { id: "synthetic-web-account" } }, userAgent: "Synthetic Browser/1.0", cookies: [
  { name: "__Secure-next-auth.session-token", value: secrets.cookie, domain: ".chatgpt.com", path: "/", expires: -1, httpOnly: true, secure: true },
  { name: "oai-did", value: secrets.device, domain: ".chatgpt.com", path: "/", expires: -1, secure: true },
] });

async function waitFor(login, state, owner = "page") {
  for (let attempt = 0; attempt < 500; attempt++) {
    const view = login.status(owner);
    if (view.state === state) return view;
    await delay(10);
  }
  assert.fail(`Expected ${state}, got ${JSON.stringify(login.status(owner))}`);
}

async function fixture(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "magpie-web-login-"));
  const manager = createManager(root);
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal", emails: JSON.stringify([
    { email, credentials: { password: "synthetic-existing-password", accessToken: "synthetic-codex-access", refreshToken: "synthetic-codex-refresh",
      webAccessToken: "synthetic-old-web-access", sessionToken: "synthetic-old-session" } },
  ]) });
  let closes = 0;
  let checks = 0;
  let saves = 0;
  let capture = capturedSession;
  const browser = { capture: () => capture(), close: async () => { closes++; } };
  const settings = { launch: async () => browser, check: async row => { assert.equal(row.email, email); checks++; },
    onSaved: async () => { saves++; }, ...options };
  const login = createWebLogin(root, settings);
  context.after(async () => { await login.close(); await rm(root, { recursive: true, force: true }); });
  const snapshot = await manager.snapshot();
  const [target] = await manager.authorizationTargets({ revision: snapshot.revision, ids: [snapshot.accounts[0].id] });
  return { root, login, target, browser, manager, settings, setCapture: value => { capture = value; },
    closes: () => closes, checks: () => checks, saves: () => saves };
}

test("explicit web login encrypts matching browser context without changing Codex credentials", async context => {
  const { root, login, target, checks, saves, closes, manager } = await fixture(context);
  assert.equal((await login.start("page", target, "chrome")).state, "starting");
  await waitFor(login, "pending");
  assert.equal((await login.save("page")).state, "capturing");
  const result = await waitFor(login, "success");
  assert.equal(result.saved, true);
  assert.deepEqual(result.check, { ok: true });
  assert.equal(checks(), 1);
  assert.equal(saves(), 1);
  assert.equal(closes(), 1);
  const credentials = (await readVault(root)).rows[0].credentials;
  assert.equal(credentials.accessToken, "synthetic-codex-access");
  assert.equal(credentials.refreshToken, "synthetic-codex-refresh");
  assert.equal(credentials.password, "synthetic-existing-password");
  assert.equal(credentials.webAccessToken, secrets.token);
  assert.equal(credentials.webAccountId, "synthetic-web-account");
  assert.equal(credentials.sessionToken, undefined);
  assert.equal(JSON.parse(credentials.webSession).userAgent, "Synthetic Browser/1.0");
  assert.equal(JSON.parse(credentials.webSession).cookies[0].value, secrets.cookie);
  const publicData = JSON.stringify([result, await manager.snapshot(), await manager.audit()]);
  const ciphertext = await readFile(join(root, "manager.enc.json"), "utf8");
  for (const secret of Object.values(secrets)) {
    assert.ok(!publicData.includes(secret));
    assert.ok(!ciphertext.includes(secret));
  }
  assert.ok(!publicData.includes("login@example.org"));
  assert.ok((await manager.audit()).some(entry => entry.action === "web-login"));
});

for (const status of ["identity-mismatch", "login-required", "reauth-required", "invalid", "blocked"]) {
  test(`saving a verified web session restores routing after stale ${status} maintenance`, async context => {
    const { login, target, root } = await fixture(context);
    await changeWithRetry(root, rows => {
      rows[0].maintenance = { credentialSource: "web", status, quotaIssue: "verification-required", nextCheckAt: "2099-01-01T00:00:00Z" };
      return { changed: 1 };
    });
    assert.notEqual(webEligibility((await readVault(root)).rows[0]), "eligible");
    await login.start("page", target, "chrome");
    await waitFor(login, "pending");
    await login.save("page");
    await waitFor(login, "success");
    const row = (await readVault(root)).rows[0];
    assert.equal(row.maintenance, undefined);
    assert.equal(webEligibility(row), "eligible");
  });
}

test("web session recovery preserves independent authorization maintenance", async context => {
  const { login, target, root } = await fixture(context);
  const maintenance = { credentialSource: "codex", status: "invalid", nextCheckAt: "2099-01-01T00:00:00Z" };
  await changeWithRetry(root, rows => { rows[0].maintenance = maintenance; return { changed: 1 }; });
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  await waitFor(login, "success");
  const row = (await readVault(root)).rows[0];
  assert.deepEqual(row.maintenance, maintenance);
  assert.equal(webEligibility(row), "eligible");
});

for (const [status, eligibility] of [["invalid", "invalid"], ["identity-mismatch", "invalid"], ["blocked", "cooldown"],
  ["rate-limited", "cooldown"], ["transient-error", "cooldown"], ["healthy", "eligible"]]) {
  test(`web recovery preserves nested ${status} authorization`, async context => {
    const { login, target, root } = await fixture(context);
    const authorization = { status, checkedAt: "2026-01-01T00:00:00Z", nextCheckAt: "2099-01-01T00:00:00Z" };
    await changeWithRetry(root, rows => {
      rows[0].maintenance = { credentialSource: "web", status: "invalid", quotaIssue: "verification-required", authorization };
      return { changed: 1 };
    });
    assert.equal(accountEligibility((await readVault(root)).rows[0]), eligibility);
    await login.start("page", target, "chrome");
    await waitFor(login, "pending");
    await login.save("page");
    await waitFor(login, "success");
    const row = (await readVault(root)).rows[0];
    assert.deepEqual(row.maintenance, authorization);
    assert.equal(accountEligibility(row), eligibility);
    assert.equal(webEligibility(row), "eligible");
  });
}

test("default post-save browser check uses the selected browser without HTTP transport", async context => {
  let launches = 0;
  let closes = 0;
  let httpCalls = 0;
  const { login, target } = await fixture(context, {
    check: undefined,
    environment: { MAGPIE_GPTFREE_WEB_IMAGE_MODE: "browser", MAGPIE_GPTFREE_WEB_IMAGE_BROWSER: "msedge" },
    webTransportFactory: () => { httpCalls++; throw new Error("HTTP transport must not be prepared"); },
    webBrowserLaunch: async options => {
      launches++;
      assert.equal(options.channel, "msedge");
      return { page: { setDefaultTimeout() {}, url: () => "https://chatgpt.com/",
        evaluate: async () => ({ challenge: false, limited: false }),
        locator: () => ({ first: () => ({ isVisible: async () => true }), count: async () => 0 }) },
        capture: async () => capturedSession(), close: async () => { closes++; } };
    },
  });
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  const result = await waitFor(login, "success");
  assert.equal(result.saved, true);
  assert.deepEqual(result.check, { ok: true });
  assert.equal(launches, 1);
  assert.equal(closes, 1);
  assert.equal(httpCalls, 0);
});

test("mismatched identity is not saved and can be corrected in the same browser", async context => {
  const { login, target, root, setCapture, closes } = await fixture(context);
  setCapture(() => { const result = capturedSession(); result.session.user.email = "different@example.org"; return result; });
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  const mismatch = await waitFor(login, "pending");
  assert.match(mismatch.message, /邮箱.*不一致/);
  assert.equal(mismatch.saved, false);
  assert.equal(closes(), 0);
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, "synthetic-old-web-access");
  setCapture(capturedSession);
  await login.save("page");
  assert.equal((await waitFor(login, "success")).saved, true);
});

for (const invalid of ["expired", "missing-cookie", "missing-token", "missing-expiry", "foreign-cookie"]) {
  test(`web login refuses incomplete browser state: ${invalid}`, async context => {
    const { login, target, root, setCapture } = await fixture(context);
    setCapture(() => {
      const result = capturedSession();
      if (invalid === "expired") result.session.expires = "2000-01-01T00:00:00Z";
      if (invalid === "missing-cookie") result.cookies = [];
      if (invalid === "missing-token") delete result.session.accessToken;
      if (invalid === "missing-expiry") delete result.session.expires;
      if (invalid === "foreign-cookie") result.cookies[0].domain = "unrelated.example.org";
      return result;
    });
    await login.start("page", target, "chrome");
    await waitFor(login, "pending");
    await login.save("page");
    assert.equal((await waitFor(login, "pending")).saved, false);
    assert.equal((await readVault(root)).rows[0].credentials.webSession, undefined);
  });
}

test("verification remains manual and raw browser errors are never exposed", async context => {
  const { login, target, setCapture } = await fixture(context);
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  setCapture(() => { throw new WebLoginError("请在独立浏览器中手动完成网页验证。"); });
  await login.save("page");
  assert.match((await waitFor(login, "pending")).message, /手动完成/);
  setCapture(() => { throw new Error(secrets.token); });
  await login.save("page");
  assert.ok(!JSON.stringify(await waitFor(login, "pending")).includes(secrets.token));
});

test("cancellation closes the owned browser and other pages cannot inspect or save it", async context => {
  const { login, target, root, closes } = await fixture(context);
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  assert.deepEqual(login.status("other-page"), { state: "idle" });
  await assert.rejects(login.save("other-page"), { status: 409 });
  await assert.rejects(login.start("other-page", target, "chrome"), { status: 409 });
  assert.deepEqual(await login.cancel("other-page"), { state: "idle" });
  assert.equal((await login.cancel("page")).state, "cancelled");
  assert.equal(closes(), 1);
  assert.equal((await readVault(root)).rows[0].credentials.webSession, undefined);
});

test("late browser startup is closed after cancellation", async context => {
  let release;
  const { login, target, browser, closes } = await fixture(context, {
    launch: () => new Promise(resolve => { release = resolve; }),
  });
  await login.start("page", target, "chrome");
  while (!release) await delay(5);
  const cancellation = login.cancel("page");
  release(browser);
  assert.equal((await cancellation).state, "cancelled");
  assert.equal(closes(), 1);
});

test("cancellation during capture never saves a late browser result", async context => {
  const { login, target, setCapture, root } = await fixture(context);
  let release;
  setCapture(() => new Promise(resolve => { release = resolve; }));
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  const cancellation = login.cancel("page");
  release(capturedSession());
  assert.equal((await cancellation).state, "cancelled");
  assert.equal((await readVault(root)).rows[0].credentials.webSession, undefined);
});

test("timeout disposes the independent browser without saving", async context => {
  const { login, target, closes } = await fixture(context, { lifetimeMs: 100 });
  await login.start("page", target, "chrome");
  await waitFor(login, "expired");
  assert.equal(closes(), 1);
});

test("concurrent account changes cannot be overwritten by captured browser state", async context => {
  const { login, target, root } = await fixture(context);
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await changeWithRetry(root, rows => { rows[0].credentials.webAccessToken = "synthetic-concurrent-update"; return { changed: 1 }; });
  await login.save("page");
  const result = await waitFor(login, "failed");
  assert.equal(result.saved, false);
  assert.match(result.message, /已变更/);
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, "synthetic-concurrent-update");
});

test("saved credentials remain saved when downstream checks fail", async context => {
  const { login, target, root } = await fixture(context, { check: async () => { throw new Error(secrets.token); } });
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  const result = await waitFor(login, "success");
  assert.equal(result.saved, true);
  assert.deepEqual(result.check, { ok: false });
  assert.ok(!JSON.stringify(result).includes(secrets.token));
  assert.equal((await readVault(root)).rows[0].credentials.webAccessToken, secrets.token);
});

test("web capability success does not hide a failed pool refresh", async context => {
  const { login, target } = await fixture(context, { onSaved: async () => ({ state: "unavailable" }) });
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.save("page");
  const result = await waitFor(login, "success");
  assert.equal(result.saved, true);
  assert.deepEqual(result.check, { ok: true });
  assert.equal(result.poolRefreshed, false);
  assert.match(result.message, /号池连接未刷新成功/);
});

test("service closure cancels pending login and prohibits restart", async context => {
  const { login, target, closes } = await fixture(context);
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  await login.close();
  assert.equal(closes(), 1);
  await assert.rejects(login.start("page", target, "chrome"), { status: 503 });
});

test("closing the login window releases a pending login for a fresh management page", async context => {
  const { login, target, browser, root } = await fixture(context);
  browser.isClosed = () => false;
  await login.start("page", target, "chrome");
  await waitFor(login, "pending");
  browser.isClosed = () => true;
  assert.equal(login.status("page").state, "cancelled");
  assert.equal((await readVault(root)).rows[0].credentials.webSession, undefined);
  browser.isClosed = () => false;
  await login.start("new-page", target, "chrome");
  assert.equal((await waitFor(login, "pending", "new-page")).saved, false);
  await login.cancel("new-page");
});

test("HTTP recovery requires page authentication, a single current account, and a fixed browser", async context => {
  const { root, settings } = await fixture(context);
  let connections = 0;
  const service = await startGuiServer({ root, port: 0, webLoginOptions: settings,
    poolConnection: { connect: async () => { connections++; } } });
  context.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(`${base}/ui`)).text();
  const headers = { Origin: "null", "Content-Type": "application/json", "X-GPTFree-Session": html.match(/name="page-key" content="([a-f0-9]+)"/)[1] };
  const request = (path = "", input, customHeaders = headers) => fetch(`${base}/api/web-login${path}`, {
    method: input === undefined ? "GET" : "POST", headers: customHeaders,
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  assert.equal((await request("", undefined, { Origin: "null" })).status, 401);
  assert.equal((await request("/start", { ids: [], browser: "chrome" })).status, 400);
  const snapshot = await (await fetch(`${base}/api/accounts`, { headers })).json();
  const input = { ids: [snapshot.accounts[0].id], revision: snapshot.revision, browser: "chrome" };
  assert.equal((await request("/start", { ...input, browser: "file:///private-profile" })).status, 400);
  assert.equal((await request("/start", { ...input, revision: "stale" })).status, 409);
  const started = await request("/start", input);
  assert.equal(started.status, 202, await started.text());
  async function poll(state) {
    for (let attempt = 0; attempt < 500; attempt++) {
      const view = await (await request()).json();
      if (view.state === state) return view;
      await delay(10);
    }
    assert.fail(`HTTP login did not reach ${state}`);
  }
  await poll("pending");
  assert.equal((await request("/save", { cookies: [] })).status, 400);
  assert.equal((await request("/save", {})).status, 200);
  const complete = await poll("success");
  assert.equal(complete.saved, true);
  assert.equal(connections, 1);
  assert.ok(!JSON.stringify(complete).includes(secrets.cookie));
});

test("browser adapter starts a fresh visible context and only captures after explicit confirmation", async () => {
  const calls = [];
  let location = "https://chatgpt.com/";
  let evaluations = 0;
  let evaluationState = "ready";
  let cookieReads = 0;
  let closed = 0;
  const page = { isClosed: () => false, url: () => location,
    goto: async (url, options) => { calls.push({ url, options }); },
    evaluate: async () => { evaluations++; return { state: evaluationState, ...capturedSession() }; } };
  const context = { newPage: async () => page, cookies: async urls => {
    cookieReads++;
    assert.ok(urls.every(url => new URL(url).origin === "https://chatgpt.com")); return capturedSession().cookies;
  } };
  const browser = { close: async () => { closed++; }, newContext: async options => { calls.push(options); return context; } };
  const load = async () => ({ chromium: { launch: async options => { calls.push(options); return browser; } } });
  const session = await launchWebLoginBrowser({ channel: "chrome", load });
  assert.equal(evaluations, 0);
  assert.deepEqual(calls[0], { channel: "chrome", headless: false, timeout: 20000 });
  assert.deepEqual(calls[1], { acceptDownloads: false });
  assert.equal(calls[2].url, "https://chatgpt.com/");
  assert.equal((await session.capture()).session.accessToken, secrets.token);
  evaluationState = "verification";
  await assert.rejects(session.capture(), /手动完成/);
  evaluationState = "login";
  await assert.rejects(session.capture(), /尚未完成/);
  assert.equal(cookieReads, 1);
  location = "https://auth.openai.com/login";
  await assert.rejects(session.capture(), /返回 ChatGPT/);
  assert.equal(evaluations, 3);
  await session.close();
  assert.equal(closed, 1);
});

test("browser launch failures and missing dependencies never reveal local paths or secrets", async () => {
  await assert.rejects(launchWebLoginBrowser({ channel: "private-profile" }), /请选择/);
  await assert.rejects(launchWebLoginBrowser({ load: async () => { throw new Error(secrets.cookie); } }), error =>
    error instanceof WebLoginError && !error.message.includes(secrets.cookie));
  await assert.rejects(launchWebLoginBrowser({ load: async () => ({ chromium: { launch: async () => { throw new Error(secrets.cookie); } } }) }), error =>
    error instanceof WebLoginError && !error.message.includes(secrets.cookie));
});
