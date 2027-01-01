const officialURL = "https://auth.openai.com/codex/device";

export function setupAuthorization({ api, reload, notice, selection }) {
  const byId = id => document.getElementById(id);
  const modal = byId("authorizationModal");
  let timer;
  let requesting = false;
  let active = false;
  let currentView = { state: "idle" };
  const defaultIntro = byId("authorizationIntro").textContent;
  function render(result) {
    currentView = result;
    active = ["starting", "pending", "saving"].includes(result.state);
    const queue = result.queue;
    const finished = queue && ["success", "skipped"].includes(result.state);
    byId("authorizationStart").disabled = active;
    byId("authorizationStart").textContent = finished ? (queue.hasNext ? "下一项：获取设备码" : "队列已结束，添加其他账号") : "获取官方设备码";
    byId("authorizationCancel").hidden = !active;
    byId("authorizationSkip").hidden = !queue || !["ready", "pending", "failed", "cancelled"].includes(result.state);
    byId("authorizationQueue").hidden = !queue;
    byId("authorizationQueue").textContent = queue ? `授权队列 ${queue.position}/${queue.total} · 当前 ${queue.target} · 已完成 ${queue.completed} · 已跳过 ${queue.skipped}` : "";
    byId("authorizationIntro").textContent = queue ? "请在官方页面登录当前队列目标。只有邮箱匹配时才会保存授权；不会新增其他邮箱账号，也不会恢复手动暂停的账号。密码和验证码只在官方页面输入。" : defaultIntro;
    byId("authorizationOpen").hidden = result.state !== "pending" || result.url !== officialURL;
    byId("authorizationInstructions").textContent = result.instructions || "";
    byId("authorizationStatus").textContent = result.message || ({ idle: "点击下方按钮获取官方设备码。", ready: "队列已建立。请核对当前账号，再获取设备码。", starting: "正在获取设备码…",
      pending: "等待你在官方页面完成授权；完成后会自动保存。", saving: "正在连接供应商…" }[result.state] || "");
  }
  function schedule() {
    clearTimeout(timer);
    if (active && modal.open && !document.hidden) timer = setTimeout(() => void update(), 1500);
  }
  async function update(action = "", input = {}) {
    if (requesting) return;
    requesting = true;
    byId("authorizationStart").disabled = true;
    byId("authorizationSkip").disabled = true;
    byId("authorizationCancel").disabled = true;
    byId("authorizationReload").disabled = true;
    byId("authorizationError").hidden = true;
    try {
      if (action === "start") render({ ...currentView, state: "starting", message: undefined });
      const result = await api(`authorization${action ? `/${action}` : ""}`, action ? input : undefined);
      render(result);
      if (result.state === "success") {
        notice(result.message);
        await reload();
      }
    } catch (error) {
      byId("authorizationError").textContent = error.message + " 可重读授权状态；不会自动重复发起授权。";
      byId("authorizationError").hidden = false;
      byId("authorizationStart").disabled = active;
    } finally {
      requesting = false;
      byId("authorizationSkip").disabled = false;
      byId("authorizationCancel").disabled = false;
      byId("authorizationReload").disabled = false;
      schedule();
    }
  }
  function open() {
    if (!modal.open) modal.showModal();
    render({ state: "idle" });
    void update();
  }
  byId("authorizeAccount").onclick = open;
  byId("providerAuthorize").onclick = () => { byId("providerModal").close(); open(); };
  byId("batchAuthorize").onclick = () => {
    if (requesting) return;
    const input = selection();
    if (!modal.open) modal.showModal();
    void update("queue", input);
  };
  byId("authorizationStart").onclick = () => void update("start");
  byId("authorizationReload").onclick = () => void update();
  byId("authorizationCancel").onclick = () => void update("cancel");
  byId("authorizationSkip").onclick = () => void update("skip");
  byId("authorizationOpen").onclick = () => {
    if (window.parent !== window) window.parent.postMessage({ magpie: 1, method: "url.open", params: { url: officialURL } }, "*");
    else window.open(officialURL, "_blank", "noopener,noreferrer");
  };
  byId("authorizationClose").onclick = () => modal.close();
  modal.addEventListener("close", () => clearTimeout(timer));
  document.addEventListener("visibilitychange", () => { if (!document.hidden && modal.open) void update(); else clearTimeout(timer); });
}
