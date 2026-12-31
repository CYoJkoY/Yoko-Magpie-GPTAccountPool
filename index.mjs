import { pathToFileURL } from "node:url";
import { startGuiServer } from "./lib/gui-service.mjs";

let active;
let pending = Promise.resolve();
export async function GPTFreeManagerPlugin(ctx, options = {}) {
  const port = Number(options?.port ?? 37991);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("管理端口无效");
  const start = pending.then(async () => {
    if (active?.port === port) return;
    const previous = active;
    active = await startGuiServer({ port });
    await previous?.close();
  });
  pending = start.catch(() => {});
  await start;
  return {};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await GPTFreeManagerPlugin({}, { port: process.env.PORT });
  console.log(`GPTFree 账号管理：http://127.0.0.1:${active.port}/ui`);
}
