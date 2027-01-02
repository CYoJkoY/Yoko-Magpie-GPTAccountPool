import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { decodeFile, maxBytes } from "./import-format.mjs";
import { createManager } from "./manager.mjs";
import { pickAccountFile, validAccountPath } from "./native-file-dialog.mjs";
import { poolMarker } from "./provider-config.mjs";

async function accountFile(path, signal) {
  signal.throwIfAborted();
  if (!validAccountPath(path)) throw new Error("invalid_file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("invalid_file");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return decodeFile(buffer.subarray(0, length));
  } finally { await file.close(); }
}

export function createFileSignin(root, { picker = pickAccountFile } = {}) {
  let active;
  const failed = signal => ({ type: "failed", error: signal.aborted ? "文件导入已取消或超时。若已完成保存，请在管理页核对结果。" :
    "未能完成导入。请选择不超过 256 KiB 的有效 TXT/JSON 账号文件；若系统选择器不可用，请在管理页导入。无效批次不会部分保存，已有凭据不会覆盖。" });

  async function importSelected(path, signal) {
    const emails = await accountFile(path, signal);
    const manager = createManager(root);
    const { revision } = await manager.snapshot();
    signal.throwIfAborted();
    await manager.apply({ action: "import", revision, emails, group: "normal", updateCredentials: false });
    return { type: "success", key: poolMarker };
  }

  return { type: "oauth", label: "选择 TXT/JSON 文件导入账号（不覆盖已有凭据）",
    async authorize(_inputs, { signal } = {}) {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(signal ? [signal] : [])]);
      try {
        combined.throwIfAborted();
        const path = await picker({ signal: combined });
        combined.throwIfAborted();
        if (!path) {
          controller.abort();
          if (active === controller) active = undefined;
          return failed(combined);
        }
        let completion;
        return { url: "", opened: true, method: "auto",
          instructions: "确认后将账号文件导入本地加密号池。已有账号的凭据不覆盖；导入与连接成功不代表已登录或获得模型权限。只有邮箱/密码的账号仍需官方授权，请在供应商页检查模型。",
          cancel: () => controller.abort(),
          callback(_code, { signal: callbackSignal } = {}) {
            if (!completion) {
              const callbackAbort = AbortSignal.any([combined, ...(callbackSignal ? [callbackSignal] : [])]);
              completion = importSelected(path, callbackAbort).catch(() => failed(callbackAbort))
                .finally(() => { if (active === controller) active = undefined; });
            }
            return completion;
          } };
      } catch {
        if (active === controller) active = undefined;
        return failed(combined);
      }
    } };
}
