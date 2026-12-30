import { pathToFileURL } from "node:url";
import { startGuiServer } from "./lib/gui-service.mjs";

let active;
export async function GPTFreeManagerPlugin(ctx, options = {}) {
  const port = Number(options.port ?? 37991);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("管理端口无效");
  if (active && (await active).port !== port) {
    await (await active).close();
    active = undefined;
  }
  active ??= startGuiServer({ port }).catch(error => {
    active = undefined;
    throw error;
  });
  await active;
  return {};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await GPTFreeManagerPlugin({}, { port: process.env.PORT });
  console.log(`GPTFree 账号管理：http://127.0.0.1:${(await active).port}/ui`);
}
