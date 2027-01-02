import { credentialExpiration, normalizeCredentials, refreshWindowMs } from "./account-credentials.mjs";
import { parseImageQuota } from "./image-quota.mjs";
import { renewableWebSession, webSessionHeaders } from "./web-session.mjs";

const tokenURL = "https://auth.openai.com/oauth/token";
const identityURL = "https://chatgpt.com/backend-api/me";
const quotaURL = "https://chatgpt.com/backend-api/conversation/init";
const sessionURL = "https://chatgpt.com/api/auth/session";
function browserHeaders(credentials, path, now) {
  return Object.fromEntries([...webSessionHeaders(credentials, path, now)]
    .map(([name, value]) => [name === "cookie" ? "Cookie" : name, value]));
}
const maxBody = 1024 * 1024;

class UpstreamError extends Error {
  constructor(status, code, retryAt) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAt = retryAt;
  }
}

async function jsonBody(response) {
  if (!response.body || Number(response.headers.get("content-length")) > maxBody) {
    await response.body?.cancel();
    throw new UpstreamError(0, "unsupported-response");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBody) throw new UpstreamError(0, "unsupported-response");
      chunks.push(value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    await reader.cancel().catch(() => {});
    throw new UpstreamError(0, "unsupported-response");
  } finally {
    reader.releaseLock();
  }
}

function retryTime(value, nowMs) {
  if (!value) return undefined;
  const parsed = /^\d+$/.test(value) ? nowMs + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(parsed) && parsed > nowMs ? new Date(Math.min(parsed, nowMs + 86400000)).toISOString() : undefined;
}

function tokenExpiry(token) {
  const expiry = credentialExpiration({ accessToken: token });
  return Number.isFinite(expiry) ? new Date(expiry).toISOString() : undefined;
}

