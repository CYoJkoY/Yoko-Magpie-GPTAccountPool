export const providerLabels = { eligible: "供应商：待模型验证", "missing-token": "供应商不可用：请完成 Codex OAuth 授权",
  "web-session-only": "只有网页会话：网页绘图需单独检查，Codex 尚未授权",
  expired: "供应商不可用：令牌已过期，请重新登录或授权", paused: "供应商：已暂停", invalid: "供应商不可用：授权失效或身份不匹配",
  "identity-mismatch": "供应商不可用：令牌身份不匹配", cooldown: "供应商：暂时冷却" };

export function setupProvider({ api }) {
  const byId = id => document.getElementById(id);
  let busy = false, request = 0;

  function display(value) {
    const states = { unavailable: "此页面未连接 Magpie 插件宿主。请在 Magpie 中加载插件后打开管理页。",
      empty: "账号池尚无账号。请先导入账号，或到 Magpie 供应商的登录选项选择「官方设备码登录并加入号池（首次使用）」。",
      pending: "账号已保存，尚未同步供应商连接。", error: value.error || "供应商连接同步失败。",
      synced: "本地供应商连接已同步。这不代表上游已验证，请检查模型或在聊天中验证。" };
    byId("providerStatus").textContent = states[value.state] || "供应商状态未知，请重新检查。";
    const accounts = value.accounts;
    byId("providerAccounts").textContent = accounts ? `已保存 ${accounts.total} 个账号：${accounts.eligible} 个具备 Codex 调用条件，${accounts.webEligible || 0} 个具备网页会话检查条件。` : "无法读取账号状态。";
    byId("providerReasons").textContent = accounts ? Object.entries(accounts.reasons).filter(([reason]) => reason !== "eligible")
      .map(([reason, count]) => `${providerLabels[reason] || reason}：${count}`).join("；") : "";
    byId("providerCheck").textContent = value.check ? value.check.ok ?
      `模型发现成功：${value.check.modelCount} 个模型。大账号池分批检查，列表可能不完整；未列出不代表所有账号均无权限。这不是一次实际生成测试。` : `模型发现失败：${value.check.error}` : "尚未检查模型权限。检查只读取模型列表，不会发送聊天请求。";
    const catalog = byId("providerModels");
    catalog.replaceChildren();
    const channels = { codex: "Codex 对话", "codex-image": "Codex 绘图", "web-image": "ChatGPT 网页绘图" };
    const modalities = { text: "文字", image: "图片" };
    for (const model of value.check?.ok ? value.check.models || [] : []) {
      const entry = document.createElement("div");
      entry.className = "providerModel";
      const title = document.createElement("strong");
      title.textContent = model.name;
      const id = document.createElement("code");
      id.textContent = model.id;
      const details = document.createElement("small");
      details.textContent = `${channels[model.channel] || model.channel} · 输入：${model.input.map(type => modalities[type] || type).join("、")} · 输出：${model.output.map(type => modalities[type] || type).join("、")}${model.reasoning ? " · 支持推理" : ""}`;
      entry.append(title, document.createTextNode(" · "), id, details);
      catalog.append(entry);
    }
    catalog.hidden = !catalog.childElementCount;
    byId("connectProvider").disabled = busy || !value.native || !accounts?.total;
  }

  async function update(connect = false) {
    if (busy) return;
    busy = true;
    const current = ++request;
    byId("connectProvider").disabled = byId("reloadProvider").disabled = true;
    byId("providerStatus").textContent = connect ? "正在同步本地连接并读取授权模型…" : "正在读取供应商状态…";
    byId("providerCheck").textContent = "";
    byId("providerModels").replaceChildren();
    byId("providerModels").hidden = true;
    try {
      const result = await api(connect ? "provider/connect" : "provider", connect ? {} : undefined);
      if (current === request) {
        busy = false;
        display(result);
        if (connect && byId("providerModal").open) {
          byId("providerCheck").focus({ preventScroll: true });
          byId("providerModal").scrollTop = 0;
        }
      }
    } catch (error) {
      if (current === request) byId("providerStatus").textContent = error.message;
    } finally {
      if (current === request) { busy = false; byId("reloadProvider").disabled = false; }
    }
  }

  byId("providerHelp").onclick = () => {
    byId("providerModal").showModal();
    byId("providerTitle").focus({ preventScroll: true });
    byId("providerModal").scrollTop = 0;
    void update();
  };
  byId("closeProvider").onclick = () => byId("providerModal").close();
  byId("reloadProvider").onclick = () => void update();
  byId("connectProvider").onclick = () => void update(true);
}
