import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { optionalFile } from "./local-file.mjs";
import { changeVault, readVault } from "./pool-vault.mjs";

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener("abort", abort); resolve(); }
  function abort() { clearTimeout(timer); reject(signal.reason); }
  signal?.addEventListener("abort", abort, { once: true });
});

export async function changeWithRetry(root, change, signal) {
  for (let attempt = 0; attempt < 100; attempt++) {
    signal?.throwIfAborted();
    const current = await readVault(root);
    const result = await changeVault(root, current.revision, change);
    if (result) return result;
    await sleep(50, signal);
  }
  throw new Error("账号库正忙，请稍后重试。");
}

export async function acquireAccountLease(root, signal, waitMs = 0) {
  const path = join(root, ".maintenance.lock");
  const nonce = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const result = await changeWithRetry(root, async () => {
      const source = await optionalFile(path, 1024);
      if (source) {
        const owner = JSON.parse(source);
        if (!Number.isInteger(owner.pid) || owner.pid < 1) throw new Error("Invalid maintenance lease");
        try { process.kill(owner.pid, 0); return { changed: 0, acquired: false }; }
        catch (error) { if (error.code !== "ESRCH") return { changed: 0, acquired: false }; }
        await rm(path);
      }
      await writeFile(path, JSON.stringify({ pid: process.pid, nonce }), { flag: "wx", mode: 0o600 });
      return { changed: 0, acquired: true, nonce };
    }, signal);
    if (result.acquired || Date.now() >= deadline) return result;
    await sleep(100, signal);
  }
}

export async function releaseAccountLease(root, nonce) {
  await changeWithRetry(root, async () => {
    const path = join(root, ".maintenance.lock");
    const source = await optionalFile(path, 1024);
    if (source && JSON.parse(source).nonce === nonce) await rm(path);
    return { changed: 0 };
  });
}
