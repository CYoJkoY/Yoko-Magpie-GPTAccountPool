import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileStamp } from "./file-stamp.mjs";
import { accountHealth } from "./account-health.mjs";
import { ACCOUNT_META_LIMITS, mergeAccountMeta, normalizeAccountMeta } from "./account-meta.mjs";
import { appendAccountAudit, readAccountAudit } from "./account-audit.mjs";
import { changeVault, MAX_RECORDS, poolDir, readVault, sourceAccounts } from "./pool-vault.mjs";
import { maskedEmail, parseBatch } from "./import-format.mjs";
import { authorizationSummary, refreshWindowMs, verificationLifetimeMs } from "./account-credentials.mjs";
import { quotaIssues } from "./image-quota.mjs";
import { optionalFile } from "./local-file.mjs";
import { providerSlot, readProviderStats } from "./provider-stats.mjs";
import { accountEligibility, credentialExpiration } from "./pool-runtime.mjs";

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const slot = email => "s" + createHash("sha256").update(email.toLowerCase().trim()).digest("hex").slice(0, 10);
const conflict = () => new InputError("账号库已变化，请刷新后重新选择。", 409);
const quotaLifetime = 24 * 60 * 60 * 1000;

async function ledger(root) {
  try {
    const source = await optionalFile(join(root, "pool-stats.json"), 8 * 1024 * 1024);
    if (source === null) return { accounts: {} };
    const data = JSON.parse(source);
    if (data.version !== 1 || !data.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts)) throw new Error();
    return { accounts: data.accounts };
  } catch {
    return { accounts: {}, warning: "无法读取本地统计，已保留账号列表。请检查 pool-stats.json。" };
  }
}

function quotaState(account, dead, nowMs) {
  if (account.meta.disabled) return "paused";
  if (account.maintenance?.status === "login-required") return "unchecked";
  if (dead || account.quotaStatus === "error") return "error";
  if (Date.parse(account.limitedUntil) > nowMs || Date.parse(account.cooldownUntil) > nowMs) return "blocked";
  if (account.imageQuota === null) return "unchecked";
  const checked = Date.parse(account.quotaCheckedAt);
  if (!Number.isFinite(checked) || checked > nowMs || nowMs - checked >= quotaLifetime ||
      [account.restoreAt, account.limitedUntil].some(value => {
        const reset = Date.parse(value);
        return reset > checked && reset <= nowMs;
      })) return "stale";
  return account.quotaStatus;
}

