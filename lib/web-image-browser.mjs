import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { launchWebLoginBrowser } from "./web-login-browser.mjs";
import { normalizeWebSession } from "./web-session.mjs";
import { webImagePrompt } from "./web-image-models.mjs";
import { webImageReference } from "./web-image-reference.mjs";
import { boundedBytes } from "./response-protocol.mjs";
import { ProviderError, providerLimits } from "./provider-config.mjs";

const origin = "https://chatgpt.com";
const composerSelector = '#prompt-textarea[contenteditable="true"], textarea#prompt-textarea';
const sendSelector = 'button[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="发送提示"]';
const downloadSelector = 'button[aria-label*="Download" i], button[aria-label*="下载"]';
const keyFor = row => createHash("sha256").update(JSON.stringify([row.email, row.credentials])).digest("hex");
const failure = (message, status = 503, code = "web_image_browser_unavailable") => new ProviderError(message, status, code);

export function createBrowserWebImageClient({ launch = launchWebLoginBrowser,
  channel = process.platform === "win32" ? "msedge" : "chrome", now = Date.now, pollMs = 500 } = {}) {
  const blocked = new Map();
  const verificationError = row => blocked.get(row.email)?.key === keyFor(row) ? blocked.get(row.email).error : undefined;

  function pause(row) {
    const error = failure("网页绘图需要手动验证。请在管理页重新网页登录、保存会话，再点击「重新接入并检查模型」；浏览器模式不会代做验证码。", 403, "web_verification_required");
    if (blocked.size >= 1000 && !blocked.has(row.email)) blocked.delete(blocked.keys().next().value);
    blocked.set(row.email, { key: keyFor(row), error });
    return error;
  }

  async function checkPage(page, row) {
    if (new URL(page.url()).origin !== origin) throw failure("网页登录已失效，请重新网页登录并保存会话。", 401, "web_session_expired");
    const state = await page.evaluate(() => {
      const visible = element => !!element && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
      const challenge = /just a moment|verify you are human|checking your browser|security verification|验证您是真人|安全验证|请完成验证/i.test(document.title) ||
        [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="arkoselabs"]')].some(visible);
      const assistant = [...document.querySelectorAll('[data-message-author-role="assistant"]')].at(-1)?.innerText || "";
      return { challenge, limited: /you.ve reached.{0,80}(?:limit|image)|image generation limit|已达到.{0,30}(?:上限|限额)|图片生成.{0,20}限额/i.test(assistant) };
    });
    if (state.challenge) throw pause(row);
    if (state.limited) throw failure("网页提示绘图额度不足，请稍后再试；本次提交不会自动重发。", 429, "web_image_rate_limited");
  }

  async function withBrowser(row, signal, operation) {
    signal.throwIfAborted();
    const paused = verificationError(row);
    if (paused) throw paused;
    if (!row.credentials?.webSession) throw failure("浏览器绘图需要完整网页会话，请在管理页重新网页登录并保存。", 401, "web_session_expired");
    let session;
    try { session = normalizeWebSession(row.credentials.webSession); }
    catch { throw failure("网页浏览器会话无效，请重新网页登录并保存。", 401, "web_session_expired"); }
    let browser;
    let closing;
    const close = () => {
      if (!browser) return;
      closing ??= Promise.race([Promise.resolve().then(() => browser.close()).catch(error => {
        if (!signal.aborted) throw error;
      }), delay(1000, undefined, { ref: false })]);
      return closing;
    };
    let expired = false;
    let rejectAbort;
    const aborted = new Promise((resolve, reject) => { rejectAbort = reject; });
    const abort = () => { expired = true; rejectAbort(signal.reason); void close(); };
    signal.addEventListener("abort", abort, { once: true });
    const work = (async () => {
      browser = await launch({ channel, session, acceptDownloads: true, signal });
      if (expired || signal.aborted) {
        await close();
        signal.throwIfAborted();
      }
      const { page } = browser;
      page.setDefaultTimeout(2000);
      await checkPage(page, row);
      let captured;
      try { captured = await browser.capture(); }
      catch (error) {
        if (error.code === "verification_required") throw pause(row);
        if (error.code === "login_required") throw failure("网页登录已失效，请重新网页登录并保存会话。", 401, "web_session_expired");
        throw error;
      }
      if (captured?.session?.user?.email?.trim().toLowerCase() !== row.email.trim().toLowerCase()) {
        throw failure("浏览器会话账号与所选账号不一致，请重新网页登录并保存正确会话。", 401, "web_session_expired");
      }
      for (;;) {
        signal.throwIfAborted();
        await checkPage(page, row);
        if (await page.locator('[data-message-author-role="assistant"]').count()) {
          throw failure("未找到新的网页会话输入框，可能是页面尚未就绪或布局已变化；没有提交绘图请求。", 503, "web_image_capability_unavailable");
        }
        if (await page.locator(composerSelector).first().isVisible()) break;
        await delay(pollMs, undefined, { signal });
      }
      signal.throwIfAborted();
      return operation(page);
    })();
    let operationFailed = false;
    try { return await Promise.race([work, aborted]); }
    catch (error) { operationFailed = true; throw error; }
    finally {
      expired = true;
      signal.removeEventListener("abort", abort);
      try { await close(); }
      catch (error) { if (!operationFailed) throw error; }
    }
  }

  async function attach(page, row, inputs, signal) {
    const completed = new Set();
    let uploadFailed = false;
    const response = result => {
      const url = new URL(result.url());
      if (url.origin !== origin || !/^\/backend-api\/files\/[A-Za-z0-9_-]+\/uploaded$/.test(url.pathname) || result.request().method() !== "POST") return;
      if (!result.ok()) { uploadFailed = true; return; }
      completed.add(url.pathname);
    };
    page.on("response", response);
    try {
      signal.throwIfAborted();
      await page.locator('input[type="file"]').first().setInputFiles(inputs.map(input =>
        ({ name: input.name, mimeType: input.mimeType, buffer: input.bytes })));
      while (true) {
        signal.throwIfAborted();
        await checkPage(page, row);
        if (uploadFailed) throw failure("参考图上传失败；没有提交绘图请求。", 502, "web_image_upload_failed");
        if (completed.size >= inputs.length) break;
        await delay(pollMs, undefined, { signal });
      }
    } finally { page.off("response", response); }
  }

  return {
    verificationError,
    resetVerification() { blocked.clear(); },
    async discover(row, signal) {
      const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(providerLimits.catalogTimeoutMs)]);
      try { return await withBrowser(row, deadline, async () => ({ model: "auto" })); }
      catch (error) {
        if (deadline.aborted) throw deadline.reason;
        if (error instanceof ProviderError) throw error;
        throw failure("浏览器绘图未就绪。请检查浏览器安装、依赖与网页登录状态后重试。");
      }
    },
    async generate(row, capability, body, signal) {
      const prompt = webImagePrompt(body);
      if ((body.images || []).length > 10) throw failure("网页图片编辑每次最多支持 10 张参考图。", 400, "invalid_web_reference");
      const inputs = (body.images || []).map(webImageReference);
      const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(providerLimits.requestTimeoutMs)]);
      let submitted = false;
      try {
        return await withBrowser(row, deadline, async page => {
          if (inputs.length) await attach(page, row, inputs, deadline);
          await page.locator(composerSelector).first().fill(`请生成图片，不要仅用文字回答：\n\n${prompt}`);
          const send = page.locator(sendSelector).first();
          await send.waitFor({ state: "visible" });
          while (!await send.isEnabled()) {
            await checkPage(page, row);
            await delay(pollMs, undefined, { signal: deadline });
          }
          await checkPage(page, row);
          deadline.throwIfAborted();
          submitted = true;
          await send.click({ noWaitAfter: true });
          for (;;) {
            deadline.throwIfAborted();
            await checkPage(page, row);
            const assistant = page.locator('[data-message-author-role="assistant"]').last();
            const download = assistant.locator(downloadSelector).first();
            if (await assistant.locator("img").count()) await assistant.locator("img").first().hover();
            if (await assistant.locator("img").count() && await download.isVisible() && await download.isEnabled()) {
              const pending = page.waitForEvent("download", { timeout: 20000 });
              const clicked = download.click();
              const [result] = await Promise.all([pending, clicked]);
              const downloadPath = await result.path();
              if (!downloadPath) throw failure("网页图片下载失败；不会重新生成，请在浏览器会话历史中查看结果。", 502, "web_image_download_failed");
              const stream = createReadStream(downloadPath);
              const bytes = await boundedBytes(Readable.toWeb(stream), Math.floor((providerLimits.responseBytes - 1024) / 4) * 3, deadline);
              if (!bytes.length) throw failure("网页图片下载为空；不会重新生成。", 502, "web_image_download_failed");
              return Response.json({ created: Math.floor(now() / 1000), data: [{ b64_json: bytes.toString("base64") }] });
            }
            await delay(pollMs, undefined, { signal: deadline });
          }
        });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const result = error instanceof ProviderError ? error : failure(submitted ?
          "网页请求可能已提交，但未能读取图片。请在网页历史中查看结果；不会自动重新生成。" :
          "浏览器绘图未就绪。请检查浏览器与网页登录状态后重试。", 503,
        submitted ? "web_image_result_uncertain" : "web_image_browser_unavailable");
        if (!submitted && [401, 403, 429].includes(result.status)) result.safeToFailover = true;
        throw result;
      }
    },
  };
}
