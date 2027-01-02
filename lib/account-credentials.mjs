import { normalizeWebSession, renewableWebSession } from "./web-session.mjs";

const aliases = new Map([
  ["password", "password"], ["pass", "password"], ["pwd", "password"], ["密码", "password"], ["密碼", "password"],
  ["totp", "totp"], ["totpsecret", "totp"], ["2fa", "totp"], ["2fasecret", "totp"], ["mfa", "totp"], ["secret", "totp"], ["密钥", "totp"], ["密鑰", "totp"], ["二步验证", "totp"],
  ["accesstoken", "accessToken"], ["access", "accessToken"], ["token", "accessToken"], ["访问令牌", "accessToken"],
  ["refreshtoken", "refreshToken"], ["refresh", "refreshToken"], ["刷新令牌", "refreshToken"],
  ["idtoken", "idToken"], ["sessiontoken", "sessionToken"], ["会话令牌", "sessionToken"],
  ["mailurl", "mailUrl"], ["emailurl", "mailUrl"], ["邮箱链接", "mailUrl"], ["邮箱地址链接", "mailUrl"],
  ["accountid", "accountId"], ["账号id", "accountId"], ["expiresat", "expiresAt"], ["过期时间", "expiresAt"],
  ["webaccesstoken", "webAccessToken"], ["webexpiresat", "webExpiresAt"], ["webaccountid", "webAccountId"],
  ["websession", "webSession"],
]);
export const credentialNames = ["password", "totp", "accessToken", "refreshToken", "idToken", "sessionToken", "mailUrl", "accountId", "expiresAt", "webAccessToken", "webExpiresAt", "webAccountId", "webSession"];
export function credentialColumn(name) {
  return aliases.get(name.trim().toLowerCase().replace(/[ _-]/g, ""));
}

export function normalizeCredentials(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("登录资料必须为字段对象");
  const credentials = {};
  const seen = new Set();
  for (const [name, raw] of Object.entries(value)) {
    const key = credentialColumn(name);
    if (!key || seen.has(key)) throw new Error("登录资料字段不支持或重复，请核对字段名");
    seen.add(key);
    if (key === "webSession") {
      credentials[key] = normalizeWebSession(raw);
      continue;
    }
    const text = (key === "expiresAt" || key === "webExpiresAt") && typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
    if (typeof text !== "string" || text.length > (key.includes("Token") ? 32768 : 4096) || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new Error("登录资料必须为单行文本，密码最多 4096 字符，令牌最多 32768 字符");
    }
    let field = key === "password" ? text : text.trim();
    if (!field) continue;
    if (key === "totp") {
      if (field.startsWith("otpauth://")) {
        try {
          const uri = new URL(field);
          if (uri.hostname !== "totp") throw new Error();
          field = uri.searchParams.get("secret") || "";
        } catch { throw new Error("2FA 字段需要 Base32 密钥或 TOTP 的 otpauth 链接"); }
      }
      field = field.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
      if (!/^[A-Z2-7]{8,512}$/.test(field)) throw new Error("2FA 字段需要 Base32 密钥；没有 2FA 时请留空");
    }
    if (key === "mailUrl") {
      try {
        const url = new URL(field);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
      } catch { throw new Error("邮箱链接需要不含用户名和密码的 HTTP(S) 地址"); }
    }
    if (key === "expiresAt" || key === "webExpiresAt") {
      const instant = /^\d{10,13}$/.test(field) ? Number(field) * (field.length === 10 ? 1000 : 1) : Date.parse(field);
      if (!Number.isFinite(instant) || instant < 0 || instant > 8640000000000000) throw new Error("过期时间需要 ISO 日期或 Unix 时间戳");
      field = new Date(instant).toISOString();
    }
    credentials[key] = field;
  }
  return credentials;
}

export function credentialSummary(value = {}, nowMs = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) value = {};
  const fields = credentialNames.filter(name => typeof value[name] === "string" && value[name].length > 0);
  const hasToken = fields.includes("accessToken") || fields.includes("sessionToken") || fields.includes("webAccessToken") || renewableWebSession(value, nowMs);
  const expiry = fields.includes("webAccessToken") && !fields.includes("accessToken") ?
    credentialExpiration({ accessToken: value.webAccessToken, expiresAt: value.webExpiresAt }) : credentialExpiration(value);
  return { fields, state: hasToken ? expiry <= nowMs && !renewableWebSession(value, nowMs) ? "expired" : "unverified" :
    fields.includes("password") ? "login-required" : fields.length ? "stored" : "address-only" };
}

export const refreshWindowMs = 300000;
export const verificationLifetimeMs = 86400000;

export function credentialExpiration(credentials = {}) {
  const declared = Date.parse(credentials?.expiresAt);
  let expiry = Number.isFinite(declared) && declared >= 0 && declared <= 8640000000000000 ? declared : Infinity;
  const token = credentials?.accessToken;
  if (typeof token !== "string") return expiry;
  const start = token.indexOf(".") + 1;
  if (!start) return expiry;
  const end = token.indexOf(".", start);
  const payload = token.slice(start, end < 0 ? undefined : end);
  if (!payload) return expiry;
  try {
    const hint = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).exp;
    const hinted = typeof hint === "number" ? hint * 1000 : NaN;
    if (Number.isFinite(hinted) && hinted >= 0 && hinted <= 8640000000000000) expiry = Math.min(expiry, hinted);
  } catch {}
  return expiry;
}

export function authorizationMaintenance(maintenance = {}) {
  return maintenance.credentialSource === "web" ? maintenance.authorization || {} : maintenance;
}

export function authorizationSummary(row, nowMs = Date.now()) {
  const credentials = row.credentials || {};
  const summary = credentialSummary(credentials, nowMs);
  const expiry = credentialExpiration(credentials);
  const maintenance = authorizationMaintenance(row.maintenance);
  const verifiedAt = Date.parse(maintenance.checkedAt);
  const verified = ["healthy", "limited", "quota-unknown"].includes(maintenance.status) && verifiedAt <= nowMs && verifiedAt + verificationLifetimeMs > nowMs;
  let status = "unverified";
  if (!credentials.accessToken && !credentials.refreshToken) status = "authorization-required";
  else if (["invalid", "identity-mismatch", "reauth-required"].includes(maintenance.status)) status = maintenance.status;
  else if (expiry <= nowMs && !credentials.refreshToken) status = "expired";
  else if (credentials.refreshToken && (!credentials.accessToken || expiry <= nowMs + refreshWindowMs)) status = "refresh-due";
  else if (verified) status = "verified";
  return { ...summary, status, expiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : null, refreshable: Boolean(credentials.refreshToken) };
}
