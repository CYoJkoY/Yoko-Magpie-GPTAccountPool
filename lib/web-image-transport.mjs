import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWebQuotaWorker } from "./web-quota-worker.mjs";
import { ProviderError } from "./provider-config.mjs";

const script = fileURLToPath(new URL("../python/web_image_transport.py", import.meta.url));
const limit = 48 * 1024 * 1024;
const failure = () => new ProviderError("网页绘图网络会话中断；没有重新发送绘图请求。", 502, "web_transport_failed");

export function createWebImageTransportFactory(root, { environment = process.env, platform = process.platform,
  prepare = createWebQuotaWorker(root, { environment, platform }).prepare, launch = spawn } = {}) {
  const python = environment.MAGPIE_GPTFREE_PYTHON || join(root, "web-quota-python", platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return async signal => {
    try { await prepare({ signal }); }
    catch { signal?.throwIfAborted(); throw new ProviderError("无法准备网页绘图网络环境，请检查 Python 及依赖安装。", 503, "web_transport_unavailable"); }
    signal?.throwIfAborted();
    let child;
    try { child = launch(python, ["-I", "-B", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: environment }); }
    catch { throw failure(); }
    let closed = false, sequence = 0, buffer = "";
    const pending = new Map();
    const release = entry => {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener("abort", entry.abort);
    };
    const close = (reason = failure()) => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", abort);
      for (const entry of pending.values()) { release(entry); entry.reject(reason); }
      pending.clear();
      child.stdin.destroy();
      child.kill();
    };
    const abort = () => close(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => close());
    child.on("error", () => close());
    child.on("exit", () => close());
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > limit) { close(); return; }
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let value;
        try { value = JSON.parse(line); } catch { close(); return; }
        const entry = pending.get(value?.id);
        if (!entry) { close(); return; }
        pending.delete(value.id);
        release(entry);
        if (value.error || !Number.isInteger(value.status) || value.status < 200 || value.status > 599 ||
          !Array.isArray(value.headers) || typeof value.body !== "string" || value.body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.body)) {
          entry.reject(failure());
          close();
          return;
        }
        try {
          const body = Buffer.from(value.body, "base64");
          if (body.toString("base64") !== value.body) throw failure();
          entry.resolve(new Response([204, 205, 304].includes(value.status) ? null : body,
            { status: value.status, headers: value.headers }));
        } catch { entry.reject(failure()); close(); return; }
      }
    });
    return {
      async fetch(url, options = {}) {
        signal?.throwIfAborted();
        options.signal?.throwIfAborted();
        if (closed || pending.size) throw failure();
        const headers = [...new Headers(options.headers)];
        const body = options.body === undefined ? undefined : Buffer.from(options.body).toString("base64");
        const id = ++sequence;
        const input = JSON.stringify({ id, url: String(url), method: options.method || "GET", headers, body });
        if (Buffer.byteLength(input) > limit) throw new ProviderError("网页绘图请求过大。", 413, "request_too_large");
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => close(), 300000);
          timer.unref?.();
          const abort = () => close(options.signal.reason);
          pending.set(id, { resolve, reject, timer, signal: options.signal, abort });
          options.signal?.addEventListener("abort", abort, { once: true });
          if (options.signal?.aborted) { abort(); return; }
          try { child.stdin.write(`${input}\n`, error => { if (error) close(); }); }
          catch { close(); }
        });
      },
      close,
    };
  };
}
