import { credentialExpiration, normalizeCredentials, refreshWindowMs } from "./account-credentials.mjs";

const tokenURL = "https://auth.openai.com/oauth/token";
const identityURL = "https://chatgpt.com/backend-api/me";
const quotaURL = "https://chatgpt.com/backend-api/conversation/init";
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
        url === identityURL && [401, 403].includes(response.status) && code === "account_deactivated" ? "account-deactivated" : "http-error";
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

  async function maintain(account, { signal, refreshTokens, clientId, onRefresh }) {
    let credentials = account.credentials || {};
    let refreshed = false;
    let identityVerified = false;
    async function renew() {
      credentials = await refresh(credentials, { signal, clientId, onRefresh });
      refreshed = true;
    }
    const canRefresh = refreshTokens && !!credentials.refreshToken;
    const expiry = credentialExpiration(credentials);
    try {
      if (!credentials.accessToken || expiry <= now() + refreshWindowMs) {
        if (canRefresh) await renew();
        else if (!credentials.accessToken) return { status: credentials.password || credentials.totp ? "login-required" : "reauth-required", refreshed };
        else if (expiry <= now()) return { status: "reauth-required", refreshed };
      }
      async function identity() {
        return request(identityURL, { headers: { Authorization: `Bearer ${credentials.accessToken}`, Accept: "application/json" } }, signal);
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
      const data = await request(quotaURL, { method: "POST", headers: {
        Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json", Accept: "application/json",
      }, body: JSON.stringify({ gizmo_id: null, requested_default_model: null, conversation_id: null,
        timezone_offset_min: new Date(now()).getTimezoneOffset() }) }, signal);
      const limit = Array.isArray(data.limits_progress) ? data.limits_progress.find(item => item?.feature_name === "image_gen") : undefined;
      if (!limit || !Number.isSafeInteger(limit.remaining) || limit.remaining < 0) return { status: "quota-unknown", quotaIssue: "not-reported", refreshed };
      const reset = Date.parse(limit.reset_after);
      return { status: limit.remaining === 0 ? "limited" : "healthy", imageQuota: limit.remaining,
        ...(Number.isFinite(reset) ? { restoreAt: new Date(reset).toISOString() } : {}), refreshed };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.persistenceFailure) throw error;
      if (error.code === "invalid-grant" || error.code === "account-deactivated") return { status: "invalid", reason: error.code, refreshed };
      if (identityVerified) return { status: "quota-unknown", refreshed,
        quotaIssue: [401, 403].includes(error.status) ? "access-denied" : error.status === 429 ? "rate-limited" :
          error.code === "unsupported-response" ? "unsupported-response" : "transient-error",
        ...(error.status === 429 && error.retryAt ? { retryAt: error.retryAt } : {}) };
      if (error.status === 401) return { status: "reauth-required", refreshed };
      if (error.status === 403) return { status: "blocked", refreshed };
      if (error.status === 429) return { status: "rate-limited", retryAt: error.retryAt, refreshed };
      if (error.code === "unsupported-response") return { status: "unsupported-response", refreshed };
      return { status: "transient-error", refreshed };
    }
  }
  return { maintain, refresh };
}
