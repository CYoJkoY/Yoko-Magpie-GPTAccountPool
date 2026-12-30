import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileStamp } from "./file-stamp.mjs";
import { accountHealth } from "./account-health.mjs";
import { ACCOUNT_META_LIMITS, mergeAccountMeta, normalizeAccountMeta } from "./account-meta.mjs";
import { appendAccountAudit, readAccountAudit } from "./account-audit.mjs";
import { changeVault, MAX_RECORDS, optionalFile, poolDir, readVault, sourceAccounts } from "./pool-vault.mjs";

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

async function ledger(root) {
  try {
    const source = await optionalFile(join(root, "pool-stats.json"));
    if (source === null) return { accounts: {} };
    const data = JSON.parse(source);
    if (data.version !== 1 || !data.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts)) throw new Error();
    return { accounts: data.accounts };
  } catch {
    return { accounts: {}, warning: "无法读取本地统计，已保留账号列表。请检查 pool-stats.json。" };
  }
}

function publicRow(row, id, stats = row, nowMs = Date.now(), key = slot(row.email)) {
  const [name, domain] = row.email.split("@");
  const meta = normalizeAccountMeta(row.meta);
  const imageQuota = Number.isFinite(stats.imageQuota) && stats.imageQuota >= 0 ? stats.imageQuota : null;
  const quotaStatus = meta.disabled ? "paused" : stats.quotaError || stats.quotaErrorCode ? "error" : imageQuota === 0 ? "limited" :
    imageQuota === null ? "unchecked" : "available";
  const account = {
    id, email: `${name.length > 2 ? name.slice(0, 2) : ""}***@${domain}`, slot: key.slice(1, 7),
    group: row.group === "normal" ? "normal" : "burner", meta, addedAt: iso(row.addedAt),
    imageQuota, quotaStatus, quotaCheckedAt: iso(stats.quotaCheckedAt || row.quotaCheckedAt),
    successCalls: count(stats.successCalls), failCalls: count(stats.failCalls),
    lastUsedAt: iso(stats.lastUsedAt || row.lastUsedAt),
  };
  account.health = accountHealth({
    ...account, consecutiveFails: count(stats.consecutiveFails ?? row.consecutiveFails),
    deadReason: !!(stats.quotaDeadAt || stats.deadAt || row.deadReason),
    failCooldownUntil: iso(stats.cooldownUntil), textLimitedUntil: iso(stats.textLimitedUntil),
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

function parseEmails(input) {
  if (typeof input !== "string") throw new InputError("请每行填写一个邮箱。");
  const lines = input.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean);
  if (!lines.length || lines.length > 500) throw new InputError("每次可登记 1–500 行。");
  const invalid = lines.findIndex(line => line.length > 254 || line.includes("----") || !/^[a-z0-9._+%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(line));
  if (invalid >= 0) throw new InputError(`第 ${invalid + 1} 个邮箱格式不正确。只填写邮箱，不要附带密码或令牌。`);
  return lines;
}

function editPatch(input) {
  const { note, tags } = input;
  if (typeof note !== "string" || note.length > ACCOUNT_META_LIMITS.note) throw new InputError("备注最多 240 个字符。");
  if (typeof tags !== "string") throw new InputError("请用逗号分隔标签。");
  const parts = tags.split(/[,，]/).map(tag => tag.trim().replace(/\s+/g, " ")).filter(Boolean);
  if (parts.some(tag => tag.length > ACCOUNT_META_LIMITS.tag) || new Set(parts.map(tag => tag.toLowerCase())).size > ACCOUNT_META_LIMITS.tags) {
    throw new InputError("最多 12 个不同标签，每个最多 24 个字符。");
  }
  return { note, tags: parts };
}

export function createManager(root = poolDir(), { now = Date.now } = {}) {
  const salt = randomBytes(32);
  const identify = email => createHmac("sha256", salt).update(email).digest("hex").slice(0, 32);
  const files = ["manager.enc.json", "manager.key", "pool-stats.json"].map(name => join(root, name));
  const stamp = () => files.map((file, index) => fileStamp(file, index === 2)).join("|");
  let cached;
  let pending;
  async function buildSnapshot(signature, nowMs) {
    const [{ rows, revision }, stats] = await Promise.all([readVault(root), ledger(root)]);
    let expiresAt = Infinity;
    const accounts = rows.map(row => {
      const key = slot(row.email);
      const values = stats.accounts[key];
      for (const time of [values?.cooldownUntil, values?.textLimitedUntil]) {
        const expiry = Date.parse(time);
        if (expiry > nowMs) expiresAt = Math.min(expiresAt, expiry);
      }
      return publicRow(row, identify(row.email), values, nowMs, key);
    });
    const value = freezeSnapshot({
      revision, warning: stats.warning, registeredCount: rows.length,
      accounts,
    });
    if (signature === stamp()) cached = { signature, nowMs, expiresAt, value };
    return value;
  }
  function snapshot() {
    if (pending) return pending;
    let signature;
    try {
      signature = stamp();
    } catch (error) {
      cached = undefined;
      return Promise.reject(error);
    }
    const nowMs = now();
    if (cached?.signature === signature && nowMs >= cached.nowMs && nowMs < cached.expiresAt) return Promise.resolve(cached.value);
    cached = undefined;
    pending = buildSnapshot(signature, nowMs).finally(() => { pending = undefined; });
    return pending;
  }

  async function apply(input) {
    const { action, revision, group, ids } = input || {};
    const fields = new Map([
      ["import", ["emails", "group"]], ["meta", ["ids", "tags", "note"]], ["group", ["ids", "group"]],
      ["pause", ["ids"]], ["resume", ["ids"]], ["remove", ["ids"]], ["sync", []],
    ]).get(action);
    if (!fields || Object.keys(input).some(field => !["action", "revision", ...fields].includes(field))) throw new InputError("不支持的操作或字段。");
    if (fields.includes("group") && !["normal", "burner"].includes(group)) throw new InputError("请选择有效分组。");
    if (fields.includes("ids") && (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== "string"))) {
      throw new InputError("请选择 1–500 个账号。");
    }
    const result = await changeVault(root, revision, async rows => {
      if (action === "import" || action === "sync") {
        const incoming = action === "import" ? parseEmails(input.emails).map(email => ({ email, group })) : await sourceAccounts(root).catch(() => {
          throw new InputError("无法读取原号池。请确认它是 v1 格式，且 master.key 与号池匹配。");
        });
        if (!incoming) throw new InputError("未找到本机 GPTFree 号池。请检查数据目录或手动登记邮箱。");
        const known = new Set(rows.map(row => row.email.toLowerCase()));
        const before = rows.length;
        for (const account of incoming) {
          if (known.has(account.email)) continue;
          known.add(account.email);
          rows.push({ ...account, addedAt: new Date().toISOString(), meta: normalizeAccountMeta() });
        }
        if (rows.length > MAX_RECORDS) throw new InputError("账号池最多可登记 1000 个账号。");
        return { changed: rows.length - before, skipped: incoming.length - (rows.length - before) };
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
      const patch = action === "meta" ? editPatch(input) : { disabled: action === "pause" };
      let changed = 0;
      for (const row of targets) {
        if (action === "group") {
          if (row.group === group) continue;
          row.group = group;
        } else {
          const before = normalizeAccountMeta(row.meta);
          const after = mergeAccountMeta(before, patch);
          if (JSON.stringify(before) === JSON.stringify(after)) continue;
          row.meta = { ...row.meta, ...after };
        }
        changed++;
      }
      return { changed };
    });
    if (!result) throw conflict();
    if (result.changed) {
      try {
        await appendAccountAudit({ action, details: { count: result.changed } }, { root });
      } catch {
        result.warning = "账号已保存，但审计记录写入失败。请检查目录权限。";
      }
    }
    return result;
  }
  return { snapshot, apply, audit: () => readAccountAudit({ root, limit: 200 }) };
}
