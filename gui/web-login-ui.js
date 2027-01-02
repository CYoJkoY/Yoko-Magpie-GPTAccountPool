export function setupWebLogin({ api, reload, selection }) {
  const byId = id => document.getElementById(id);
  const modal = byId("webLoginModal");
  let timer;
  let busy = false;
  let saved = false;
  let state = "idle";
  const active = () => ["starting", "pending", "capturing", "saving", "checking"].includes(state);
  function render(view) {
    state = view.state;
    byId("webLoginTarget").textContent = view.target ? `目标账号：${view.target}` : "请先在账号列表中勾选一个账号。";
    byId("webLoginStatus").textContent = view.message || "点击打开独立浏览器，只在官方网页输入密码和验证码。";
    byId("webLoginStart").disabled = busy || active();
    byId("webLoginBrowser").disabled = busy || active();
    byId("webLoginSave").hidden = state !== "pending";
    byId("webLoginSave").disabled = busy;
    byId("webLoginClose").disabled = busy || ["saving", "checking"].includes(state);
    byId("webLoginClose").textContent = active() ? "取消并关闭" : "关闭";
  }
  async function update(action, input) {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    render({ state, message: byId("webLoginStatus").textContent,
      target: byId("webLoginTarget").dataset.target });
    let view;
    try {
      view = await api(`web-login${action ? `/${action}` : ""}`, action ? input || {} : undefined);
      if (action === "start") saved = false;
      byId("webLoginTarget").dataset.target = view.target || "";
      if (view.saved && !saved) { saved = true; await reload(); }
    } catch (error) {
      byId("webLoginStatus").textContent = error.message;
    } finally {
      busy = false;
      render(view || { state, target: byId("webLoginTarget").dataset.target, message: byId("webLoginStatus").textContent });
      if (modal.open && !document.hidden && active()) timer = setTimeout(() => void update(), 1000);
    }
  }
  async function close() {
    if (busy || ["saving", "checking"].includes(state)) return;
    if (active()) await update("cancel");
    if (!active()) modal.close();
  }
  byId("webLoginOpen").onclick = () => { modal.showModal(); void update(); };
  byId("webLoginStart").onclick = () => void update("start", { ...selection(), browser: byId("webLoginBrowser").value });
  byId("webLoginSave").onclick = () => void update("save");
  byId("webLoginClose").onclick = () => void close();
  modal.addEventListener("cancel", event => { event.preventDefault(); void close(); });
  modal.addEventListener("close", () => clearTimeout(timer));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && modal.open) void update();
    else clearTimeout(timer);
  });
}
