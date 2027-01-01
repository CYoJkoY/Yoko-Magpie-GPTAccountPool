import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendAccountAudit } from "./account-audit.mjs";
import { createMaintenanceClient } from "./maintenance-client.mjs";
import { changeVault, readVault } from "./pool-vault.mjs";
import { optionalFile } from "./local-file.mjs";

export const maintenanceDefaults = Object.freeze({ enabled: false, intervalMinutes: 30, refreshTokens: true,
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann", invalidPolicy: "quarantine", invalidThreshold: 3, invalidGraceHours: 24, removeAfterDays: 7 });

export class MaintenanceError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function settings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !Object.hasOwn(maintenanceDefaults, key))) {
    throw new MaintenanceError("维护设置含不支持的字段。");
  }
  const result = { ...maintenanceDefaults, ...value };
  for (const key of ["enabled", "refreshTokens"]) if (typeof result[key] !== "boolean") throw new MaintenanceError("开关设置需要布尔值。");
  for (const [key, min, max] of [["intervalMinutes", 5, 1440], ["invalidThreshold", 2, 20], ["invalidGraceHours", 1, 720], ["removeAfterDays", 1, 365]]) {
    if (!Number.isSafeInteger(result[key]) || result[key] < min || result[key] > max) throw new MaintenanceError("维护间隔、失效次数或保留时间超出允许范围。");
  }
  if (typeof result.clientId !== "string" || !/^[A-Za-z0-9_-]{3,120}$/.test(result.clientId)) throw new MaintenanceError("OAuth 客户端 ID 格式不正确。");
  if (!["keep", "quarantine", "remove"].includes(result.invalidPolicy)) throw new MaintenanceError("请选择有效的失效账号处理策略。");
  return result;
}

const credentialsKey = row => JSON.stringify(row.credentials || {});
const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener("abort", abort); resolve(); }
  function abort() { clearTimeout(timer); reject(signal.reason); }
  signal?.addEventListener("abort", abort, { once: true });
});

