import { credentialExpiration, normalizeCredentials } from "./account-credentials.mjs";
import { parseImageQuota, quotaIssues } from "./image-quota.mjs";
import { createWebQuotaWorker } from "./web-quota-worker.mjs";

const statuses = new Set(["login-required", "reauth-required", "identity-mismatch", "blocked", "rate-limited", "transient-error", "unsupported-response"]);
const unsupported = () => ({ status: "unsupported-response", quotaIssue: "unsupported-response" });

function parseResult(value, nowMs) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return unsupported();
  const result = value.quota && typeof value.quota === "object" && !Array.isArray(value.quota) ? parseImageQuota(value.quota) :
    statuses.has(value.status) && Object.hasOwn(quotaIssues, value.quotaIssue) ? { status: value.status, quotaIssue: value.quotaIssue } : unsupported();
  const retry = typeof value.retryAfter === "string" ? Date.parse(value.retryAfter) : NaN;
  if (result.status === "rate-limited" && Number.isFinite(retry) && retry > nowMs) result.retryAt = new Date(Math.min(retry, nowMs + 86400000)).toISOString();
  return result;
}

export function createWebQuotaClient(root, { worker = createWebQuotaWorker(root), now = Date.now } = {}) {
  return {
    prepare: options => worker.prepare(options),
    async maintain(account, { signal, onWebLogin, allowPassword = true } = {}) {
      async function run(input) {
        try {
          const value = await worker.run(input, { signal });
          signal?.throwIfAborted();
          return value;
        } catch {
          signal?.throwIfAborted();
          return { status: "transient-error", quotaIssue: "transient-error" };
        }
      }
      const stored = account.credentials || {};
      const webValid = stored.webAccessToken && credentialExpiration({ accessToken: stored.webAccessToken, expiresAt: stored.webExpiresAt }) > now();
      const token = webValid ? stored.webAccessToken : credentialExpiration(stored) > now() ? stored.accessToken : undefined;
      let passwordAttempted = false;
      const finish = (result, authenticated = false) => ({ ...result, authenticated, passwordAttempted, credentialSource: "web", refreshed: false });
      if (token) {
        const result = parseResult(await run({ action: "quota", email: account.email, accessToken: token }), now());
        if (!allowPassword || !["login-failed", "access-denied", "identity-mismatch"].includes(result.quotaIssue) || !stored.password) return finish(result);
      }
      if (!allowPassword || !stored.password) return finish({ status: "login-required", quotaIssue: "missing-credentials" });
      passwordAttempted = true;
      const value = await run({ action: "login", email: account.email, password: stored.password, ...(stored.totp ? { totp: stored.totp } : {}) });
      if (!value.credentials) return finish(parseResult(value, now()));
      let credentials;
      try {
        credentials = normalizeCredentials(value.credentials);
        if (!credentials.webAccessToken || Object.keys(credentials).some(key => !["webAccessToken", "webExpiresAt"].includes(key))) throw new Error();
      } catch { return finish(unsupported()); }
      if (typeof onWebLogin !== "function") throw new Error("网页登录结果需要安全保存后才能查询额度。");
      await onWebLogin(credentials);
      signal?.throwIfAborted();
      return finish(parseResult(await run({ action: "quota", email: account.email, accessToken: credentials.webAccessToken }), now()), true);
    },
  };
}
