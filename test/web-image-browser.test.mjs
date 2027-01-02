import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBrowserWebImageClient } from "../lib/web-image-browser.mjs";
import { launchWebLoginBrowser, WebLoginError } from "../lib/web-login-browser.mjs";
import { providerLimits } from "../lib/provider-config.mjs";
import { imageResponse } from "../lib/image-protocol.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XuzsAAAAASUVORK5CYII=", "base64");
const account = (email = "browser@example.org") => ({ email, credentials: { webSession: JSON.stringify({
  userAgent: "Original browser/1.0", cookies: [{ name: "oai-did", value: "test-device", domain: "chatgpt.com", path: "/", expires: -1, secure: true }],
}) } });

function fixture(options = {}) {
  const state = { launches: 0, closes: 0, sends: 0, downloads: 0, composerChecks: 0, uploads: [], prompts: [], ...options };
  const listeners = new Map();
  function locator(selector, parent = "") {
    const scope = parent + " " + selector;
    const result = {
      first: () => result, last: () => result,
      locator: child => locator(child, scope),
      count: async () => selector === "img" ? Number(state.sends > 0) : scope.includes("message-author") ? state.sends + Number(!!state.previousAssistant) : 1,
      isVisible: async () => {
        if (scope.includes("prompt-textarea")) state.composerChecks++;
        return scope.includes("Download") ? state.sends > 0 && !state.noDownload : !state.noComposer;
      },
      isEnabled: async () => !state.disabled,
      waitFor: async () => {},
      fill: async text => { state.prompts.push(text); },
      setInputFiles: async files => {
        state.uploads.push(files);
        if (state.pendingUpload) return;
        for (let index = 0; index < files.length; index++) listeners.get("response")?.({
          url: () => `https://chatgpt.com/backend-api/files/test-${index}/uploaded`,
          request: () => ({ method: () => "POST" }), ok: () => !state.failedUpload,
        });
      },
      hover: async () => {},
      click: async () => {
        if (scope.includes("send-button")) {
          state.sends++;
          if (state.sendError) throw new Error("private-send-diagnostic");
        } else state.downloads++;
      },
    };
    return result;
  }
  let downloadDirectory;
  const page = { url: () => state.url || "https://chatgpt.com/", setDefaultTimeout() {}, locator,
    on: (name, listener) => { listeners.set(name, listener); }, off: name => { listeners.delete(name); },
    evaluate: async () => ({ challenge: state.challenge, limited: state.limited }),
    waitForEvent: async () => ({ path: async () => {
      if (state.noStream) return null;
      downloadDirectory ??= mkdtempSync(join(tmpdir(), "magpie-download-test-"));
      const downloadPath = join(downloadDirectory, "generated.png");
      const stream = createWriteStream(downloadPath);
      stream.end(state.bytes || png);
      await new Promise((resolve, reject) => { stream.once("finish", resolve); stream.once("error", reject); });
      return downloadPath;
    } }),
  };
  const browser = { page, close: async () => {
    state.closes++;
    if (downloadDirectory) rmSync(downloadDirectory, { recursive: true, force: true });
  }, capture: async () => {
    if (state.captureError) throw state.captureError;
    return { session: { user: { email: state.email || "browser@example.org" } } };
  } };
  const launch = async args => { state.launches++; state.launchArgs = args; return browser; };
  return { state, browser, client: createBrowserWebImageClient({ launch, pollMs: 1 }) };
}

test("browser mode submits one normal-page prompt and downloads exactly once", async () => {
  const { client, state } = fixture();
  const response = await client.generate(account(), {}, { prompt: "a magpie", size: "1024x1024" });
  assert.equal((await response.json()).data[0].b64_json, png.toString("base64"));
  assert.equal(state.sends, 1);
  assert.equal(state.downloads, 1);
  assert.equal(state.closes, 1);
  assert.match(state.prompts[0], /a magpie/);
  assert.match(state.prompts[0], /1024x1024/);
  assert.equal(state.launchArgs.acceptDownloads, true);
  assert.equal(JSON.parse(state.launchArgs.session).userAgent, "Original browser/1.0");
});

test("browser discovery checks the selected account but never submits", async () => {
  const { client, state } = fixture();
  assert.deepEqual(await client.discover(account()), { model: "auto" });
  assert.equal(state.sends, 0);
  assert.equal(state.closes, 1);
});

