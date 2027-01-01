import { createHash } from "node:crypto";
import { authorizationMaintenance, credentialExpiration } from "./account-credentials.mjs";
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
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); }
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
  if (reason === "eligible" && credentials.accessToken && credentialExpiration(credentials) > now) return { reason, credentials };
  const web = { accessToken: credentials.webAccessToken, expiresAt: credentials.webExpiresAt, accountId: credentials.webAccountId };
  const webReason = credentialEligibility(web, row.email, now);
  if (webReason === "eligible") return { reason: webReason, credentials: web };
  if (reason === "eligible") return { reason, credentials };
  return { reason: !credentials.accessToken && !credentials.refreshToken && credentials.webAccessToken ? webReason : reason };
}

export function accountEligibility(row, now = Date.now()) {
  return row.meta?.disabled ? "paused" : credentialSelection(row, now).reason;
}

export function providerCredentials(row, now = Date.now()) {
  return row.meta?.disabled ? undefined : credentialSelection(row, now).credentials;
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

  async function reserve(signal, allowed = () => true) {
    signal?.throwIfAborted();
    const { rows } = await readVault(root);
    const present = new Set(rows.map(row => row.email));
    for (const key of cooldowns.keys()) if (!present.has(key)) cooldowns.delete(key);
    for (const key of turns.keys()) if (!present.has(key)) turns.delete(key);
    if (active.size >= providerLimits.concurrency) throw new ProviderError("号池正在处理其他请求，请稍后重试。", 429, "pool_busy", 1);
    let eligible = false, matching = false, selected, oldest = Infinity;
    const nowMs = now();
    for (const row of rows) {
      if (accountEligibility(row, nowMs) !== "eligible") continue;
      eligible = true;
      if (!allowed(row)) continue;
      matching = true;
      if (active.has(row.email) || cooling(row)) continue;
      const used = turns.get(row.email) || 0;
      if (used < oldest) { selected = row; oldest = used; }
    }
    if (eligible && !matching) throw new ProviderError("没有已授权且支持目标模型的账号。请刷新模型列表或检查模型权限。", 503, "no_matching_accounts");
    if (!selected) throw new ProviderError(eligible ? "可用账号正忙或处于冷却期，请稍后重试。" :
      "没有可调用账号。请先登录取得有效网页访问令牌，或完成 Codex OAuth 授权，并检查账号是否暂停或过期。", eligible ? 429 : 503,
    eligible ? "accounts_cooling" : "no_eligible_accounts", eligible ? 5 : undefined);
    active.add(selected.email);
    turns.set(selected.email, ++turn);
    try {
      const row = await prepare(selected.email, signal);
      return { row, release: () => active.delete(selected.email) };
    } catch (error) { active.delete(selected.email); throw error; }
  }

  function cooling(row) {
    const value = cooldowns.get(row.email);
    if (!value || value.fingerprint !== fingerprint(row) || value.until <= now()) return false;
    return true;
  }

  async function assertCurrent(row) {
    const current = (await readVault(root)).rows.find(item => item.email === row.email);
    if (!current || accountEligibility(current, now()) !== "eligible" || fingerprint(current) !== fingerprint(row)) {
      throw new ProviderError("账号在请求发出前已被更改，请重新发起请求。", 409, "account_changed");
    }
  }

  function rejected(row, response) {
    if (![401, 403, 429, 503].includes(response.status)) return;
    const raw = response.headers.get("retry-after") || "";
    const retryMs = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
    const fallback = response.status === 429 ? 60000 : 30000;
    const duration = Number.isFinite(retryMs) && retryMs > 0 ? Math.min(86400000, retryMs) : fallback;
    cooldowns.set(row.email, { fingerprint: fingerprint(row), until: now() + duration });
  }

  function record(row, success) {
    void recordProviderUsage(root, row.email, success, now()).catch(() => {});
  }

  return { reserve, prepare, assertCurrent, rejected, record, fetcher, now, baseURL: codexBase };
}
