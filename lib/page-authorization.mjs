import { createDeviceOAuth } from "./device-oauth.mjs";
import { InputError } from "./manager.mjs";

export function createPageAuthorization(root, { oauth = createDeviceOAuth(root), onAuthorized = async () => {} } = {}) {
  let current;
  let closed = false;
  const ongoing = session => session && ["starting", "pending", "saving"].includes(session.state);
  function view(owner) {
    if (!current || current.owner !== owner) return { state: "idle" };
    const { state, url, instructions, message } = current;
    return { state, ...(state === "pending" ? { url, instructions } : {}), ...(message ? { message } : {}) };
  }
  async function start(owner) {
    if (closed) throw new InputError("管理服务已关闭，请重新打开。", 503);
    if (ongoing(current)) throw new InputError("已有授权正在进行，请先完成或取消。", 409);
    const session = { owner, state: "starting", controller: new AbortController() };
    current = session;
    try {
      const flow = await oauth.authorize(undefined, { signal: session.controller.signal });
      if (session.controller.signal.aborted) { flow.cancel?.(); return view(owner); }
      if (flow.type === "failed") {
        session.state = "failed";
        session.message = flow.error;
      } else {
        session.state = "pending";
        session.url = flow.url;
        session.instructions = flow.instructions;
        session.cancel = flow.cancel;
        session.completion = (async () => {
          try {
            const result = await flow.callback(undefined, { signal: session.controller.signal });
            if (result.type !== "success") {
              if (session.state !== "cancelled") {
                session.state = "failed";
                session.message = result.error || "授权未完成，请重新开始。";
              }
              return;
            }
            session.state = "saving";
            let timeout;
            try {
              await Promise.race([Promise.resolve().then(onAuthorized), new Promise((_resolve, reject) => {
                timeout = setTimeout(() => reject(new Error("Provider synchronization timed out")), 12000);
                timeout.unref?.();
              })]);
              session.message = "授权已加密保存，已请求同步供应商。可在「供应商状态」中检查模型。";
            } catch {
              session.message = "授权已加密保存，但供应商同步失败。请在「供应商状态」中重新接入，无需重复授权。";
            } finally { clearTimeout(timeout); }
            session.state = "success";
          } catch {
            if (session.state !== "cancelled") {
              session.state = "failed";
              session.message = "授权未完成，请检查网络后重试。";
            }
          } finally { flow.cancel?.(); }
        })();
      }
    } catch {
      if (session.state !== "cancelled") {
        session.state = "failed";
        session.message = "无法获取官方设备码，请检查网络后重试。";
      }
    }
    return view(owner);
  }
  function cancel(owner) {
    if (current?.owner === owner && ["starting", "pending"].includes(current.state)) {
      current.state = "cancelled";
      current.message = "授权已取消。如已在官方页面批准，请刷新列表核对是否已保存。";
      current.controller.abort();
      current.cancel?.();
    }
    return view(owner);
  }
  async function close() {
    closed = true;
    if (current) cancel(current.owner);
    await current?.completion;
  }
  return { start, status: view, cancel, close };
}