test("discovery and generation wait for a delayed composer before proceeding", async () => {
  for (const generation of [false, true]) {
    const { client, state } = fixture({ noComposer: true });
    const work = generation ? client.generate(account(), {}, { prompt: "magpie" }) : client.discover(account());
    while (!state.composerChecks) await delay(1);
    assert.equal(state.closes, 0);
    assert.equal(state.sends, 0);
    assert.equal(state.prompts.length, 0);
    state.noComposer = false;
    const result = await work;
    if (generation) assert.equal((await result.json()).data[0].b64_json, png.toString("base64"));
    else assert.deepEqual(result, { model: "auto" });
    assert.ok(state.composerChecks >= 2);
    assert.equal(state.sends, Number(generation));
    assert.equal(state.closes, 1);
  }
});

test("verification during composer readiness pauses without submitting", async () => {
  const { client, state } = fixture({ noComposer: true });
  const row = account();
  const work = client.generate(row, {}, { prompt: "magpie" });
  while (!state.composerChecks) await delay(1);
  state.challenge = true;
  await assert.rejects(work, { code: "web_verification_required", safeToFailover: true });
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  assert.equal(state.launches, 1);
  assert.equal(state.closes, 1);
  assert.equal(state.sends, 0);
  assert.equal(state.prompts.length, 0);
});

test("cancellation during composer readiness closes without submitting", async () => {
  for (const generation of [false, true]) {
    const { client, state } = fixture({ noComposer: true });
    const controller = new AbortController();
    const work = generation ? client.generate(account(), {}, { prompt: "magpie" }, controller.signal) : client.discover(account(), controller.signal);
    while (!state.composerChecks) await delay(1);
    controller.abort(new Error("cancel composer readiness"));
    await assert.rejects(work, error => error === controller.signal.reason);
    state.noComposer = false;
    await delay(1);
    assert.equal(state.closes, 1);
    assert.equal(state.sends, 0);
    assert.equal(state.prompts.length, 0);
  }
});

test("composer readiness uses the existing discovery and generation deadlines", async context => {
  for (const generation of [false, true]) {
    const deadline = new AbortController();
    const timeout = context.mock.method(AbortSignal, "timeout", milliseconds => {
      assert.equal(milliseconds, generation ? providerLimits.requestTimeoutMs : providerLimits.catalogTimeoutMs);
      return deadline.signal;
    });
    const { client, state } = fixture({ noComposer: true });
    const work = generation ? client.generate(account(), {}, { prompt: "magpie" }) : client.discover(account());
    while (!state.composerChecks) await delay(1);
    deadline.abort(new DOMException("composer deadline", "TimeoutError"));
    await assert.rejects(work, generation ? error => error.code === "web_image_browser_unavailable" && !error.safeToFailover : { name: "TimeoutError" });
    state.noComposer = false;
    await delay(1);
    assert.equal(state.closes, 1);
    assert.equal(state.sends, 0);
    assert.equal(state.prompts.length, 0);
    timeout.mock.restore();
  }
});

test("composer readiness rejects an existing conversation without submitting", async () => {
  const { client, state } = fixture({ previousAssistant: true });
  await assert.rejects(client.generate(account(), {}, { prompt: "magpie" }), { code: "web_image_capability_unavailable" });
  assert.equal(state.closes, 1);
  assert.equal(state.sends, 0);
  assert.equal(state.prompts.length, 0);
});

test("browser cleanup errors do not disappear during normal discovery", async () => {
  const failure = new Error("browser cleanup failed");
  const { client, browser, state } = fixture();
  const close = browser.close;
  browser.close = async () => { await close(); throw failure; };
  await assert.rejects(client.discover(account()), error =>
    error.code === "web_image_browser_unavailable" && !String(error).includes("browser cleanup failed"));
  assert.equal(state.sends, 0);
  assert.equal(state.closes, 1);
});

test("browser cleanup failure preserves the verification error and pause", async () => {
  const { client, browser, state } = fixture({ challenge: true });
  const close = browser.close;
  browser.close = async () => { await close(); throw new Error("private cleanup diagnostic"); };
  const row = account();
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  assert.equal(state.launches, 1);
  assert.equal(state.closes, 1);
  assert.equal(state.sends, 0);
});

test("browser discovery sanitizes setup failures and preserves cancellation", async () => {
  const client = createBrowserWebImageClient({ launch: async () => { throw new WebLoginError("private launch diagnostic"); } });
  await assert.rejects(client.discover(account()), error =>
    error.code === "web_image_browser_unavailable" && !String(error).includes("private launch"));
  const controller = new AbortController();
  controller.abort(new Error("cancel discovery"));
  await assert.rejects(client.discover(account(), controller.signal), /cancel discovery/);
});

