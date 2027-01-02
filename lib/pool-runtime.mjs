import { createHash } from "node:crypto";
import { authorizationMaintenance, credentialExpiration } from "./account-credentials.mjs";
import { renewableWebSession } from "./web-session.mjs";
export { credentialExpiration } from "./account-credentials.mjs";
import { readVault } from "./pool-vault.mjs";
import { readMaintenanceSettings } from "./account-maintenance.mjs";
import { createMaintenanceClient } from "./maintenance-client.mjs";
import { acquireAccountLease, changeWithRetry, releaseAccountLease } from "./account-lease.mjs";
import { codexBase, codexVersion, providerLimits, ProviderError } from "./provider-config.mjs";
import { recordProviderUsage } from "./provider-stats.mjs";

const fingerprint = row => createHash("sha256").update(JSON.stringify(row.credentials || {})).digest("hex");

function claims(token) {
  if (typeof token !== "string" || !token.includes(".")) return {};
  try {
    const value = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
  catch { return {}; }
}

function credentialEligibility(credentials, email, now) {
  if (!credentials.accessToken && !credentials.refreshToken) return "missing-token";
  const payload = claims(credentials.accessToken || "");
  const identity = payload.email || payload["https://api.openai.com/profile"]?.email;
  if (typeof identity === "string" && identity.toLowerCase() !== email.toLowerCase()) return "identity-mismatch";
  if (credentials.accessToken && !credentials.refreshToken && credentialExpiration(credentials) <= now) return "expired";
  return "eligible";
}

function credentialSelection(row, now) {
  const credentials = row.credentials || {};
  const maintenance = authorizationMaintenance(row.maintenance);
  let reason = credentialEligibility(credentials, row.email, now);
  if (["invalid", "identity-mismatch"].includes(maintenance.status)) reason = "invalid";
  else if (reason === "eligible" && ["blocked", "rate-limited", "transient-error"].includes(maintenance.status) &&
    Date.parse(maintenance.nextCheckAt) > now) reason = "cooldown";
  if (reason === "eligible") return { reason, credentials };
  if (reason === "missing-token" && (credentials.webAccessToken || credentials.sessionToken || credentials.webSession)) return { reason: "web-session-only" };
  return { reason };
}

export function accountEligibility(row, now = Date.now()) {
  return row.meta?.disabled ? "paused" : credentialSelection(row, now).reason;
}

export function providerCredentials(row, now = Date.now()) {
  return row.meta?.disabled ? undefined : credentialSelection(row, now).credentials;
}

export function webEligibility(row, now = Date.now()) {
  if (row.meta?.disabled) return "paused";
  const credentials = row.credentials || {};
  const renewable = renewableWebSession(credentials, now);
  if (!credentials.webAccessToken && !renewable) return "missing-web-session";
  const payload = claims(credentials.webAccessToken);
  const identity = payload.email || payload["https://api.openai.com/profile"]?.email;
  if (typeof identity === "string" && identity.toLowerCase() !== row.email.toLowerCase()) return "identity-mismatch";
  if (credentialExpiration({ accessToken: credentials.webAccessToken, expiresAt: credentials.webExpiresAt }) <= now && !renewable) return "web-session-expired";
  const maintenance = row.maintenance?.credentialSource === "web" ? row.maintenance : {};
  if (maintenance.status === "identity-mismatch") return "identity-mismatch";
  if (maintenance.quotaIssue === "verification-required") return "web-verification-required";
  if (["login-required", "reauth-required", "invalid"].includes(maintenance.status)) return "web-session-expired";
  if (Date.parse(maintenance.nextCheckAt) > now &&
    ["blocked", "rate-limited", "transient-error", "unsupported-response"].includes(maintenance.status)) return "web-cooling";
  return "eligible";
}

export function upstreamHeaders(credentials) {
  const payload = claims(credentials.accessToken || "");
  const accountID = credentials.accountId || payload["https://api.openai.com/auth"]?.chatgpt_account_id || payload.chatgpt_account_id;
  const headers = new Headers({ Authorization: `Bearer ${credentials.accessToken}`, Accept: "application/json",
    originator: "magpie_gptfree_manager", "User-Agent": `MagpieGPTFreeManager/${codexVersion}`, version: codexVersion,
    "OpenAI-Beta": "responses=experimental" });
  if (typeof accountID === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(accountID)) headers.set("chatgpt-account-id", accountID);
  return headers;
}

export function createPoolRuntime(root, { fetcher = fetch, now = Date.now } = {}) {
  const client = createMaintenanceClient({ fetcher, now });
  const active = new Set();
  const cooldowns = new Map();
  const turns = new Map();
  let turn = 0;

  async function prepare(email, signal, rejectedToken) {
    let row = (await readVault(root)).rows.find(item => item.email === email);
    if (!row || accountEligibility(row, now()) !== "eligible") throw new ProviderError("账号已暂停、移除或需要重新授权。", 503, "account_unavailable");
    const needsRefresh = item => {
      const credentials = providerCredentials(item, now());
      return !credentials?.accessToken || (credentials.refreshToken && credentialExpiration(credentials) <= now() + 60000) ||
        (rejectedToken && credentials.accessToken === rejectedToken);
    };
    if (!needsRefresh(row)) return row;
    const { settings } = await readMaintenanceSettings(root);
    if (!settings.refreshTokens || !row.credentials.refreshToken) throw new ProviderError("账号令牌已过期，请重新授权或开启令牌刷新。", 401, "reauth_required");
    const lease = await acquireAccountLease(root, signal, 22000);
    if (!lease.acquired) throw new ProviderError("账号正在维护，请稍后重试。", 503, "account_busy", 2);
    try {
      row = (await readVault(root)).rows.find(item => item.email === email);
      if (!row || accountEligibility(row, now()) !== "eligible") throw new ProviderError("账号状态已改变，请刷新管理页。", 503, "account_unavailable");
      if (!needsRefresh(row)) return row;
      const latest = (await readMaintenanceSettings(root)).settings;
      if (!latest.refreshTokens) throw new ProviderError("令牌刷新已关闭，请重新授权。", 401, "reauth_required");
      const expected = fingerprint(row);
      const credentials = await client.refresh(row.credentials, { clientId: latest.clientId, signal, onRefresh: async updated => {
        const payload = claims(updated.accessToken);
        const accountID = payload["https://api.openai.com/auth"]?.chatgpt_account_id || payload.chatgpt_account_id;
        if (credentialEligibility(updated, email, now()) !== "eligible" || credentialExpiration(updated) <= now() ||
          (row.credentials.accountId && accountID && row.credentials.accountId !== accountID)) {
          throw new ProviderError("刷新结果与此账号身份不一致，未保存；请重新进行官方授权。", 401, "identity_mismatch");
        }
        const result = await changeWithRetry(root, rows => {
          const current = rows.find(item => item.email === email);
          if (!current || fingerprint(current) !== expected) return { changed: 0, conflict: true };
          current.credentials = updated;
          return { changed: 1 };
        }, signal);
        if (result.conflict) throw new ProviderError("授权资料已被更新，请重新发起请求。", 409, "credentials_changed");
      } });
      return { ...row, credentials };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof ProviderError) throw error;
      if (error.status === 400 || error.status === 401) throw new ProviderError("令牌刷新失败，请重新授权此账号。", 401, "reauth_required");
      throw new ProviderError("令牌服务暂时不可用，请稍后重试。", 503, "refresh_unavailable", 5);
    } finally { await releaseAccountLease(root, lease.nonce); }
  }

  async function select(signal, allowed, channel, preferred = () => false, trackTurn = true) {
    signal?.throwIfAborted();
    const { rows } = await readVault(root);
    const present = new Set(rows.map(row => row.email));
    for (const key of cooldowns.keys()) if (!present.has(key.slice(key.indexOf(":") + 1))) cooldowns.delete(key);
    for (const key of turns.keys()) if (!present.has(key)) turns.delete(key);
    if (active.size >= providerLimits.concurrency) throw new ProviderError("号池正在处理其他请求，请稍后重试。", 429, "pool_busy", 1);
    let eligible = false, matching = false, selected, oldest = Infinity, preference = -1;
    const nowMs = now();
    const eligibility = channel === "web" ? webEligibility : accountEligibility;
    for (const row of rows) {
      if (eligibility(row, nowMs) !== "eligible") continue;
      eligible = true;
      if (!allowed(row)) continue;
      matching = true;
      if (active.has(row.email) || cooling(row, channel)) continue;
      const used = turns.get(row.email) || 0;
      const priority = preferred(row) ? 1 : 0;
      if (priority > preference || priority === preference && used < oldest) { selected = row; oldest = used; preference = priority; }
    }
    if (eligible && !matching) throw new ProviderError("没有已授权且支持目标模型的账号。请刷新模型列表或检查模型权限。", 503, "no_matching_accounts");
    if (!selected && !eligible && channel === "web") {
      if (rows.some(row => webEligibility(row, nowMs) === "web-verification-required")) {
        throw new ProviderError("网页绘图已暂停：请先在 ChatGPT 网页完成验证，再更新网页会话。", 403, "web_verification_required");
      }
      throw new ProviderError("没有可用的 ChatGPT 网页会话，请在管理页完成网页登录；网页绘图不使用 Codex 授权。", 401, "web_session_required");
    }
    if (!selected && !eligible && rows.some(row => accountEligibility(row, nowMs) === "web-session-only")) {
      throw new ProviderError("此适配器使用 Codex Responses。网页会话不能代替 Codex 授权；请在管理页完成官方 Codex OAuth 授权。网页会话和生图余额已保留，请勿因此删除账号。", 403,
        "codex_authorization_required");
    }
    if (!selected) throw new ProviderError(eligible ? "可用账号正忙或处于冷却期，请稍后重试。" :
      "没有可调用账号。请完成 Codex OAuth 授权，并检查账号是否暂停或过期。", eligible ? 429 : 503,
    eligible ? "accounts_cooling" : "no_eligible_accounts", eligible ? 5 : undefined);
    active.add(selected.email);
    if (trackTurn) turns.set(selected.email, ++turn);
    return { row: selected, release: () => active.delete(selected.email) };
  }

  async function reserve(signal, allowed = () => true, channel = "codex", { limit = providerLimits.routingAccounts, onSelected = () => {}, preferred, trackTurn = true } = {}) {
    const examined = new Set();
    let previousError;
    while (examined.size < Math.min(limit, providerLimits.routingAccounts)) {
      let reservation;
      try { reservation = await select(signal, row => !examined.has(row.email) && allowed(row), channel, preferred, trackTurn); }
      catch (error) {
        signal?.throwIfAborted();
        if (previousError && ["no_matching_accounts", "accounts_cooling", "no_eligible_accounts"].includes(error.code)) throw previousError;
        throw error;
      }
      examined.add(reservation.row.email);
      try {
        onSelected(reservation.row);
        if (channel !== "web") reservation.row = await prepare(reservation.row.email, signal);
        return reservation;
      } catch (error) {
        reservation.release();
        signal?.throwIfAborted();
        if (!["reauth_required", "refresh_unavailable", "identity_mismatch", "account_unavailable"].includes(error.code)) throw error;
        rejected(reservation.row, new Response(null, { status: error.status }));
        previousError = error;
      }
    }
    throw previousError || new ProviderError("账号检查已达上限，请检查授权后重试。", 503, "preflight_exhausted");
  }

  function cooling(row, channel = "codex") {
    const value = cooldowns.get(`${channel}:${row.email}`);
    if (!value || value.fingerprint !== fingerprint(row)) return false;
    return Object.values(value.deadlines).some(until => until > now());
  }

  async function assertCurrent(row, channel = "codex") {
    const current = (await readVault(root)).rows.find(item => item.email === row.email);
    const eligibility = channel === "web" ? webEligibility : accountEligibility;
    if (!current || eligibility(current, now()) !== "eligible" || fingerprint(current) !== fingerprint(row)) {
      throw new ProviderError("账号在请求发出前已被更改，请重新发起请求。", 409, "account_changed");
    }
  }

  function rejected(row, response, channel = "codex", source = "generation") {
    if (![401, 403, 429].includes(response.status) && (response.status < 500 || response.status > 599)) return;
    const raw = response.headers.get("retry-after") || "";
    const retryMs = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
    const key = `${channel}:${row.email}`;
    const previous = cooldowns.get(key);
    const streaks = previous?.fingerprint === fingerprint(row) ? { ...previous.streaks } : {};
    const deadlines = previous?.fingerprint === fingerprint(row) ? { ...previous.deadlines } : {};
    const failures = Math.min((streaks[source] || 0) + 1, 16);
    streaks[source] = failures;
    const fallback = response.status === 401 || response.status === 403 ? 300000 :
      response.status === 429 ? 60000 : providerLimits.cooldownMs;
    const backoff = Math.min(providerLimits.maxCooldownMs, fallback * 2 ** Math.min(failures - 1, 8));
    const duration = Number.isFinite(retryMs) && retryMs > 0 ?
      Math.min(86400000, Math.max(backoff, retryMs)) : backoff;
    deadlines[source] = Math.max(deadlines[source] || 0, now() + duration);
    cooldowns.set(key, { fingerprint: fingerprint(row), streaks, deadlines });
  }

  function recovered(row, channel, source) {
    const key = `${channel}:${row.email}`;
    const previous = cooldowns.get(key);
    if (!previous) return;
    if (!source) { cooldowns.delete(key); return; }
    delete previous.streaks[source];
    delete previous.deadlines[source];
    if (!Object.keys(previous.streaks).length) cooldowns.delete(key);
  }

  function record(row, success, channel = "codex") {
    if (success) recovered(row, channel);
    void recordProviderUsage(root, row.email, success, now()).catch(() => {});
  }

  return { reserve, prepare, assertCurrent, rejected, recovered, record, cooling, fetcher, now, baseURL: codexBase };
}
