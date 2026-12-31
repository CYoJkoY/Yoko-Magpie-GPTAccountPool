import { pathToFileURL } from "node:url";
import { startGuiServer } from "./lib/gui-service.mjs";
import { poolDir } from "./lib/pool-vault.mjs";
import { createLifecycle } from "./lib/service-lifecycle.mjs";

function managementPort(value) {
  const port = Number(value ?? 37991);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("管理端口无效");
  return port;
}

export async function GPTFreeManagerPlugin(ctx, options = {}) {
  const port = managementPort(options?.port);
  const root = poolDir();
  const key = Symbol.for(`magpie-gptfree-manager:host:${root}`);
  if (!globalThis[key]) {
    const lifecycle = createLifecycle({ root });
    globalThis[key] = lifecycle;
    process.stdin.once("end", lifecycle.stop);
    process.stdin.once("close", lifecycle.stop);
  }
  await globalThis[key].start(port, GPTFreeManagerPlugin, startGuiServer);
  return {};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const active = await startGuiServer({ port: managementPort(process.env.PORT) });
  process.once("SIGINT", active.close);
  process.once("SIGTERM", active.close);
  console.log(`GPTFree 账号管理：http://127.0.0.1:${active.port}/ui`);
}
