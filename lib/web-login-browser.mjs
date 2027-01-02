import { normalizeWebSession } from "./web-session.mjs";

export class WebLoginError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export async function launchWebLoginBrowser({ channel = process.platform === "win32" ? "msedge" : "chrome",
  signal, load = () => import("playwright-core"), session, acceptDownloads = false } = {}) {
  if (!["chrome", "msedge"].includes(channel)) throw new WebLoginError("请选择 Chrome 或 Microsoft Edge。");
  let engine;
  try { engine = (await load()).chromium; }
  catch { throw new WebLoginError("缺少网页登录组件，请重新安装或更新本插件后重试。"); }
  let browser;
  const abort = () => { void browser?.close().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    browser = await engine.launch({ channel, headless: false, timeout: 20000 });
    signal?.addEventListener("abort", abort, { once: true });
    signal?.throwIfAborted();
    const restored = session ? JSON.parse(normalizeWebSession(session)) : undefined;
    const context = await browser.newContext({ acceptDownloads,
      ...(restored ? { userAgent: restored.userAgent } : {}) });
    if (restored) await context.addCookies(restored.cookies);
    const page = await context.newPage();
    await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 30000 });
    return {
      page,
      close() { signal?.removeEventListener("abort", abort); return browser.close(); },
      isClosed: () => !browser.isConnected() || page.isClosed(),
      async capture() {
        if (page.isClosed()) throw new WebLoginError("登录窗口已关闭，请重新打开。");
        if (new URL(page.url()).origin !== "https://chatgpt.com") {
          throw new WebLoginError("请完成官方登录并返回 ChatGPT 页面后，再保存会话。");
        }
        const result = await page.evaluate(async () => {
          if (location.origin !== "https://chatgpt.com") return { state: "login" };
          const response = await fetch("/api/auth/session", { credentials: "same-origin", redirect: "error",
            cache: "no-store", signal: AbortSignal.timeout(15000), headers: { Accept: "application/json" } });
          if (response.status === 403 || response.headers.get("cf-mitigated") === "challenge" ||
            response.headers.get("content-type")?.includes("text/html")) return { state: "verification" };
          if (!response.ok) return { state: "login" };
          const text = await response.text();
          if (text.length > 131072) return { state: "login" };
          return { state: "ready", session: JSON.parse(text), userAgent: navigator.userAgent };
        });
        if (new URL(page.url()).origin !== "https://chatgpt.com") throw new WebLoginError("页面已离开 ChatGPT，请返回后重新保存。");
        if (result.state === "verification") throw new WebLoginError("网页仍要求安全验证，请在独立浏览器中手动完成，再点击保存。", "verification_required");
        if (result.state !== "ready") throw new WebLoginError("网页登录尚未完成，请完成登录后再点击保存。", "login_required");
        return { ...result, cookies: await context.cookies(["https://chatgpt.com/", "https://chatgpt.com/api/auth/session",
          "https://chatgpt.com/backend-api/me"]) };
      },
    };
  } catch {
    signal?.removeEventListener("abort", abort);
    await browser?.close().catch(() => {});
    throw new WebLoginError("无法打开独立登录窗口，请确认已安装所选浏览器并能访问 ChatGPT，再重试。");
  }
}
