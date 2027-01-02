import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readVault } from "./pool-vault.mjs";
import { accountEligibility, webEligibility } from "./pool-runtime.mjs";
import { createPoolProvider } from "./pool-provider.mjs";
import { poolMarker, providerID, providerName, ProviderError } from "./provider-config.mjs";
import { isWebImageModel } from "./web-image-models.mjs";

export function createPoolConnection(root, { hooks = createPoolProvider(root), now = Date.now, retryDelays = [1000, 5000, 15000],
  reconcileMs = 60000 } = {}) {
  let client, outsideScope, signature, syncedAt, failure, checking, checkResult, checkedFingerprint, timer, reconcileTimer;
  let pending = Promise.resolve(), attempt = 0, closed = false;

  async function inventory() {
    const { rows } = await readVault(root);
    const reasons = {}, webReasons = {}, eligibility = [];
    for (const row of rows) {
      const reason = accountEligibility(row, now());
      reasons[reason] = (reasons[reason] || 0) + 1;
      const webReason = webEligibility(row, now());
      webReasons[webReason] = (webReasons[webReason] || 0) + 1;
      eligibility.push([row.email, reason, webReason]);
    }
    const eligible = reasons.eligible || 0;
    const fingerprint = createHash("sha256").update(JSON.stringify(rows.map(row => [row.email, row.credentials]))).digest("hex");
    const checkFingerprint = createHash("sha256").update(fingerprint).update(JSON.stringify(eligibility)).digest("hex");
    return { total: rows.length, eligible, webEligible: webReasons.eligible || 0, reasons, webReasons, fingerprint, checkFingerprint };
  }

  function attach(context) {
    if (!context?.client?.auth || typeof context.client.auth.set !== "function" || client === context.client || closed) return;
    client = context.client;
    outsideScope = AsyncLocalStorage.snapshot();
    signature = undefined;
    failure = undefined;
    attempt = 0;
    scheduleReconciliation();
  }

  function scheduleReconciliation() {
    if (closed || !client || reconcileTimer || reconcileMs <= 0) return;
    reconcileTimer = setTimeout(async () => {
      reconcileTimer = undefined;
      await sync();
      scheduleReconciliation();
    }, reconcileMs);
    reconcileTimer.unref?.();
  }

  function retry() {
    if (timer || closed || attempt >= retryDelays.length) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, retryDelays[attempt++]);
    timer.unref?.();
  }

  async function synchronize(force) {
    if (closed) return;
    try {
      const target = client;
      const accounts = await inventory();
      if (closed || target !== client) return;
      if (!client || !accounts.total) {
        clearTimeout(timer);
        timer = undefined;
        if (!accounts.total) signature = checkResult = undefined;
        return;
      }
      if (!force && signature === accounts.fingerprint && !failure) return;
      checkResult = undefined;
      await outsideScope(() => client.auth.set({ path: { id: providerID }, body: {
        type: "api", key: poolMarker, accountId: `${providerName} · ${accounts.total} 个已登记账号`,
      } }));
      if (closed || target !== client) return;
      signature = accounts.fingerprint;
      syncedAt = new Date(now()).toISOString();
      failure = undefined;
      attempt = 0;
      clearTimeout(timer);
      timer = undefined;
    } catch {
      failure = "无法同步 Magpie 的供应商连接。账号已保留，请重新接入或重新加载插件。";
      retry();
    }
  }

  function sync({ force = false } = {}) {
    pending = pending.then(() => synchronize(force));
    return pending;
  }

  async function status() {
    try {
      const { fingerprint, checkFingerprint, ...accounts } = await inventory();
      if (signature !== fingerprint || checkedFingerprint !== checkFingerprint) checkResult = undefined;
      return { providerID, name: providerName, native: Boolean(client) && !closed, accounts,
        state: !client || closed ? "unavailable" : !accounts.total ? "empty" : failure ? "error" :
          signature === fingerprint ? "synced" : "pending",
        syncedAt: syncedAt || null, error: failure || null,
        check: checkResult || null, checking: Boolean(checking) };
    } catch {
      return { providerID, name: providerName, native: Boolean(client) && !closed, state: "error", accounts: null,
        error: "无法读取本地账号库，请检查管理页中的文件错误。", check: null, checking: false };
    }
  }

  async function connect() {
    if (checking) return checking;
    checkResult = undefined;
    checkedFingerprint = undefined;
    checking = (async () => {
      await sync({ force: true });
      const current = await status();
      if (current.state !== "synced") return { ...current, checking: false };
      try {
        for (let verification = 0; verification < 2; verification++) {
          const before = await inventory();
          checkedFingerprint = before.checkFingerprint;
          const models = await hooks.provider.models({}, { auth: { type: "api", key: poolMarker }, refresh: true });
          const latest = await inventory();
          if (latest.checkFingerprint !== before.checkFingerprint) {
            checkResult = undefined;
            if (latest.fingerprint !== before.fingerprint) signature = undefined;
            await sync();
            if (!latest.total) break;
          } else {
            const catalog = Object.entries(models).map(([id, model]) => ({ id, name: model?.name || id,
              channel: isWebImageModel(id) ? "web-image" : model?.modalities?.output?.includes("image") ? "codex-image" : "codex",
              input: model?.modalities?.input || ["text"], output: model?.modalities?.output || ["text"], reasoning: model?.reasoning === true }));
            checkResult = catalog.length ? { ok: true, modelCount: catalog.length, models: catalog, checkedAt: new Date(now()).toISOString() } :
              { ok: false, code: "empty_catalog", error: "授权接口未返回可用模型，请检查账号权限。", checkedAt: new Date(now()).toISOString() };
            break;
          }
        }
      } catch (error) {
        await sync();
        checkResult = { ok: false, code: error instanceof ProviderError ? error.code : "check_failed",
          error: error instanceof ProviderError ? error.message : "无法检查模型，请确认网络、授权及账号库状态。",
          checkedAt: new Date(now()).toISOString() };
      }
      return { ...await status(), checking: false };
    })();
    try { return await checking; }
    finally { checking = undefined; }
  }

  return { attach, sync, status, connect, close() { closed = true; clearTimeout(timer); clearTimeout(reconcileTimer); } };
}