function publicRow(row, id, stats = row, nowMs = Date.now(), key = slot(row.email), native = {}) {
  const maintenance = row.maintenance;
  const statuses = ["healthy", "limited", "quota-unknown", "login-required", "reauth-required", "invalid", "identity-mismatch", "blocked", "rate-limited", "transient-error", "unsupported-response"];
  const maintained = maintenance && statuses.includes(maintenance.status) && iso(maintenance.checkedAt) &&
    (maintenance.status !== "login-required" || (!row.credentials?.accessToken && !row.credentials?.refreshToken && !row.credentials?.sessionToken && !row.credentials?.webAccessToken));
  const awaitingAuthorization = maintained && maintenance.status === "login-required";
  if (awaitingAuthorization) {
    stats = { ...stats, imageQuota: null, quotaCheckedAt: null, restoreAt: null, quotaError: false, quotaErrorCode: null };
  } else if (maintained && Date.parse(maintenance.checkedAt) >= (Date.parse(stats.quotaCheckedAt) || 0)) {
    stats = { ...stats, imageQuota: maintenance.imageQuota, quotaCheckedAt: maintenance.checkedAt, restoreAt: maintenance.restoreAt,
      quotaError: !["healthy", "limited", "quota-unknown"].includes(maintenance.status), quotaErrorCode: null };
  }
  const meta = normalizeAccountMeta(row.meta);
  const lastUsedAt = [iso(stats.lastUsedAt || row.lastUsedAt), iso(native.lastUsedAt)].filter(Boolean).sort().at(-1) || null;
  const imageQuota = Number.isSafeInteger(stats.imageQuota) && stats.imageQuota >= 0 ? stats.imageQuota : null;
  const quotaStatus = meta.disabled ? "paused" : stats.quotaError || stats.quotaErrorCode ? "error" : imageQuota === 0 ? "limited" :
    imageQuota === null ? "unchecked" : "available";
  const account = {
    id, email: maskedEmail(row.email), slot: key.slice(1, 7),
    group: row.group === "normal" ? "normal" : "burner", meta, addedAt: iso(row.addedAt),
    auth: authorizationSummary(row, nowMs),
    provider: { state: accountEligibility(row, nowMs) },
    maintenance: maintained ? { status: maintenance.status, checkedAt: iso(maintenance.checkedAt), nextCheckAt: iso(maintenance.nextCheckAt),
      quotaIssue: Object.hasOwn(quotaIssues, maintenance.quotaIssue) ? maintenance.quotaIssue : null,
      refreshedAt: iso(maintenance.refreshedAt), quarantinedAt: iso(maintenance.quarantinedAt), invalidCount: count(maintenance.invalidCount) } : null,
    imageQuota, quotaStatus, quotaCheckedAt: awaitingAuthorization ? null : iso(stats.quotaCheckedAt || row.quotaCheckedAt),
    successCalls: count(stats.successCalls) + count(native.successCalls), failCalls: count(stats.failCalls) + count(native.failCalls),
    lastUsedAt,
    textSuccessCalls: count(stats.textSuccessCalls) + count(native.successCalls), textFailCalls: count(stats.textFailCalls) + count(native.failCalls),
    textLastUsedAt: [iso(stats.textLastUsedAt), iso(native.lastUsedAt)].filter(Boolean).sort().at(-1) || null, restoreAt: iso(stats.restoreAt),
    limitedUntil: iso(stats.limitedUntil), cooldownUntil: iso(stats.cooldownUntil),
  };
  const deadReason = !!(stats.quotaDeadAt || stats.deadAt || row.deadReason);
  account.quotaState = quotaState(account, deadReason, nowMs);
  account.health = accountHealth({
    ...account, deadReason, consecutiveFails: count(stats.consecutiveFails ?? row.consecutiveFails),
    quotaStatus: account.quotaState === "stale" ? "unchecked" : quotaStatus,
    failCooldownUntil: account.cooldownUntil, textLimitedUntil: iso(stats.textLimitedUntil),
  }, { nowMs });
  return account;
}