test("browser download limit leaves room for base64 and response metadata", async () => {
  const maxBytes = Math.floor((providerLimits.responseBytes - 1024) / 4) * 3;
  const bytes = Buffer.alloc(maxBytes);
  png.copy(bytes);
  const allowed = fixture({ bytes });
  const response = await allowed.client.generate(account(), {}, { prompt: "magpie" });
  const normalized = await imageResponse(response, { format: "b64_json", outputFormat: "png" });
  assert.equal(normalized.status, 200);
  const rejected = fixture({ bytes: Buffer.alloc(maxBytes + 1) });
  await assert.rejects(rejected.client.generate(account(), {}, { prompt: "magpie" }),
    error => error.code === "body_too_large" && !error.safeToFailover);
  assert.equal(rejected.state.sends, 1);
  assert.equal(rejected.state.downloads, 1);
  assert.equal(rejected.state.closes, 1);
});

test("a challenge pauses only its account until explicit reset or changed credentials", async () => {
  const { client, state } = fixture({ challenge: true });
  const row = account();
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  state.challenge = false;
  await assert.rejects(client.discover(row), { code: "web_verification_required" });
  assert.equal(state.launches, 1);
  assert.equal(client.verificationError(account("other@example.org")), undefined);
  const changed = structuredClone(row);
  changed.credentials.webSession = changed.credentials.webSession.replace("test-device", "new-device");
  assert.deepEqual(await client.discover(changed), { model: "auto" });
  client.resetVerification();
  assert.deepEqual(await client.discover(row), { model: "auto" });
  assert.equal(state.sends, 0);
});

test("session capture verification is paused rather than hammered", async () => {
  const { client, state } = fixture({ captureError: new WebLoginError("manual", "verification_required") });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(client.generate(account(), {}, { prompt: "magpie" }), error =>
      error.code === "web_verification_required" && error.safeToFailover === true);
  }
  assert.equal(state.launches, 1);
  assert.equal(state.sends, 0);
});

test("missing browser session never launches and mismatched account never submits", async () => {
  const { client, state } = fixture({ email: "wrong@example.org" });
  await assert.rejects(client.generate({ email: "browser@example.org", credentials: {} }, {}, { prompt: "magpie" }),
    error => error.code === "web_session_expired" && error.safeToFailover === true);
  assert.equal(state.launches, 0);
  await assert.rejects(client.generate(account(), {}, { prompt: "magpie" }),
    error => error.code === "web_session_expired" && error.safeToFailover === true);
  assert.equal(state.sends, 0);
  assert.equal(state.closes, 1);
});

test("uncertain send failure is sanitized and never safe to replay", async () => {
  const { client, state } = fixture({ sendError: true });
  await assert.rejects(client.generate(account(), {}, { prompt: "magpie" }), error =>
    error.code === "web_image_result_uncertain" && !error.safeToFailover && !String(error).includes("private-send"));
  assert.equal(state.sends, 1);
  assert.equal(state.closes, 1);
});

test("a failed download does not resubmit or permit account failover", async () => {
  const { client, state } = fixture({ noStream: true });
  await assert.rejects(client.generate(account(), {}, { prompt: "magpie" }), error =>
    error.code === "web_image_download_failed" && !error.safeToFailover);
  assert.equal(state.sends, 1);
  assert.equal(state.downloads, 1);
});

test("reference images are attached before a single submission; malformed input never launches", async () => {
  const { client, state } = fixture();
  await assert.rejects(client.generate(account(), {}, { prompt: "magpie", images: [{ image_url: "https://untrusted.invalid/image" }] }),
    { code: "invalid_web_reference" });
  assert.equal(state.launches, 0);
  await client.generate(account(), {}, { prompt: "magpie", images: [{ image_url: `data:image/png;base64,${png.toString("base64")}` }] });
  assert.deepEqual(state.uploads[0][0].buffer, png);
  assert.equal(state.uploads[0][0].mimeType, "image/png");
  assert.equal(state.sends, 1);
});

