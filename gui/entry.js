(async () => {
  const status = document.querySelector("#state");
  const retry = document.querySelector("#retry");
  retry.addEventListener("click", () => location.reload());
  function failed(message) {
    clearTimeout(timer);
    document.querySelector(".pulse").hidden = true;
    status.textContent = message;
    retry.hidden = false;
  }
  const timer = setTimeout(() => failed("连接超时，请确认插件已启用。若刚从旧版升级，请完全退出并重新打开 Magpie。"), 8000);
  try {
    await magpie.ready;
    let base = magpie.service;
    if (!base) {
      const options = await magpie.options.get();
      const port = Number(options?.port ?? 37991);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return failed("管理端口无效，请将插件的 port 设置为 1 至 65535 之间的整数。");
      }
      base = `http://127.0.0.1:${port}/`;
    }
    const service = new URL(base, location.href);
    if (!["http:", "https:"].includes(service.protocol)) return failed("本地管理服务地址无效。");
    if (!service.pathname.endsWith("/")) service.pathname += "/";
    if (retry.hidden) {
      clearTimeout(timer);
      location.replace(new URL("gptfree-manager-v2", service).href);
    }
  } catch {
    failed("无法读取插件配置，请在 Magpie 中重新加载插件后重试。");
  }
})();