function freezeSnapshot(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

function parseImport(input, group) {
  try {
    const { records, errors } = parseBatch(input, group);
    if (errors.length) throw new Error(errors[0]);
    return records;
  } catch (error) {
    throw new InputError(error.message);
  }
}

function parseTags(tags) {
  if (typeof tags !== "string") throw new InputError("请用逗号分隔标签。");
  const unique = new Map();
  for (const part of tags.split(/[,，]/)) {
    const tag = part.trim().replace(/\s+/g, " ");
    const key = tag.toLowerCase();
    if (!tag || unique.has(key)) continue;
    if (tag.length > ACCOUNT_META_LIMITS.tag || unique.size >= ACCOUNT_META_LIMITS.tags) {
      throw new InputError("最多 12 个不同标签，每个最多 24 个字符。");
    }
    unique.set(key, tag);
  }
  return [...unique.values()];
}

function tagPatch(current, tags, mode) {
  const keys = new Set(tags.map(tag => tag.toLowerCase()));
  if (mode === "remove") return { tags: current.tags.filter(tag => !keys.has(tag.toLowerCase())) };
  const merged = [...current.tags, ...tags];
  if (new Set(merged.map(tag => tag.toLowerCase())).size > ACCOUNT_META_LIMITS.tags) {
    throw new InputError("追加后有账号超过 12 个标签，本次未保存。请减少标签或缩小选择范围。");
  }
  return { tags: merged };
}

export function createManager(root = poolDir(), { now = Date.now } = {}) {
  const salt = randomBytes(32);
  const identify = email => createHmac("sha256", salt).update(email).digest("hex").slice(0, 32);
  const files = ["manager.enc.json", "manager.key", "pool-stats.json", "provider-stats.json"].map(name => join(root, name));
  const stamp = () => files.map((file, index) => fileStamp(file, index >= 2)).join("|");
  let cached;
  let pending;
  async function buildSnapshot(signature, nowMs, retry = true) {
    const [{ rows, revision }, stats, native] = await Promise.all([readVault(root), ledger(root),
      readProviderStats(root).catch(() => ({ accounts: {}, warning: "无法读取供应商调用统计，请检查 provider-stats.json。" }))]);
    let expiresAt = Infinity;
    const accounts = rows.map(row => {
      const key = slot(row.email);
      let values = stats.accounts[key];
      if (values !== undefined && (!values || typeof values !== "object" || Array.isArray(values))) {
        stats.warning = "部分账号统计格式无效，已跳过。请检查 pool-stats.json。";
        values = undefined;
      }
      const nativeStats = native.accounts[providerSlot(row.email)];
      const account = publicRow(row, identify(row.email), values, nowMs, key,
        nativeStats && typeof nativeStats === "object" && !Array.isArray(nativeStats) ? nativeStats : {});
      const checked = Date.parse(account.quotaCheckedAt);
      const tokenExpiry = credentialExpiration(row.credentials);
      for (const expiry of [tokenExpiry, tokenExpiry - refreshWindowMs, Date.parse(row.maintenance?.checkedAt) + verificationLifetimeMs,
        Date.parse(row.maintenance?.nextCheckAt), checked, checked + quotaLifetime, Date.parse(account.restoreAt), Date.parse(account.limitedUntil),
        Date.parse(account.cooldownUntil), Date.parse(iso(values?.textLimitedUntil))]) {
        if (expiry > nowMs) expiresAt = Math.min(expiresAt, expiry);
      }
      return account;
    });
    const value = freezeSnapshot({
      revision, warning: [stats.warning, native.warning].filter(Boolean).join(" ") || undefined, registeredCount: rows.length,
      accounts,
    });
    const latest = stamp();
    const currentTime = now();
    if (signature !== latest || currentTime < nowMs || currentTime >= expiresAt) {
      if (!retry) throw conflict();
      return buildSnapshot(latest, currentTime, false);
    }
    return { signature, nowMs, expiresAt, value };
  }
  async function snapshot() {
    let signature;
    try {
      signature = stamp();
    } catch (error) {
      cached = undefined;
      throw error;
    }
    const nowMs = now();
    if (cached?.signature === signature && nowMs >= cached.nowMs && nowMs < cached.expiresAt) return cached.value;
    if (pending?.signature === signature) return pending.promise;
    cached = undefined;
    const request = { signature };
    pending = request;
    request.promise = buildSnapshot(signature, nowMs).then(result => {
      if (pending === request && !result.value.warning) cached = result;
      return result.value;
    }).finally(() => {
      if (pending === request) pending = undefined;
    });
    return request.promise;
  }

  async function authorizationTargets(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !["ids", "revision"].includes(key)) ||
      !Array.isArray(input.ids) || !input.ids.length || input.ids.length > 500 ||
      input.ids.some(identity => typeof identity !== "string") || new Set(input.ids).size !== input.ids.length) {
      throw new InputError("请选择 1–500 个不同的账号建立授权队列。");
    }
    const { rows, revision } = await readVault(root);
    if (input.revision !== revision) throw conflict();
    const indexed = new Map(rows.map(row => [identify(row.email), row]));
    return input.ids.map(identity => {
      const row = indexed.get(identity);
      if (!row) throw conflict();
      if (row.meta?.disabled) throw new InputError("请先恢复选中的暂停账号，再建立授权队列。");
      return { email: row.email, label: `${maskedEmail(row.email)} #${slot(row.email).slice(1, 7)}` };
    });
  }

  async function apply(input) {
    const { action, revision, group, ids } = input || {};
    const fields = new Map([
      ["import", ["emails", "group", "updateCredentials"]], ["meta", ["ids", "tags", "note"]], ["group", ["ids", "group"]],
      ["tags", ["ids", "tags", "mode"]],
      ["pause", ["ids"]], ["resume", ["ids"]], ["remove", ["ids"]], ["sync", []],
    ]).get(action);
    if (!fields || Object.keys(input).some(field => !["action", "revision", ...fields].includes(field))) throw new InputError("不支持的操作或字段。");
    if (action === "import" && input.updateCredentials !== undefined && typeof input.updateCredentials !== "boolean") throw new InputError("更新登录资料选项需要布尔值。");
    if (fields.includes("group") && !["normal", "burner"].includes(group)) throw new InputError("请选择有效分组。");
    if (fields.includes("ids") && (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== "string"))) {
      throw new InputError("请选择 1–500 个账号。");
    }
    const batch = action === "import" ? parseImport(input.emails, group) : null;
    const result = await changeVault(root, revision, async rows => {
      if (action === "import" || action === "sync") {
        const incoming = batch ?? await sourceAccounts(root).catch(() => {
          throw new InputError("无法读取原号池。请检查 v1 格式、邮箱、文件大小和 master.key 是否匹配。");
        });
        if (!incoming) throw new InputError("未找到本机 GPTFree 号池。请检查数据目录或手动登记邮箱。");
        const known = new Map(rows.map(row => [row.email.toLowerCase(), row]));
        const submitted = new Set();
        const before = rows.length;
        let updated = 0;
        const addedAt = new Date().toISOString();
        for (const account of incoming) {
          if (submitted.has(account.email)) continue;
          submitted.add(account.email);
          const existing = known.get(account.email);
          if (existing) {
            if (action === "import" && input.updateCredentials && account.credentials) {
              const credentials = { ...existing.credentials, ...account.credentials };
              if (JSON.stringify(credentials) !== JSON.stringify(existing.credentials)) {
                existing.credentials = credentials;
                delete existing.maintenance;
                updated++;
              }
            }
            continue;
          }
          const row = { email: account.email, group: account.group, addedAt, meta: normalizeAccountMeta(account),
            ...(account.credentials ? { credentials: account.credentials } : {}) };
          known.set(account.email, row);
          rows.push(row);
        }
        if (rows.length > MAX_RECORDS) throw new InputError("账号池最多可登记 1000 个账号。");
        return { changed: rows.length - before + updated, skipped: incoming.length - (rows.length - before) - updated,
          ...(updated ? { updated } : {}) };
      }
      const selected = new Set(ids);
      const targets = rows.filter(row => selected.has(identify(row.email)));
      if (targets.length !== selected.size) throw conflict();
      if (action === "remove") {
        if (targets.some(row => !row.meta?.disabled)) throw new InputError("请先暂停要移除的账号。");
        const removing = new Set(targets);
        rows.splice(0, rows.length, ...rows.filter(row => !removing.has(row)));
        return { changed: targets.length };
      }
      if (action === "meta" && targets.length !== 1) throw new InputError("请逐个编辑备注和标签。");
      const tags = fields.includes("tags") ? parseTags(input.tags) : [];
      if (action === "meta" && (typeof input.note !== "string" || input.note.length > ACCOUNT_META_LIMITS.note)) {
        throw new InputError("备注最多 240 个字符。");
      }
      if (action === "tags" && (!tags.length || !["add", "remove"].includes(input.mode))) {
        throw new InputError("请选择追加或移除，并输入至少一个标签。");
      }
      const patch = action === "meta" ? { tags, note: input.note } : { disabled: action === "pause" };
      let changed = 0;
      for (const row of targets) {
        if (action === "group") {
          if (row.group === group) continue;
          row.group = group;
        } else {
          const before = normalizeAccountMeta(row.meta);
          const after = mergeAccountMeta(before, action === "tags" ? tagPatch(before, tags, input.mode) : patch);
          const releaseQuarantine = ["pause", "resume"].includes(action) && row.maintenance?.quarantinedAt;
          if (JSON.stringify(before) === JSON.stringify(after) && !releaseQuarantine) continue;
          row.meta = { ...row.meta, ...after };
          if (releaseQuarantine) delete row.maintenance;
        }
        changed++;
      }
      return { changed };
    }, async saved => {
      cached = undefined;
      pending = undefined;
      try {
        await appendAccountAudit({ action, details: { count: saved.changed, skipped: saved.skipped || undefined } }, { root });
      } catch {
        saved.warning = "账号已保存，但审计记录写入失败。请检查目录权限和审计文件大小。";
      }
    });
    if (!result) throw conflict();
    return result;
  }
  return { snapshot, apply, authorizationTargets, audit: () => readAccountAudit({ root, limit: 200 }) };
}
