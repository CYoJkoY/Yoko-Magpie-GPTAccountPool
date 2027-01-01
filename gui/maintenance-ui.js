export const maintenanceLabels = { healthy: "已验证", limited: "额度用尽", "quota-unknown": "已验证 · 额度未知", "login-required": "需先完成官方授权",
  "reauth-required": "需重新授权",
  invalid: "授权失效", "identity-mismatch": "账号与令牌不符", blocked: "访问被拦截", "rate-limited": "请求受限",
  "transient-error": "连接暂时失败", "unsupported-response": "响应格式不兼容" };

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
  const error = text => { byId("maintenanceError").textContent = text; byId("maintenanceError").hidden = !text; };
  function controls() {
    byId("maintenanceFields").disabled = waiting;
    byId("maintenanceSave").disabled = waiting;
    byId("maintenanceReload").disabled = waiting;
    byId("maintenanceRun").disabled = waiting || dirty || !saved?.enabled || running;
    const remove = form.elements.invalidPolicy.value === "remove";
    byId("removalOptions").hidden = !remove;
    byId("removalConsent").required = remove;
  }
  function showStatus(value) {
    running = value.running;
    const summary = value.summary;
    byId("maintenanceStatus").textContent = `${value.running ? "正在维护" : value.settings.enabled ? "后台维护已启用" : "后台维护未启用"}${dirty ? " · 有未保存设置" : ""}` +
      (summary ? ` · 最近检查 ${summary.checked} 项，待授权 ${summary.awaitingAuthorization || 0}，跳过 ${summary.skipped}，检查失败 ${summary.failed}，续期 ${summary.refreshed}，失效 ${summary.invalid}，隔离 ${summary.quarantined}，移除 ${summary.removed}` : "") +
      (value.error ? ` · ${value.error}` : "");
    controls();
  }
  async function poll(request) {
    try {
      const value = await api("maintenance");
      if (request !== generation || !dialog.open) return;
      showStatus(value);
      if (value.running) timer = setTimeout(() => poll(request), 2000);
    } catch (failure) {
      if (request === generation && dialog.open) error(failure.message + " 请重读设置后重试。");
    }
  }
  async function read() {
    const request = ++generation;
    clearTimeout(timer);
    waiting = true;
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
      if (value.running) timer = setTimeout(() => poll(request), 2000);
    } catch (failure) { if (request === generation) error(failure.message); }
    finally { if (request === generation) { waiting = false; controls(); } }
  }
  byId("maintenance").onclick = () => {
    dialog.showModal();
    form.hidden = true;
    byId("maintenanceStatus").textContent = "正在读取设置…";
    read();
  };
  form.oninput = () => { dirty = true; controls(); };
  form.onchange = form.oninput;
  async function save(event) {
    event.preventDefault();
    if (waiting || !form.reportValidity()) return;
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
    finally { waiting = false; controls(); }
  }
  form.onsubmit = save;
  byId("maintenanceSave").onclick = save;
  byId("maintenanceRun").onclick = async () => {
    if (waiting || dirty || !saved?.enabled || running) return;
    waiting = true;
    controls();
    error("");
    try {
      await api("maintenance/run", {});
      touched = true;
      clearTimeout(timer);
      await poll(++generation);
    } catch (failure) { error(failure.message + " 请检查任务状态，不要重复提交。"); }
    finally { waiting = false; controls(); }
  };
  byId("maintenanceReload").onclick = read;
  byId("maintenanceClose").onclick = () => { if (!waiting) dialog.close(); };
  dialog.addEventListener("cancel", event => { if (waiting) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    generation++;
    clearTimeout(timer);
    if (touched) { touched = false; refresh(); }
  });
}
