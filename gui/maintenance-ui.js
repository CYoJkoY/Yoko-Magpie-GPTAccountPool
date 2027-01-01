export const maintenanceLabels = { healthy: "已验证", limited: "额度用尽", "quota-unknown": "已验证 · 额度未知", "login-required": "缺少网页登录会话",
  "reauth-required": "登录会话或令牌需更新",
  invalid: "授权失效", "identity-mismatch": "账号与令牌不符", blocked: "访问被拦截", "rate-limited": "请求受限",
  "transient-error": "连接暂时失败", "unsupported-response": "响应格式不兼容" };

export const authorizationLabels = { "authorization-required": "待 Codex OAuth 授权", unverified: "令牌待验证", verified: "近期授权已验证",
  "refresh-due": "待官方令牌续期", expired: "访问令牌已过期 · 需授权", invalid: "授权已失效", "identity-mismatch": "授权邮箱不符", "reauth-required": "需重新官方授权" };

export function setupMaintenance({ api, refresh }) {
  const byId = id => document.getElementById(id);
  const dialog = byId("maintenanceModal");
  const form = byId("maintenanceForm");
  let revision;
  let saved;
  let dirty = false;
  let waiting = false;
  let running = false;
  let timer;
  let generation = 0;
  let touched = false;
  let lastValue;
  let remoteChanged = false;
  let pollError = false;
  let resumePending = false;
  const error = text => { byId("maintenanceError").textContent = text; byId("maintenanceError").hidden = !text; };
  function controls() {
    byId("maintenanceFields").disabled = waiting;
    byId("maintenanceSave").disabled = waiting;
    byId("maintenanceReload").disabled = waiting;
    byId("maintenanceRun").disabled = waiting || dirty || remoteChanged || !saved?.enabled || running;
    byId("maintenanceQuota").disabled = waiting || dirty || remoteChanged || running;
    byId("maintenanceLoginQuota").disabled = waiting || dirty || remoteChanged || running;
    byId("maintenanceLoginQuota").textContent = running && lastValue?.mode === "login-quota" ? "正在批量登录查询…" : "批量登录并查额度";
    byId("maintenanceCancel").disabled = waiting || !running;
    byId("maintenanceQuota").textContent = running && lastValue?.mode === "quota" ? "正在查询…" : "仅查已有会话";
    const remove = form.elements.invalidPolicy.value === "remove";
    byId("removalOptions").hidden = !remove;
    byId("removalConsent").required = remove;
  }
  function showStatus(value) {
    if (value.lastFinishedAt && value.lastFinishedAt !== lastValue?.lastFinishedAt) touched = true;
    lastValue = value;
    remoteChanged = value.revision !== revision;
    running = value.running;
    const summary = value.summary;
    byId("maintenanceStatus").textContent = `${value.running ? value.mode === "login-quota" ? "正在准备环境或批量登录查询" : value.mode === "quota" ? "正在查询生图额度" : "正在维护" : value.settings.enabled ? "后台维护已启用" : "后台维护未启用"}${dirty ? " · 有未保存设置" : ""}${remoteChanged ? " · 后台设置已变更，请重读后再操作" : ""}` +
      (value.error ? ` · ${value.error}` : "");
    byId("maintenanceTelemetry").hidden = !summary;
    if (summary) {
      const total = summary.total || 0;
      byId("maintenanceProgressLabel").textContent = `本轮已处理 ${summary.processed || 0} / ${total} · 跳过 ${summary.skipped || 0}`;
      if (["quota", "login-quota"].includes(value.mode)) byId("maintenanceProgressLabel").textContent += ` · 查得额度 ${summary.quotaKnown || 0} · 额度未知 ${summary.quotaUnknown || 0}`;
      if (value.mode === "login-quota") byId("maintenanceProgressLabel").textContent += ` · 本轮登录 ${summary.authenticated || 0} · 失败 ${summary.failed || 0}`;
      byId("maintenanceProgress").max = Math.max(1, total);
      byId("maintenanceProgress").value = summary.processed || 0;
      for (const field of dialog.querySelectorAll("[data-maintenance-count]")) field.textContent = summary[field.dataset.maintenanceCount] || 0;
    }
    const time = instant => instant ? new Date(instant).toLocaleString("zh-CN", { hour12: false }) : "—";
    byId("maintenanceSchedule").textContent = `最近开始 ${time(value.lastRunAt)} · 最近结束 ${time(value.lastFinishedAt)} · 下一次扫描 ${value.settings.enabled ? time(value.nextRunAt) : "未启用"}`;
    controls();
  }
  function schedule(request, ms) {
    clearTimeout(timer);
    if (request === generation && dialog.open && !document.hidden) timer = setTimeout(() => poll(request), ms);
  }
  function settled() {
    waiting = false;
    controls();
    if (resumePending) { resumePending = false; schedule(generation, 0); }
  }
  async function poll(request) {
    try {
      const value = await api("maintenance");
      if (request !== generation || !dialog.open) return;
      showStatus(value);
      if (pollError) { pollError = false; error(""); }
      if (touched && !value.running) { touched = false; await refresh(); }
      schedule(request, value.running ? 2000 : 10000);
    } catch (failure) {
      if (request === generation && dialog.open) {
        pollError = true;
        error(failure.message + " 请重读设置后重试。");
        if (![401, 403].includes(failure.status)) schedule(request, 10000);
      }
    }
  }
  async function read() {
    const request = ++generation;
    clearTimeout(timer);
    waiting = true;
    pollError = false;
    controls();
    error("");
    try {
      const value = await api("maintenance");
      if (request !== generation || !dialog.open) return;
      revision = value.revision;
      saved = value.settings;
      for (const [key, data] of Object.entries(saved)) {
        const field = form.elements.namedItem(key);
        if (field.type === "checkbox") field.checked = data;
        else field.value = data;
      }
      dirty = false;
      byId("removalConsent").checked = false;
      form.hidden = false;
      showStatus(value);
      form.elements.namedItem("enabled").focus({ preventScroll: true });
      dialog.scrollTop = 0;
      schedule(request, value.running ? 2000 : 10000);
      return true;
    } catch (failure) { if (request === generation) error(failure.message); }
    finally { if (request === generation) settled(); }
  }
  async function openDialog(query = false) {
    dialog.showModal();
    form.hidden = true;
    byId("maintenanceTelemetry").hidden = true;
    byId("maintenanceSchedule").textContent = "";
    byId("maintenanceStatus").textContent = "正在读取设置…";
    const loaded = await read();
    if (query && loaded && dialog.open) await runCheck(true);
  }
  byId("maintenance").onclick = () => { void openDialog(); };
  byId("quotaCheck").onclick = () => { void openDialog(true); };
  form.oninput = () => { dirty = true; if (lastValue) showStatus(lastValue); else controls(); };
  form.onchange = form.oninput;
  async function save(event) {
    event.preventDefault();
    if (waiting || !form.reportValidity()) return;
    const request = ++generation;
    clearTimeout(timer);
    pollError = false;
    const settings = Object.fromEntries(Object.keys(saved).map(key => {
      const field = form.elements.namedItem(key);
      return [key, field.type === "checkbox" ? field.checked : field.type === "number" ? Number(field.value) : field.value];
    }));
    waiting = true;
    controls();
    error("");
    try {
      const value = await api("maintenance/settings", { revision, settings });
      saved = value.settings;
      revision = value.revision;
      dirty = false;
      touched = true;
      showStatus(value);
      if (value.warning) error(value.warning);
    } catch (failure) { error(failure.message + " 写入不会自动重试；请保留设置并重读确认。"); }
    finally { schedule(request, running ? 2000 : 10000); settled(); }
  }
  form.onsubmit = save;
  byId("maintenanceSave").onclick = save;
  async function runCheck(quotaOnly = false, authenticate = false) {
    if (waiting || dirty || remoteChanged || (!quotaOnly && !saved?.enabled) || running) return;
    waiting = true;
    controls();
    error("");
    try {
      await api(authenticate ? "maintenance/login-quota" : quotaOnly ? "maintenance/quota" : "maintenance/run", {});
      touched = true;
      clearTimeout(timer);
      await poll(++generation);
    } catch (failure) { error(failure.message + " 请检查任务状态，不要重复提交。"); }
    finally { settled(); }
  }
  byId("maintenanceRun").onclick = () => { void runCheck(); };
  byId("maintenanceQuota").onclick = () => { void runCheck(true); };
  byId("maintenanceLoginQuota").onclick = () => { void runCheck(true, true); };
  byId("maintenanceCancel").onclick = async () => {
    if (waiting || !running) return;
    waiting = true;
    controls();
    try { await api("maintenance/cancel", {}); clearTimeout(timer); await poll(++generation); }
    catch (failure) { error(failure.message); }
    finally { settled(); }
  };
  byId("maintenanceReload").onclick = read;
  byId("maintenanceClose").onclick = () => { if (!waiting) dialog.close(); };
  dialog.addEventListener("cancel", event => { if (waiting) event.preventDefault(); });
  document.addEventListener("visibilitychange", () => {
    clearTimeout(timer);
    if (!dialog.open) return;
    if (waiting) resumePending = !document.hidden;
    else schedule(++generation, 0);
  });
  dialog.addEventListener("close", () => {
    generation++;
    resumePending = false;
    clearTimeout(timer);
    if (touched) { touched = false; refresh(); }
  });
}