test("failed or pending reference uploads never submit a prompt", async () => {
  const images = [{ image_url: `data:image/png;base64,${png.toString("base64")}` }];
  const failed = fixture({ failedUpload: true });
  await assert.rejects(failed.client.generate(account(), {}, { prompt: "edit", images }), { code: "web_image_upload_failed" });
  assert.equal(failed.state.sends, 0);
  const pending = fixture({ pendingUpload: true });
  const controller = new AbortController();
  const work = pending.client.generate(account(), {}, { prompt: "edit", images }, controller.signal);
  while (!pending.state.uploads.length) await delay(1);
  controller.abort(new Error("cancel upload"));
  await assert.rejects(work, /cancel upload/);
  assert.equal(pending.state.sends, 0);
});

test("a verification challenge during reference upload pauses before any submission", async () => {
  const { client, state } = fixture({ pendingUpload: true });
  const work = client.generate(account(), {}, { prompt: "edit", images: [{ image_url: `data:image/png;base64,${png.toString("base64")}` }] });
  while (!state.uploads.length) await delay(1);
  state.challenge = true;
  await assert.rejects(work, { code: "web_verification_required", safeToFailover: true });
  await assert.rejects(client.discover(account()), { code: "web_verification_required" });
  assert.equal(state.launches, 1);
  assert.equal(state.sends, 0);
});

test("a verification challenge after sending never permits replay", async () => {
  const { client, state } = fixture({ noDownload: true });
  const work = client.generate(account(), {}, { prompt: "magpie" });
  while (!state.sends) await delay(1);
  state.challenge = true;
  await assert.rejects(work, error => error.code === "web_verification_required" && !error.safeToFailover);
  await assert.rejects(client.discover(account()), { code: "web_verification_required" });
  assert.equal(state.launches, 1);
  assert.equal(state.sends, 1);
});

test("discovery and generation enforce their own deadlines without a caller signal", async context => {
  for (const generation of [false, true]) {
    const deadline = new AbortController();
    const timeout = context.mock.method(AbortSignal, "timeout", milliseconds => {
      assert.equal(milliseconds, generation ? 300000 : 15000);
      return deadline.signal;
    });
    const { client, browser, state } = fixture({ noDownload: true });
    if (!generation) browser.capture = () => new Promise(() => {});
    const work = generation ? client.generate(account(), {}, { prompt: "magpie" }) : client.discover(account());
    if (generation) while (!state.sends) await delay(1);
    else await delay(1);
    deadline.abort(new DOMException("test deadline", "TimeoutError"));
    await assert.rejects(work, generation ? { code: "web_image_result_uncertain" } : { name: "TimeoutError" });
    assert.equal(state.closes, 1);
    assert.equal(state.sends, Number(generation));
    timeout.mock.restore();
  }
});

test("pre-aborted calls never launch; cancellation closes a late browser", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const { client, state } = fixture();
  await assert.rejects(client.discover(account(), controller.signal), /cancelled/);
  assert.equal(state.launches, 0);
  let release;
  const late = createBrowserWebImageClient({ launch: () => new Promise(resolve => { release = resolve; }) });
  const pending = new AbortController();
  const work = late.discover(account(), pending.signal);
  pending.abort(new Error("late cancellation"));
  await assert.rejects(work, /late cancellation/);
  release({ close: async () => { state.closes++; } });
  await delay(1);
  assert.equal(state.closes, 1);
});

test("cancellation after submission stops polling without another send", async () => {
  const { client, state } = fixture({ noDownload: true });
  const controller = new AbortController();
  const work = client.generate(account(), {}, { prompt: "magpie" }, controller.signal);
  while (!state.sends) await delay(1);
  controller.abort(new Error("stop now"));
  await assert.rejects(work, /stop now/);
  assert.equal(state.sends, 1);
  assert.ok(state.closes >= 1);
});

test("login browser restores only validated session cookies and supports scoped downloads", async () => {
  const row = account();
  let contextOptions, cookies;
  const page = { goto: async () => {} };
  const engine = { chromium: { launch: async options => {
    assert.equal(options.headless, false);
    return { close: async () => {}, newContext: async options => {
      contextOptions = options;
      return { addCookies: async value => { cookies = value; }, newPage: async () => page };
    } };
  } } };
  const browser = await launchWebLoginBrowser({ load: async () => engine, session: row.credentials.webSession, acceptDownloads: true });
  assert.deepEqual(contextOptions, { userAgent: "Original browser/1.0", acceptDownloads: true });
  assert.equal(cookies[0].domain, "chatgpt.com");
  assert.equal(browser.page, page);
  await browser.close();
  await assert.rejects(launchWebLoginBrowser({ load: async () => engine,
    session: row.credentials.webSession.replace("chatgpt.com", "untrusted.invalid") }), WebLoginError);
});
