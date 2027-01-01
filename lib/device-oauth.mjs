import { setTimeout as wait } from "node:timers/promises";
import { normalizeCredentials } from "./account-credentials.mjs";
import { normalizeAccountMeta } from "./account-meta.mjs";
import { appendAccountAudit } from "./account-audit.mjs";
import { acquireAccountLease, changeWithRetry, releaseAccountLease } from "./account-lease.mjs";
import { validEmail } from "./import-format.mjs";
import { MAX_RECORDS, readVault } from "./pool-vault.mjs";
import { accountEligibility } from "./pool-runtime.mjs";
import { boundedText } from "./response-protocol.mjs";
import { maintenanceDefaults } from "./account-maintenance.mjs";
import { poolMarker, providerName } from "./provider-config.mjs";

const origin = "https://auth.openai.com";
const verificationURL = `${origin}/codex/device`;
const tokenURL = `${origin}/oauth/token`;
const userCodeURL = `${origin}/api/accounts/deviceauth/usercode`;
const pollURL = `${origin}/api/accounts/deviceauth/token`;
class OAuthFailure extends Error {}

function claims(token) {
  try {
    const value = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function authorizedAccount(tokens, now) {
  if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token.trim()) throw new OAuthFailure("官方授权未返回访问令牌，请重新登录。");
  const access = claims(tokens.access_token);
  const identity = claims(tokens.id_token || "");
  const email = identity.email || access.email || access["https://api.openai.com/profile"]?.email;
  if (typeof email !== "string" || !validEmail(email.trim()) || identity.email_verified === false) throw new OAuthFailure("无法确认官方授权账号的邮箱，未保存任何令牌，请重新登录。");
  const accessEmail = access.email || access["https://api.openai.com/profile"]?.email;
  if (accessEmail && (typeof accessEmail !== "string" || accessEmail.trim().toLowerCase() !== email.trim().toLowerCase())) throw new OAuthFailure("授权结果的账号身份不一致，未保存任何令牌，请重新登录。");
  const accessId = access["https://api.openai.com/auth"]?.chatgpt_account_id;
  const identityId = identity["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (accessId && identityId && accessId !== identityId) throw new OAuthFailure("授权结果的账号身份不一致，未保存任何令牌，请重新登录。");
  const expiry = [];
  if (Number.isFinite(tokens.expires_in) && tokens.expires_in > 0) expiry.push(now + tokens.expires_in * 1000);
  if (Number.isFinite(access.exp)) expiry.push(access.exp * 1000);
  if (!expiry.length || Math.min(...expiry) <= now) throw new OAuthFailure("官方授权未返回有效的令牌期限，请重新登录。");
  const fields = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    idToken: tokens.id_token, accountId: accessId || identityId, expiresAt: new Date(Math.min(...expiry)).toISOString() };
  const credentials = normalizeCredentials(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
  if (!credentials.accessToken) throw new OAuthFailure("官方返回的令牌格式无效，请重新登录。");
  return { email: email.trim().toLowerCase(), credentials };
}

export function createDeviceOAuth(root, { fetcher = globalThis.fetch, now = Date.now, sleep = wait,
  lifetimeMs = 15 * 60 * 1000, requestTimeoutMs = 20000 } = {}) {
  let active;

  async function request(url, body, signal, form = false) {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
    combined.throwIfAborted();
    const response = await fetcher(url, { method: "POST", redirect: "error", cache: "no-store", signal: combined,
      headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", Accept: "application/json" },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body) });
    const text = await boundedText(response.body, 128 * 1024, combined);
    combined.throwIfAborted();
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    return { status: response.status, ok: response.ok, data };
  }

  async function save(tokens, signal, expectedEmail) {
    const authorized = authorizedAccount(tokens, now());
    if (expectedEmail && authorized.email !== expectedEmail) throw new OAuthFailure("授权邮箱与队列中的账号不一致，未保存令牌。请切换官方登录账号后重试。");
    signal.throwIfAborted();
    const lease = await acquireAccountLease(root, signal, 22000);
    if (!lease.acquired) throw new OAuthFailure("账号库正在维护，未保存新的令牌，请稍后重新授权。");
    let outcome;
    try {
      outcome = await changeWithRetry(root, rows => {
        signal.throwIfAborted();
        const existing = rows.find(row => row.email === authorized.email);
        if (expectedEmail && !existing) throw new OAuthFailure("队列账号已被移除，未保存令牌。请刷新列表后重新选择。");
        if (!existing && rows.length >= MAX_RECORDS) throw new OAuthFailure("账号池已满，请先移除不再使用的记录后重新授权。");
        const row = existing || { email: authorized.email, group: "normal", meta: normalizeAccountMeta({}), addedAt: now() };
        const credentials = { ...row.credentials };
        for (const field of ["accessToken", "refreshToken", "idToken", "accountId", "expiresAt"]) delete credentials[field];
        row.credentials = { ...credentials, ...authorized.credentials };
        delete row.maintenance;
        if (!existing) rows.push(row);
        return { changed: 1, added: existing ? 0 : 1, paused: Boolean(row.meta?.disabled) };
      }, signal);
    } finally { await releaseAccountLease(root, lease.nonce); }
    try {
      await appendAccountAudit({ action: "oauth", actor: "user", details: { count: outcome.added, updated: 1 - outcome.added } }, { root });
    } catch { throw new OAuthFailure("授权已保存，但操作记录写入失败。请在管理页检查并重新接入，无需重复授权。"); }
    if (outcome.paused) throw new OAuthFailure("授权已安全保存，但该账号仍处于暂停状态。请在管理页启用后连接供应商。");
    const { rows } = await readVault(root);
    const eligible = rows.filter(row => accountEligibility(row, now()) === "eligible").length;
    return { type: "success", key: poolMarker, accountId: `${providerName} · ${eligible} 个待验证账号` };
  }

  async function authorize(_inputs, context = {}) {
    const expectedEmail = context.expectedEmail;
    if (expectedEmail !== undefined && (typeof expectedEmail !== "string" || !validEmail(expectedEmail) || expectedEmail !== expectedEmail.trim().toLowerCase())) {
      return { type: "failed", error: "授权目标无效，请重新选择账号。" };
    }
    active?.cancel();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), lifetimeMs);
    timer.unref?.();
    const session = { cancel() { clearTimeout(timer); controller.abort(); if (active === session) active = undefined; } };
    active = session;
    const failed = error => ({ type: "failed", error: error instanceof OAuthFailure ? error.message :
      controller.signal.aborted || context.signal?.aborted ? "授权已取消或超时，请重新开始登录。" : "无法完成官方授权，请检查网络后重试；账号密码和令牌不会显示在错误中。" });
    try {
      const initialSignal = context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
      const initial = await request(userCodeURL, { client_id: maintenanceDefaults.clientId }, initialSignal);
      if ([403, 404].includes(initial.status)) throw new OAuthFailure("服务未开放设备码授权。请先在 ChatGPT 安全设置中启用 Codex 设备码登录，再重新授权。");
      if (!initial.ok) throw new OAuthFailure(initial.status === 429 ? "官方授权请求过于频繁，请稍后重试。" : "官方设备码授权暂不可用，请稍后重试。");
      const deviceId = initial.data?.device_auth_id;
      const userCode = initial.data?.user_code ?? initial.data?.usercode;
      if (typeof deviceId !== "string" || !deviceId || deviceId.length > 2048 || typeof userCode !== "string" ||
        !/^[A-Za-z0-9-]{4,32}$/.test(userCode)) throw new OAuthFailure("官方返回的设备码格式无效，请重新开始登录。");
      const interval = Math.min(60, Math.max(1, Number(initial.data.interval) || 5)) * 1000;
      let completion;
      return { url: verificationURL, method: "auto",
        instructions: `在官方页面输入设备码：${userCode}。请登录你要加入号池的账号；完成后返回此窗口。授权只更新实际登录的邮箱，密码和验证码只在官方页面输入。15 分钟内有效，可随时取消。`,
        cancel: session.cancel,
        callback(_code, callbackContext = {}) {
          if (!completion) completion = (async () => {
            const signal = callbackContext.signal ? AbortSignal.any([controller.signal, callbackContext.signal]) : controller.signal;
            try {
              for (;;) {
                signal.throwIfAborted();
                await sleep(interval, undefined, { signal });
                signal.throwIfAborted();
                const polled = await request(pollURL, { device_auth_id: deviceId, user_code: userCode }, signal);
                if ([403, 404].includes(polled.status)) continue;
                if (!polled.ok) throw new OAuthFailure(polled.status === 429 ? "设备码检查过于频繁，请稍后重新授权。" : "官方未完成设备码授权，请重新开始登录。");
                const code = polled.data?.authorization_code;
                const verifier = polled.data?.code_verifier;
                if (typeof code !== "string" || !code || code.length > 8192 || typeof verifier !== "string" ||
                  !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthFailure("官方返回的授权凭证不完整，请重新登录。");
                const exchanged = await request(tokenURL, { grant_type: "authorization_code", code, code_verifier: verifier,
                  redirect_uri: `${origin}/deviceauth/callback`, client_id: maintenanceDefaults.clientId }, signal, true);
                if (!exchanged.ok) throw new OAuthFailure("官方令牌交换失败，未保存新的令牌，请重新授权。");
                signal.throwIfAborted();
                return await save(exchanged.data, signal, expectedEmail);
              }
            } catch (error) {
              return signal.aborted ? { type: "failed", error: "授权已取消或超时，请重新开始登录。" } : failed(error);
            } finally { session.cancel(); }
          })();
          return completion;
        } };
    } catch (error) {
      const result = failed(error);
      session.cancel();
      return result;
    }
  }

  return { type: "oauth", label: "官方设备码登录并加入号池（首次使用）", authorize };
}
