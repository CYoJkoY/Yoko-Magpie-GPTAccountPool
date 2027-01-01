const officialURL = "https://auth.openai.com/codex/device";

export function setupAuthorization({ api, reload, notice }) {
  const byId = id => document.getElementById(id);
  const modal = byId("authorizationModal");
  let timer;
  let requesting = false;
  let active = false;
  function render(result) {
    active = ["starting", "pending", "saving"].includes(result.state);
    byId("authorizationStart").disabled = active;
    byId("authorizationCancel").hidden = !active;
    byId("authorizationOpen").hidden = result.state !== "pending" || result.url !== officialURL;
    byId("authorizationInstructions").textContent = result.instructions || "";
    byId("authorizationStatus").textContent = result.message || ({ idle: "点击下方按钮获取官方设备码。", starting: "正在获取设备码…",
      pending: "等待你在官方页面完成授权；完成后会自动保存。", saving: "正在连接供应商…" }[result.state] || "");
  }
  function schedule() {
    clearTimeout(timer);
    if (active && modal.open && !document.hidden) timer = setTimeout(() => void update(), 1500);
  }
  async function update(start = false) {
    if (requesting) return;
    requesting = true;
    byId("authorizationStart").disabled = true;
    byId("authorizationError").hidden = true;
    try {
      if (start) render({ state: "starting" });
      const result = await api(`authorization${start ? "/start" : ""}`, start ? {} : undefined);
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
  byId("authorizationStart").onclick = () => void update(true);
  byId("authorizationReload").onclick = () => void update();
  byId("authorizationCancel").onclick = async () => {
    byId("authorizationCancel").disabled = true;
    try { render(await api("authorization/cancel", {})); }
    catch (error) {
      byId("authorizationError").textContent = error.message;
      byId("authorizationError").hidden = false;
    } finally { byId("authorizationCancel").disabled = false; schedule(); }
  };
  byId("authorizationOpen").onclick = () => {
    if (window.parent !== window) window.parent.postMessage({ magpie: 1, method: "url.open", params: { url: officialURL } }, "*");
    else window.open(officialURL, "_blank", "noopener,noreferrer");
  };
  byId("authorizationClose").onclick = () => modal.close();
  modal.addEventListener("close", () => clearTimeout(timer));
  document.addEventListener("visibilitychange", () => { if (!document.hidden && modal.open) void update(); else clearTimeout(timer); });
}
