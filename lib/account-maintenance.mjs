import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendAccountAudit } from "./account-audit.mjs";
import { createMaintenanceClient } from "./maintenance-client.mjs";
import { createWebQuotaClient } from "./web-quota-client.mjs";
import { WebQuotaError } from "./web-quota-worker.mjs";
import { quotaIssues } from "./image-quota.mjs";
import { changeVault, readVault } from "./pool-vault.mjs";
import { optionalFile } from "./local-file.mjs";
import { acquireAccountLease, releaseAccountLease } from "./account-lease.mjs";
import { credentialExpiration, refreshWindowMs } from "./account-credentials.mjs";

export const maintenanceDefaults = Object.freeze({ enabled: false, intervalMinutes: 30, refreshTokens: true,
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann", invalidPolicy: "quarantine", invalidThreshold: 3, invalidGraceHours: 24, removeAfterDays: 7 });

export class MaintenanceError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export async function readMaintenanceSettings(root) {
  const source = await optionalFile(join(root, "maintenance-settings.json"), 8192);
  if (source === null) return { settings: { ...maintenanceDefaults }, revision: "" };
  const value = JSON.parse(source);
  if (typeof value.revision !== "string" || value.revision.length > 80) throw new Error("Invalid maintenance settings");
  return { settings: settings(value.settings), revision: value.revision };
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

export function createAccountMaintenance(root, { client = createMaintenanceClient(), now = Date.now, initialDelayMs = 2000,
  loginClient = createWebQuotaClient(root, { now }), quotaClient = loginClient } = {}) {
  const configPath = join(root, "maintenance-settings.json");
  let timer;
  let pending;
  let controller;
  let stopped = false;
  let started = false;
  let mutations = Promise.resolve();
  let configuration = { ...maintenanceDefaults };
  let runtime = { running: false, mode: null, lastRunAt: null, lastFinishedAt: null, nextRunAt: null, summary: null, error: null };

  async function readSettings() {
    return readMaintenanceSettings(root);
  }

  function mutate(change, signal) {
    const pendingMutation = mutations.then(() => applyMutation(change, signal));
    mutations = pendingMutation.catch(() => {});
    return pendingMutation;
  }

  async function applyMutation(change, signal) {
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
    return acquireAccountLease(root, controller.signal);
  }

  async function release(nonce) {
    await releaseAccountLease(root, nonce);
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
    return { ...value, ...runtime, summary: runtime.summary ? { ...runtime.summary } : null };
  }

  async function processAccount(account, config, signal, quotaOnly = false, authenticate = false) {
    let expected = credentialsKey(account);
    const browserTransport = Boolean(account.credentials?.webSession || account.credentials?.sessionToken && !account.credentials?.accessToken && !account.credentials?.webAccessToken);
    const transport = authenticate ? loginClient : quotaOnly && !browserTransport ? quotaClient : client;
    const outcome = await transport.maintain(account, { signal, refreshTokens: config.refreshTokens, clientId: config.clientId, quotaOnly, allowPassword: authenticate,
      async onWebLogin(credentials) {
        const result = await mutate(rows => {
          const row = rows.find(item => item.email === account.email);
          if (!row || credentialsKey(row) !== expected) return { changed: 0, skipped: true };
          row.credentials = { ...row.credentials, ...credentials };
          return { changed: 1 };
        }, signal);
        if (result.skipped) throw new MaintenanceError("账号凭据已改变，已停止写入本次网页登录结果。", 409);
        account.credentials = { ...account.credentials, ...credentials };
        expected = credentialsKey(account);
      },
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
      if (!latest.settings.enabled && !quotaOnly) return { changed: 0, skipped: true };
      config = quotaOnly ? { ...latest.settings, refreshTokens: false, invalidPolicy: "keep" } : latest.settings;
      const index = rows.findIndex(item => item.email === account.email);
      const row = rows[index];
      if (!row || credentialsKey(row) !== expected || (row.meta?.disabled && !row.maintenance?.quarantinedAt)) return { changed: 0, skipped: true };
      const previous = row.maintenance || {};
      const webOutcome = outcome.credentialSource === "web";
      const authorization = previous.credentialSource === "web" ? previous.authorization || {} : previous;
      const invalid = !webOutcome && outcome.status === "invalid";
      const invalidCount = webOutcome ? previous.invalidCount || 0 : invalid ? (previous.invalidCount || 0) + (quotaOnly ? 0 : 1) : 0;
      const firstInvalidAt = webOutcome ? previous.firstInvalidAt || null : invalid ? previous.firstInvalidAt || (quotaOnly ? null : checkedAt) : null;
      const quotaFailure = outcome.status === "quota-unknown" && Object.hasOwn(quotaIssues, outcome.quotaIssue) && outcome.quotaIssue !== "not-reported";
      const backoff = outcome.status === "rate-limited" || outcome.quotaIssue === "rate-limited" ? Date.parse(outcome.retryAt) : NaN;
      const interval = config.intervalMinutes * 60000;
      const failures = quotaFailure || ["transient-error", "blocked", "rate-limited", "unsupported-response"].includes(outcome.status) ? (previous.failures || 0) + 1 : 0;
      let nextMs = Math.max(now() + interval * Math.min(16, 2 ** Math.min(failures, 4)), Number.isFinite(backoff) ? backoff : 0);
      if (!quotaFailure && config.refreshTokens && row.credentials?.refreshToken && ["healthy", "limited", "quota-unknown"].includes(outcome.status)) {
        const refreshAt = credentialExpiration(row.credentials) - refreshWindowMs;
        nextMs = Math.min(nextMs, Math.max(now() + 60000, refreshAt));
      }
      row.maintenance = { status: outcome.status, checkedAt, nextCheckAt: new Date(nextMs).toISOString(), invalidCount, firstInvalidAt,
        ...(webOutcome ? { credentialSource: "web", authorization: { status: authorization.status || null,
          checkedAt: authorization.checkedAt || null, nextCheckAt: authorization.nextCheckAt || null } } : {}),
        failures, reason: invalid ? outcome.reason : null, refreshedAt: outcome.refreshed ? checkedAt : previous.refreshedAt || null,
        imageQuota: Number.isSafeInteger(outcome.imageQuota) ? outcome.imageQuota : null, restoreAt: outcome.restoreAt || null,
        ...(outcome.passwordAttempted || previous.webLoginAttemptedAt ? { webLoginAttemptedAt: outcome.passwordAttempted ? checkedAt : previous.webLoginAttemptedAt } : {}),
        quotaIssue: Object.hasOwn(quotaIssues, outcome.quotaIssue) ? outcome.quotaIssue : null,
        retryAt: outcome.retryAt || null, quarantinedAt: previous.quarantinedAt || null };
      const confirmed = invalid && invalidCount >= config.invalidThreshold && now() - Date.parse(firstInvalidAt) >= config.invalidGraceHours * 3600000;
      if (!quotaOnly && !webOutcome && ["healthy", "limited", "quota-unknown"].includes(outcome.status) && previous.quarantinedAt && row.meta?.disabledAt === previous.quarantinedAt) {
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
      return { changed: 1, status: outcome.status, quotaIssue: outcome.quotaIssue, refreshed: !!outcome.refreshed, authenticated: !!outcome.authenticated, quarantined, removed: !!mayRemove };
    }, signal);
  }

  async function sweep(force, quotaOnly, authenticate) {
    const current = await readSettings();
    configuration = current.settings;
    if ((!configuration.enabled && !quotaOnly) || stopped) return;
    const owner = await lease();
    if (!owner.acquired) { runtime.error = "另一个管理服务正在维护此账号库，已跳过。"; return; }
    runtime.lastRunAt = new Date(now()).toISOString();
    runtime.lastFinishedAt = null;
    try {
      const accounts = (await readVault(root)).rows;
      const summary = { total: accounts.length, processed: 0, checked: 0, skipped: 0, awaitingAuthorization: accounts.filter(account =>
        !account.credentials?.accessToken && !account.credentials?.refreshToken && !account.credentials?.sessionToken && !account.credentials?.webAccessToken && !account.credentials?.webSession).length,
        healthy: 0, quotaKnown: 0, quotaUnknown: 0, refreshed: 0, authenticated: 0, invalid: 0, failed: 0, quarantined: 0, removed: 0 };
      runtime.summary = { ...summary };
      const due = account => {
        const cooling = ["invalid", "reauth-required", "identity-mismatch", "blocked", "rate-limited", "transient-error", "unsupported-response"].includes(account.maintenance?.status) ||
          (Object.hasOwn(quotaIssues, account.maintenance?.quotaIssue) && account.maintenance.quotaIssue !== "not-reported");
        const awaitingLogin = account.maintenance?.status === "login-required" && !account.credentials?.accessToken && !account.credentials?.refreshToken && !account.credentials?.sessionToken && !account.credentials?.webAccessToken && !account.credentials?.webSession;
        const lastLogin = Date.parse(account.maintenance?.webLoginAttemptedAt);
        const loginTransition = authenticate && account.credentials?.password &&
          (awaitingLogin || ["invalid", "reauth-required", "identity-mismatch"].includes(account.maintenance?.status) || account.maintenance?.quotaIssue === "access-denied") &&
          (!Number.isFinite(lastLogin) || Math.max(lastLogin + 60000, Date.parse(account.maintenance?.nextCheckAt) || 0) <= now());
        return account.credentials && !(account.meta?.disabled && !account.maintenance?.quarantinedAt) &&
          (!awaitingLogin || authenticate) &&
          !((!force || cooling) && !loginTransition && Date.parse(account.maintenance?.nextCheckAt) > now()) &&
          !(force && !loginTransition && Date.parse(account.maintenance?.checkedAt) > now() - 60000);
      };
      if (authenticate && accounts.some(due)) await loginClient.prepare({ signal: controller.signal });
      else if (quotaOnly && accounts.some(account => due(account) && !account.credentials?.webSession && (account.credentials?.accessToken || account.credentials?.webAccessToken))) {
        await quotaClient.prepare?.({ signal: controller.signal });
      }
      const queue = accounts.values();
      let stopLogin = false;
      async function worker() {
        for (const queued of queue) {
          try {
            controller.signal.throwIfAborted();
            if (stopLogin || !due(queued)) { summary.skipped++; continue; }
            const latest = await readSettings();
            configuration = latest.settings;
            if (!configuration.enabled && !quotaOnly) break;
            const account = quotaOnly ? queued : (await readVault(root)).rows.find(row => row.email === queued.email);
            if (!account || !due(account)) { summary.skipped++; continue; }
            const awaitingWebLogin = !account.credentials?.accessToken && !account.credentials?.refreshToken && !account.credentials?.sessionToken && !account.credentials?.webAccessToken && !account.credentials?.webSession;
            const result = await processAccount(account, quotaOnly ? { ...configuration, refreshTokens: false } : configuration, controller.signal, quotaOnly, authenticate);
            if (result.skipped) { summary.skipped++; continue; }
            summary.checked++;
            if (["healthy", "limited"].includes(result.status)) summary.quotaKnown++;
            if (result.status === "quota-unknown") summary.quotaUnknown++;
            if (["healthy", "limited", "quota-unknown"].includes(result.status)) summary.healthy++;
            else if (result.status === "invalid") summary.invalid++;
            else if (result.status !== "login-required" || authenticate) summary.failed++;
            if (result.authenticated) {
              summary.authenticated++;
              if (awaitingWebLogin) {
                summary.awaitingAuthorization = Math.max(0, summary.awaitingAuthorization - 1);
              }
            }
            if (authenticate && ["region-unsupported", "network-configuration"].includes(result.quotaIssue)) {
              stopLogin = true;
              runtime.error = `${quotaIssues[result.quotaIssue]}。本轮已停止继续登录其他账号，未查询的账号不记为零。`;
            }
            if (result.refreshed) summary.refreshed++;
            if (result.quarantined) summary.quarantined++;
            if (result.removed) summary.removed++;
            runtime.summary = { ...summary };
            await delay(100, controller.signal);
          } finally {
            summary.processed++;
            runtime.summary = { ...summary };
          }
        }
      }
      const workers = Array.from({ length: quotaOnly ? Math.min(2, accounts.length) : 1 }, () => worker());
      const results = await Promise.allSettled(workers);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      runtime.summary = summary;
      if (!stopLogin) runtime.error = null;
      if (summary.checked) {
        try { await appendAccountAudit({ action: "maintenance", details: { count: summary.checked, updated: summary.refreshed, removed: summary.removed } }, { root }); }
        catch { runtime.error = "维护已完成，但操作记录写入失败。"; }
      }
    } finally { runtime.lastFinishedAt = new Date(now()).toISOString(); await release(owner.nonce); }
  }

  function run(force = false, quotaOnly = false, authenticate = false) {
    if (pending) return pending;
    if (stopped) return Promise.resolve();
    clearTimeout(timer);
    controller = new AbortController();
    runtime.running = true;
    runtime.mode = authenticate ? "login-quota" : quotaOnly ? "quota" : "maintenance";
    runtime.nextRunAt = null;
    pending = sweep(force, quotaOnly, authenticate).catch(error => {
      if (!controller.signal.aborted) runtime.error = error instanceof MaintenanceError || error instanceof WebQuotaError ? error.message : "维护未完成，请检查账号库、维护设置和本地文件权限。";
    }).finally(() => {
      pending = undefined;
      runtime.running = false;
      schedule();
    });
    return pending;
  }

  return { status, saveSettings, run, checkQuota: () => run(true, true), loginAndCheckQuota: () => run(true, true, true),
    cancel() { if (pending) { runtime.error = "任务已取消；已完成的查询和已保存的网页登录凭据会保留。"; controller?.abort(); } },
    start() { if (!started && !stopped) { started = true; schedule(initialDelayMs); } },
    async close() { stopped = true; clearTimeout(timer); controller?.abort(); await pending; },
  };
}
