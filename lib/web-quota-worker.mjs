import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export class WebQuotaError extends Error {}

export function runWorkerProcess(command, args, { input, signal, timeoutMs = 180000, capture = true } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let size = 0;
    let failure;
    let settled = false;
    const stop = error => { failure ||= error; child.kill(); };
    const abort = () => stop(signal.reason || new WebQuotaError("任务已取消。"));
    const timer = setTimeout(() => stop(new WebQuotaError("网页登录或额度查询超时，请检查当前网络设置。")), timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    }
    child.stdout.on("data", chunk => {
      if (!capture) return;
      size += chunk.length;
      if (size > 131072) return stop(new WebQuotaError("网页登录返回的数据过大，已停止接收。"));
      output += chunk;
    });
    child.stderr.resume();
    child.on("error", () => finish(new WebQuotaError("无法启动 Python 运行环境，请安装 Python 3.10 或更高版本。")));
    child.on("close", code => finish(failure || (code !== 0 ? new WebQuotaError("网页登录运行环境执行失败，请检查 Python 和网络设置。") : null), output));
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

export function createWebQuotaWorker(root, { execute = runWorkerProcess, environment = process.env, platform = process.platform } = {}) {
  const directory = join(root, "web-quota-python");
  const python = environment.MAGPIE_GPTFREE_PYTHON || join(directory, platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const script = fileURLToPath(new URL("../python/web_quota.py", import.meta.url));
  const requirements = fileURLToPath(new URL("../python/requirements.txt", import.meta.url));
  let preparing;
  async function setup(signal) {
    const probe = ["-I", "-c", "import sys, curl_cffi; assert sys.version_info >= (3, 10) and curl_cffi.__version__ == '0.13.0'"];
    try { await execute(python, probe, { signal, timeoutMs: 15000, capture: false }); return; }
    catch (error) { signal?.throwIfAborted(); if (environment.MAGPIE_GPTFREE_PYTHON) throw error; }
    await mkdir(root, { recursive: true });
    const candidates = platform === "win32" ? [["python", []], ["py", ["-3"]]] : [["python3", []], ["python", []]];
    let created = false;
    for (const [command, prefix] of candidates) {
      try {
        await execute(command, [...prefix, "-m", "venv", directory], { signal, timeoutMs: 120000, capture: false });
        created = true;
        break;
      } catch { signal?.throwIfAborted(); }
    }
    if (!created) throw new WebQuotaError("批量网页登录需要 Python 3.10 或更高版本；请安装后重试，不需要 Codex OAuth。");
    try {
      await execute(python, ["-I", "-m", "pip", "install", "--only-binary=:all:", "--disable-pip-version-check", "-r", requirements],
        { signal, timeoutMs: 600000, capture: false });
      await execute(python, probe, { signal, timeoutMs: 15000, capture: false });
    } catch (error) {
      signal?.throwIfAborted();
      throw new WebQuotaError("无法准备隔离的网页登录依赖，请检查 Python 版本及 PyPI 网络连接；账号尚未开始登录。", { cause: error });
    }
  }
  function prepare({ signal } = {}) {
    preparing ||= setup(signal).catch(error => { preparing = undefined; throw error; });
    return preparing;
  }
  return {
    prepare,
    async run(input, { signal } = {}) {
      await prepare({ signal });
      const output = await execute(python, ["-I", script], { input, signal });
      try {
        const value = JSON.parse(output);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        return value;
      } catch { throw new WebQuotaError("网页登录返回的结果无法解析，未写入账号凭据。请检查运行环境。"); }
    },
  };
}
