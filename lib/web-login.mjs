import { createHash } from "node:crypto";
import { InputError } from "./manager.mjs";
import { readVault } from "./pool-vault.mjs";
import { acquireAccountLease, changeWithRetry, releaseAccountLease } from "./account-lease.mjs";
import { appendAccountAudit } from "./account-audit.mjs";
import { credentialExpiration, normalizeCredentials } from "./account-credentials.mjs";
import { renewableWebSession } from "./web-session.mjs";
import { createConfiguredWebImageClient } from "./web-image-mode.mjs";
import { launchWebLoginBrowser, WebLoginError } from "./web-login-browser.mjs";

const fingerprint = row => createHash("sha256").update(JSON.stringify(row.credentials || {})).digest("hex");
const ongoing = session => session && ["starting", "pending", "capturing", "saving", "checking"].includes(session.state);

export function createWebLogin(root, options = {}) {
  const { launch = launchWebLoginBrowser, now = Date.now, lifetimeMs = 15 * 60 * 1000,
    check = (row, signal) => createConfiguredWebImageClient(root, options).discover(row, signal), onSaved = async () => {} } = options;
  let current;
  let closed = false;
  function refreshClosed() {
    if (current?.state !== "pending" || !current.browser?.isClosed?.()) return;
    current.state = "cancelled";
    current.message = "登录窗口已关闭，未保存新的会话。可以重新打开独立浏览器。";
    current.controller.abort();
    void dispose(current);
  }
  function view(owner) {
    refreshClosed();
    return current?.owner === owner ? { state: current.state, target: current.label,
      message: current.message, saved: Boolean(current.saved), check: current.check || null,
      poolRefreshed: current.poolRefreshed ?? null } : { state: "idle" };
  }
  async function dispose(session) {
    clearTimeout(session.timer);
    const browser = session.browser;
    session.browser = undefined;
    await browser?.close().catch(() => {});
  }
  async function start(owner, target, channel) {
    if (closed) throw new InputError("管理服务已关闭，请重新打开。", 503);
    refreshClosed();
    if (ongoing(current)) throw new InputError("已有网页登录正在进行，请先完成或取消。", 409);
    const session = { owner, label: target.label, email: target.email, state: "starting", controller: new AbortController(),
      message: "正在打开独立浏览器…" };
    current = session;
    session.timer = setTimeout(() => {
      if (!["starting", "pending", "capturing"].includes(session.state)) return;
      session.state = "expired";
      session.message = "网页登录已超时，未保存会话，请重新开始。";
      session.controller.abort();
      void dispose(session);
    }, lifetimeMs);
    session.timer.unref?.();
    session.work = (async () => {
      try {
        const { rows } = await readVault(root);
        const row = rows.find(item => item.email === target.email);
        if (!row || row.meta?.disabled) throw new WebLoginError("目标账号已移除或暂停，请刷新列表后重试。");
        session.fingerprint = fingerprint(row);
        session.controller.signal.throwIfAborted();
        session.browser = await launch({ channel, signal: session.controller.signal });
        if (session.controller.signal.aborted) return;
        session.state = "pending";
        session.message = "请在独立浏览器登录目标账号并手动完成网页验证，然后回到这里点击「保存会话并检查」。密码和验证码只在官方页面输入。";
      } catch (error) {
        if (!session.controller.signal.aborted) {
          session.state = "failed";
          session.message = error instanceof WebLoginError ? error.message : "无法启动网页登录，请重试。";
        }
      } finally {
        if (session.state !== "pending") await dispose(session);
      }
    })();
    return view(owner);
  }
  async function save(owner) {
    if (closed) throw new InputError("管理服务已关闭，请重新打开。", 503);
    if (current?.owner !== owner || current.state !== "pending") throw new InputError("请先打开属于当前页面的网页登录窗口。", 409);
    const session = current;
    session.state = "capturing";
    session.message = "正在核对网页登录账号…";
    session.work = (async () => {
      try {
        const captured = await session.browser.capture();
        session.controller.signal.throwIfAborted();
        const email = captured.session?.user?.email?.trim().toLowerCase();
        if (email !== session.email) throw new WebLoginError("网页登录邮箱与所选账号不一致，未保存。请在独立浏览器切换到目标账号后重试。");
        let credentials;
        try {
          credentials = normalizeCredentials({ webAccessToken: captured.session.accessToken,
            webExpiresAt: captured.session.expires,
            ...(captured.session.account?.id === undefined ? {} : { webAccountId: captured.session.account.id }),
            webSession: { cookies: captured.cookies, userAgent: captured.userAgent } });
        } catch { throw new WebLoginError("网页登录资料不完整，未保存。请完成登录后重试。"); }
        if (!credentials.webAccessToken || !Number.isFinite(Date.parse(credentials.webExpiresAt)) || credentialExpiration({ accessToken: credentials.webAccessToken,
          expiresAt: credentials.webExpiresAt }) <= now() || !renewableWebSession(credentials, now())) {
          throw new WebLoginError("网页登录已失效或缺少有效会话 Cookie，未保存。请重新登录后重试。");
        }
        session.controller.signal.throwIfAborted();
        session.state = "saving";
        clearTimeout(session.timer);
        const lease = await acquireAccountLease(root, session.controller.signal, 5000);
        if (!lease.acquired) throw new WebLoginError("账号库正在维护，未保存会话，请稍后重试。");
        let savedRow;
        try {
          await changeWithRetry(root, rows => {
            session.controller.signal.throwIfAborted();
            const row = rows.find(item => item.email === session.email);
            if (!row || row.meta?.disabled || fingerprint(row) !== session.fingerprint) {
              throw new WebLoginError("目标账号已变更，未覆盖现有资料。请刷新列表后重新开始。");
            }
            const next = { ...row.credentials };
            for (const field of ["webAccessToken", "webExpiresAt", "webAccountId", "webSession", "sessionToken"]) delete next[field];
            row.credentials = { ...next, ...credentials };
            if (row.maintenance?.credentialSource === "web") {
              const authorization = row.maintenance.authorization;
              if (authorization && typeof authorization === "object" && !Array.isArray(authorization)) row.maintenance = { ...authorization };
              else delete row.maintenance;
            }
            savedRow = { ...row, credentials: { ...row.credentials } };
            return { changed: 1 };
          }, session.controller.signal);
          session.saved = true;
        } finally { await releaseAccountLease(root, lease.nonce); }
        await dispose(session);
        session.state = "checking";
        session.message = "网页会话已加密保存，正在重新检查网页身份和绘图模型…";
        let auditFailed = false;
        try { await appendAccountAudit({ action: "web-login", actor: "user", details: { updated: 1 } }, { root }); }
        catch { auditFailed = true; }
        let timeout;
        const checkController = new AbortController();
        try {
          const [webResult, poolResult] = await Promise.race([Promise.allSettled([
            Promise.resolve().then(() => check(savedRow, checkController.signal)), Promise.resolve().then(onSaved),
          ]), new Promise((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error("check timed out")), 30000);
            timeout.unref?.();
          })]);
          session.check = { ok: webResult.status === "fulfilled" };
          session.poolRefreshed = poolResult.status === "fulfilled" &&
            (!poolResult.value || poolResult.value.state === "synced" && poolResult.value.check?.ok !== false);
          session.message = session.check.ok ? "网页会话已保存，网页身份和绘图模型检查通过。请回到 Magpie Image 实际生成图片。" :
            "网页会话已保存，但网页绘图检查未通过。请在供应商状态重新检查；若仍要求网页验证，需要再次在官方页面处理。";
          if (!session.poolRefreshed) session.message += " 号池连接未刷新成功，请在供应商状态点击「重新接入并检查模型」。";
        } catch {
          session.check = { ok: false };
          session.message = "网页会话已保存，但网页绘图检查未通过。请在供应商状态重新检查；若仍要求网页验证，需要再次在官方页面处理。";
        } finally { clearTimeout(timeout); checkController.abort(); }
        if (auditFailed) session.message += " 操作记录写入失败，请检查本地目录权限。";
        session.state = "success";
      } catch (error) {
        if (session.controller.signal.aborted) return;
        if (session.saved) {
          await dispose(session);
          session.state = "success";
          session.message = "网页会话已保存，后续检查未完成，请在供应商状态重新检查。";
        } else if (session.state === "capturing") {
          session.state = "pending";
          session.message = error instanceof WebLoginError ? error.message : "无法读取官方网页会话，请检查登录状态后重试。";
        } else {
          session.state = "failed";
          session.message = error instanceof WebLoginError ? error.message : "无法保存网页会话，请检查本地目录权限后重试。";
          await dispose(session);
        }
      }
    })();
    return view(owner);
  }
  async function cancel(owner) {
    if (current?.owner === owner && ["starting", "pending", "capturing"].includes(current.state)) {
      const session = current;
      session.state = "cancelled";
      session.message = "网页登录已取消，未保存新的会话。";
      session.controller.abort();
      await dispose(session);
      await session.work;
    }
    return view(owner);
  }
  async function close() {
    closed = true;
    if (!current) return;
    await cancel(current.owner);
    await current.work;
    await dispose(current);
  }
  return { start, save, cancel, status: view, close };
}