export function createAccountMaintenance(root, { client = createMaintenanceClient(), now = Date.now, initialDelayMs = 2000 } = {}) {
  const configPath = join(root, "maintenance-settings.json");
  const leasePath = join(root, ".maintenance.lock");
  let timer;
  let pending;
  let controller;
  let stopped = false;
  let started = false;
  let configuration = { ...maintenanceDefaults };
  let runtime = { running: false, lastRunAt: null, nextRunAt: null, summary: null, error: null };

  async function readSettings() {
    const source = await optionalFile(configPath, 8192);
    if (source === null) return { settings: { ...maintenanceDefaults }, revision: "" };
    const value = JSON.parse(source);
    if (typeof value.revision !== "string" || value.revision.length > 80) throw new Error("Invalid maintenance settings");
    return { settings: settings(value.settings), revision: value.revision };
  }

  async function mutate(change, signal) {
    for (let attempt = 0; attempt < 100; attempt++) {
      signal?.throwIfAborted();
      const current = await readVault(root);
      const result = await changeVault(root, current.revision, change);
      if (result) return result;
      await delay(50, signal);
    }
    throw new MaintenanceError("账号库正忙，请稍后重试。", 409);
  }

  async function lease() {
    const nonce = randomUUID();
    return mutate(async () => {
      const source = await optionalFile(leasePath, 1024);
      if (source) {
        const owner = JSON.parse(source);
        if (!Number.isInteger(owner.pid) || owner.pid < 1) throw new Error("Invalid maintenance lease");
        try { process.kill(owner.pid, 0); return { changed: 0, acquired: false }; }
        catch (error) { if (error.code !== "ESRCH") return { changed: 0, acquired: false }; }
        await rm(leasePath);
      }
      await writeFile(leasePath, JSON.stringify({ pid: process.pid, nonce }), { flag: "wx", mode: 0o600 });
      return { changed: 0, acquired: true, nonce };
    }, controller.signal);
  }

  async function release(nonce) {
    const source = await optionalFile(leasePath, 1024);
    if (source && JSON.parse(source).nonce === nonce) await rm(leasePath);
  }

  function schedule(ms = 30000) {
    clearTimeout(timer);
    if (stopped || !started) return;
    runtime.nextRunAt = configuration.enabled ? new Date(now() + ms).toISOString() : null;
    timer = setTimeout(() => { void run().catch(() => {}); }, ms);
    timer.unref?.();
  }

  async function saveSettings(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["settings", "revision"].includes(key)) || typeof input.revision !== "string") {
      throw new MaintenanceError("维护设置需要版本号及设置内容。");
    }
    const value = settings(input.settings);
    await mutate(async () => {
      const current = await readSettings();
      if (current.revision !== input.revision) throw new MaintenanceError("设置已被更新，请重新打开设置后再保存。", 409);
      const revision = randomUUID();
      const temp = join(root, `.maintenance-${revision}.tmp`);
      try {
        await writeFile(temp, JSON.stringify({ revision, settings: value }), { flag: "wx", mode: 0o600 });
        await rename(temp, configPath);
      } finally { await rm(temp, { force: true }); }
      return { changed: 0 };
    });
    configuration = value;
    controller?.abort();
    let warning;
    try { await appendAccountAudit({ action: "maintenance-settings", details: { count: 1 } }, { root }); }
    catch { warning = "设置已保存，但操作记录写入失败。"; }
    schedule(1000);
    return { ...await status(), warning };
  }

  async function status() {
    const value = await readSettings();
    return { ...value, ...runtime };
  }

  async function processAccount(account, config, signal) {
    let expected = credentialsKey(account);
    const outcome = await client.maintain(account, { signal, refreshTokens: config.refreshTokens, clientId: config.clientId,
      async onRefresh(credentials) {
        const result = await mutate(rows => {
          const row = rows.find(item => item.email === account.email);
          if (!row || credentialsKey(row) !== expected) return { changed: 0, conflict: true };
          row.credentials = credentials;
          return { changed: 1 };
        });
        if (result.conflict) throw new MaintenanceError("账号资料已变化，本次维护结果未写入。", 409);
        account.credentials = credentials;
        expected = credentialsKey(account);
      } });
    signal.throwIfAborted();
    const checkedAt = new Date(now()).toISOString();
    return mutate(async rows => {
      const latest = await readSettings();
      if (!latest.settings.enabled) return { changed: 0, skipped: true };
      config = latest.settings;
      const index = rows.findIndex(item => item.email === account.email);
      const row = rows[index];
      if (!row || credentialsKey(row) !== expected || (row.meta?.disabled && !row.maintenance?.quarantinedAt)) return { changed: 0, skipped: true };
      const previous = row.maintenance || {};
      const invalid = outcome.status === "invalid";
      const invalidCount = invalid ? (previous.invalidCount || 0) + 1 : 0;
      const firstInvalidAt = invalid ? previous.firstInvalidAt || checkedAt : null;
      const backoff = outcome.status === "rate-limited" ? Date.parse(outcome.retryAt) : NaN;
      const interval = config.intervalMinutes * 60000;
      const failures = ["transient-error", "blocked", "rate-limited", "unsupported-response"].includes(outcome.status) ? (previous.failures || 0) + 1 : 0;
      const nextMs = Math.max(now() + interval * Math.min(16, 2 ** Math.min(failures, 4)), Number.isFinite(backoff) ? backoff : 0);
      row.maintenance = { status: outcome.status, checkedAt, nextCheckAt: new Date(nextMs).toISOString(), invalidCount, firstInvalidAt,
        failures, reason: invalid ? outcome.reason : null, refreshedAt: outcome.refreshed ? checkedAt : previous.refreshedAt || null,
        imageQuota: Number.isSafeInteger(outcome.imageQuota) ? outcome.imageQuota : null, restoreAt: outcome.restoreAt || null,
        retryAt: outcome.retryAt || null, quarantinedAt: previous.quarantinedAt || null };
      const confirmed = invalid && invalidCount >= config.invalidThreshold && now() - Date.parse(firstInvalidAt) >= config.invalidGraceHours * 3600000;
      if (["healthy", "limited", "quota-unknown"].includes(outcome.status) && previous.quarantinedAt && row.meta?.disabledAt === previous.quarantinedAt) {
        row.meta = { ...row.meta, disabled: false, disabledAt: null };
        row.maintenance.quarantinedAt = null;
      }
      let quarantined = false;
      if (confirmed && config.invalidPolicy !== "keep" && !row.meta?.disabled) {
        row.meta = { ...row.meta, disabled: true, disabledAt: checkedAt };
        row.maintenance.quarantinedAt = checkedAt;
        quarantined = true;
      }
      const mayRemove = confirmed && config.invalidPolicy === "remove" && previous.quarantinedAt &&
        row.meta?.disabledAt === previous.quarantinedAt && now() - Date.parse(previous.quarantinedAt) >= config.removeAfterDays * 86400000;
      if (mayRemove) rows.splice(index, 1);
      return { changed: 1, status: outcome.status, refreshed: !!outcome.refreshed, quarantined, removed: !!mayRemove };
    }, signal);
  }

  async function sweep(force) {
    const current = await readSettings();
    configuration = current.settings;
    if (!configuration.enabled || stopped) return;
    const owner = await lease();
    if (!owner.acquired) { runtime.error = "另一个管理服务正在维护此账号库，已跳过。"; return; }
    try {
      const summary = { checked: 0, skipped: 0, healthy: 0, refreshed: 0, invalid: 0, failed: 0, quarantined: 0, removed: 0 };
      const accounts = (await readVault(root)).rows;
      const due = account => {
        const cooling = ["invalid", "blocked", "rate-limited", "transient-error", "unsupported-response"].includes(account.maintenance?.status);
        return account.credentials && !(account.meta?.disabled && !account.maintenance?.quarantinedAt) &&
          !((!force || cooling) && Date.parse(account.maintenance?.nextCheckAt) > now()) &&
          !(force && Date.parse(account.maintenance?.checkedAt) > now() - 60000);
      };
      for (const queued of accounts) {
        controller.signal.throwIfAborted();
        if (!due(queued)) { summary.skipped++; continue; }
        const latest = await readSettings();
        configuration = latest.settings;
        if (!configuration.enabled) break;
        const account = (await readVault(root)).rows.find(row => row.email === queued.email);
        if (!account || !due(account)) { summary.skipped++; continue; }
        const result = await processAccount(account, configuration, controller.signal);
        if (result.skipped) { summary.skipped++; continue; }
        summary.checked++;
        if (result.status === "healthy" || result.status === "limited") summary.healthy++;
        else if (result.status === "invalid") summary.invalid++;
        else summary.failed++;
        if (result.refreshed) summary.refreshed++;
        if (result.quarantined) summary.quarantined++;
        if (result.removed) summary.removed++;
        runtime.summary = { ...summary };
        await delay(100, controller.signal);
      }
      runtime.summary = summary;
      runtime.error = null;
      if (summary.checked) {
        try { await appendAccountAudit({ action: "maintenance", details: { count: summary.checked, updated: summary.refreshed, removed: summary.removed } }, { root }); }
        catch { runtime.error = "维护已完成，但操作记录写入失败。"; }
      }
    } finally { await release(owner.nonce); }
  }

  function run(force = false) {
    if (pending) return pending;
    if (stopped) return Promise.resolve();
    clearTimeout(timer);
    controller = new AbortController();
    runtime.running = true;
    runtime.lastRunAt = new Date(now()).toISOString();
    runtime.nextRunAt = null;
    pending = sweep(force).catch(error => {
      if (!controller.signal.aborted) runtime.error = error instanceof MaintenanceError ? error.message : "维护未完成，请检查账号库、维护设置和本地文件权限。";
    }).finally(() => {
      pending = undefined;
      runtime.running = false;
      schedule();
    });
    return pending;
  }

  return { status, saveSettings, run,
    start() { if (!started && !stopped) { started = true; schedule(initialDelayMs); } },
    async close() { stopped = true; clearTimeout(timer); controller?.abort(); await pending; },
  };
}
