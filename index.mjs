import { pathToFileURL } from "node:url";
import { startGuiServer } from "./lib/gui-service.mjs";
import { poolDir } from "./lib/pool-vault.mjs";
import { createLifecycle } from "./lib/service-lifecycle.mjs";
import { createPoolProvider } from "./lib/pool-provider.mjs";
import { createPoolConnection } from "./lib/pool-connection.mjs";

function managementPort(value) {
  const port = Number(value ?? 37991);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("管理端口无效");
  return port;
}

function providerState(ctx) {
  const root = poolDir();
  const key = Symbol.for(`magpie-gptfree-manager:provider:${root}`);
  if (globalThis[key]?.factory !== createPoolProvider || globalThis[key]?.connectionFactory !== createPoolConnection) {
    globalThis[key]?.connection?.close();
    const hooks = createPoolProvider(root);
    globalThis[key] = { factory: createPoolProvider, connectionFactory: createPoolConnection, hooks,
      connection: createPoolConnection(root, { hooks }) };
  }
  globalThis[key].connection.attach(ctx);
  return globalThis[key];
}

export async function GPTFreePoolPlugin(ctx) {
  const state = providerState(ctx);
  await state.connection.sync();
  return state.hooks;
}

function launchManager(options) {
  return startGuiServer({ ...options, poolConnection: providerState().connection });
}

export async function GPTFreeManagerPlugin(ctx, options = {}) {
  try {
    const port = managementPort(options?.port);
    const root = poolDir();
    await providerState(ctx).connection.sync();
    const key = Symbol.for(`magpie-gptfree-manager:host:${root}`);
    if (!globalThis[key]) {
      const lifecycle = createLifecycle({ root });
      globalThis[key] = lifecycle;
      process.stdin.once("end", lifecycle.stop);
      process.stdin.once("close", lifecycle.stop);
    }
    await globalThis[key].start(port, GPTFreeManagerPlugin, launchManager);
  } catch (error) {
    const reason = error?.code === "EADDRINUSE" ? "管理页端口已被占用，请更换插件端口后重试。" : "管理页未能启动，请检查端口设置或重新启用插件。";
    console.error(`[GPTFree] ${reason}供应商仍可加载。`);
  }
  return {};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const active = await startGuiServer({ port: managementPort(process.env.PORT) });
  process.once("SIGINT", active.close);
  process.once("SIGTERM", active.close);
  console.log(`GPTFree 账号管理：http://127.0.0.1:${active.port}/ui`);
}