export function createMaintenanceClient({ fetcher = fetch, now = Date.now, timeoutMs = 20000 } = {}) {
  async function request(url, options, signal) {
    const response = await fetcher(url, { ...options, redirect: "error", credentials: "omit", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      let code;
      try {
        const data = await jsonBody(response);
        code = typeof data.error === "string" ? data.error : data.error?.code;
      } catch {}
      const safeCode = url === tokenURL && [400, 401].includes(response.status) && code === "invalid_grant" ? "invalid-grant" :
        url === identityURL && [401, 403].includes(response.status) && code === "account_deactivated" ? "account-deactivated" :
        url === quotaURL && [401, 403].includes(response.status) &&
          (["insufficient_scope", "missing_scope", "invalid_scope"].includes(code) || /\binsufficient_scope\b/.test(response.headers.get("www-authenticate") || "")) ? "insufficient-scope" :
        url === quotaURL && response.status === 403 && response.headers.get("cf-mitigated") === "challenge" ? "verification-required" : "http-error";
      throw new UpstreamError(response.status, safeCode, retryTime(response.headers.get("retry-after"), now()));
    }
    return jsonBody(response);
  }

  async function refresh(credentials, { signal, clientId, onRefresh }) {
    const data = await request(tokenURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", client_id: clientId, refresh_token: credentials.refreshToken }) }, signal);
    if (typeof data.access_token !== "string" || !data.access_token ||
      (data.refresh_token !== undefined && (typeof data.refresh_token !== "string" || !data.refresh_token))) {
      throw new UpstreamError(0, "unsupported-response");
    }
    const expiresAt = Number.isSafeInteger(data.expires_in) && data.expires_in > 0 && data.expires_in <= 31536000 ?
      new Date(now() + data.expires_in * 1000).toISOString() : tokenExpiry(data.access_token);
    const patch = normalizeCredentials({ accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      ...(expiresAt ? { expiresAt } : {}) });
    const updated = { ...credentials, ...patch };
    if (!expiresAt) delete updated.expiresAt;
    try { await onRefresh(updated); }
    catch (error) { error.persistenceFailure = true; throw error; }
    return updated;
  }

  async function queryQuota(credentials, signal, webContext) {
    const data = await request(quotaURL, { method: "POST", headers: {
      ...browserHeaders(webContext || {}, new URL(quotaURL).pathname, now()),
      Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json", Accept: "application/json",
      Origin: "https://chatgpt.com", Referer: "https://chatgpt.com/",
      ...(credentials.accountId ? { "ChatGPT-Account-Id": credentials.accountId } : {}),
    }, body: JSON.stringify({ gizmo_id: null, requested_default_model: null, conversation_id: null,
      timezone_offset_min: new Date(now()).getTimezoneOffset() }) }, signal);
    return parseImageQuota(data);
  }

  async function maintain(account, { signal, refreshTokens, clientId, onRefresh, quotaOnly = false, webContext }) {
    let credentials = account.credentials || {};
    let refreshed = false;
    let identityVerified = false;
    let sessionAttempted = false;
    const hasWebSession = Boolean(credentials.sessionToken || credentials.webAccessToken || renewableWebSession(credentials, now()));
    async function renew() {
      credentials = await refresh(credentials, { signal, clientId, onRefresh });
      refreshed = true;
    }
    const canRefresh = refreshTokens && !!credentials.refreshToken;
    async function checkWebSession() {
      sessionAttempted = true;
      return { ...await readWebSession(), credentialSource: "web" };
    }
    async function readWebSession() {
      if (credentials.webAccessToken && credentialExpiration({ accessToken: credentials.webAccessToken, expiresAt: credentials.webExpiresAt }) > now()) {
        const webCredentials = normalizeCredentials({ accessToken: credentials.webAccessToken,
          ...(credentials.webExpiresAt ? { expiresAt: credentials.webExpiresAt } : {}),
          ...(credentials.webAccountId ? { accountId: credentials.webAccountId } : {}) });
        const result = await maintain({ ...account, credentials: webCredentials }, { signal, refreshTokens: false, webContext: credentials });
        if (result.status !== "reauth-required" || !renewableWebSession(credentials, now())) return { ...result, refreshed, credentialSource: "web" };
      }
      if (!renewableWebSession(credentials, now())) return { status: credentials.sessionToken ? "unsupported-response" : "reauth-required", refreshed };
      const session = await request(sessionURL, { headers: { Accept: "application/json",
        ...browserHeaders(credentials, new URL(sessionURL).pathname, now()) } }, signal);
      if (typeof session.accessToken !== "string" || !session.accessToken.trim()) return { status: "reauth-required", refreshed };
      let webCredentials;
      try {
        webCredentials = normalizeCredentials({ accessToken: session.accessToken,
          ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
          ...(typeof session.expires === "string" && Number.isFinite(Date.parse(session.expires)) ? { expiresAt: session.expires } : {}) });
      } catch { return { status: "unsupported-response", refreshed }; }
      if (credentialExpiration(webCredentials) <= now()) return { status: "reauth-required", refreshed };
      if (session.user?.email !== undefined) {
        if (typeof session.user.email !== "string" || !session.user.email.trim()) return { status: "unsupported-response", refreshed };
        if (session.user.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return { status: "identity-mismatch", refreshed };
        identityVerified = true;
        return { ...await queryQuota(webCredentials, signal, credentials), refreshed };
      }
      const result = await maintain({ ...account, credentials: webCredentials }, { signal, refreshTokens: false, webContext: credentials });
      return { ...result, refreshed: refreshed || result.refreshed };
    }
    const expiry = credentialExpiration(credentials);
    try {
      if (quotaOnly && hasWebSession) return await checkWebSession();
      if (!credentials.accessToken || expiry <= now() + refreshWindowMs) {
        if (hasWebSession) return await checkWebSession();
        if (canRefresh) await renew();
        else if (!credentials.accessToken) return { status: credentials.password || credentials.totp ? "login-required" : "reauth-required", refreshed };
        else if (expiry <= now()) return { status: "reauth-required", refreshed };
      }
      async function identity() {
        return request(identityURL, { headers: { ...browserHeaders(webContext || {}, new URL(identityURL).pathname, now()),
          Authorization: `Bearer ${credentials.accessToken}`, Accept: "application/json" } }, signal);
      }
      let user;
      try {
        user = await identity();
      } catch (error) {
        if (error.status !== 401 || refreshed || !canRefresh) throw error;
        await renew();
        user = await identity();
      }
      if (typeof user.email !== "string") return { status: "unsupported-response", refreshed };
      if (user.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return { status: "identity-mismatch", refreshed };
      identityVerified = true;
      return { ...await queryQuota(credentials, signal, webContext), refreshed };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.persistenceFailure) throw error;
      if (error.code === "invalid-grant" || error.code === "account-deactivated") return { status: "invalid", reason: error.code, refreshed };
      if (!sessionAttempted && hasWebSession && [401, 403].includes(error.status)) {
        identityVerified = false;
        try { return await checkWebSession(); }
        catch (sessionError) { if (signal?.aborted) throw signal.reason; error = sessionError; }
      }
      const source = sessionAttempted ? { credentialSource: "web" } : {};
      if (identityVerified) return { status: "quota-unknown", refreshed, ...source,
        quotaIssue: ["insufficient-scope", "verification-required"].includes(error.code) ? error.code :
          [401, 403].includes(error.status) ? "access-denied" : error.status === 429 ? "rate-limited" :
          error.code === "unsupported-response" ? "unsupported-response" : "transient-error",
        ...(error.status === 429 && error.retryAt ? { retryAt: error.retryAt } : {}) };
      if (error.status === 401) return { status: "reauth-required", refreshed, ...source };
      if (error.status === 403) return { status: "blocked", refreshed, ...source };
      if (error.status === 429) return { status: "rate-limited", retryAt: error.retryAt, refreshed, ...source };
      if (error.code === "unsupported-response") return { status: "unsupported-response", refreshed, ...source };
      return { status: "transient-error", refreshed, ...source };
    }
  }
  return { maintain, refresh };
}
