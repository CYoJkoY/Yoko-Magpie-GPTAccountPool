import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createManager, InputError } from "./manager.mjs";

const maxBody = 256 * 1024;
const routes = new Map([["/api/actions", "POST"], ["/api/accounts", "GET"], ["/api/audit", "GET"]]);

async function body(request) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new InputError("需要 JSON 数据。", 415);
  if (Number(request.headers["content-length"]) > maxBody) throw new InputError("提交的数据过大。", 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBody) throw new InputError("提交的数据过大。", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new InputError("无法解析提交的数据。");
  }
}

async function listen(server, port, retryMs) {
  const deadline = performance.now() + retryMs;
  let wait = 50;
  while (true) {
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      return;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const conflict = new Error(`本地管理端口 ${port} 仍被占用，请关闭重复运行的管理服务或更改插件的 port 设置后重新加载。`, { cause: error });
        conflict.code = error.code;
        throw conflict;
      }
      await delay(Math.min(wait, remaining));
      wait = Math.min(wait * 2, 500);
    }
  }
}

export async function startGuiServer({ port = 37991, root, retryMs = 5000 } = {}) {
  const manager = createManager(root);
  const payloads = new WeakMap();
  const sessions = new Map();
  const assets = new Map();
  for (const [name, type] of [
    ["dashboard.html", "text/html; charset=utf-8"],
    ["app.js", "text/javascript; charset=utf-8"],
    ["style.css", "text/css; charset=utf-8"],
    ["../icon.svg", "image/svg+xml"],
    ["../icon.png", "image/png"],
  ]) {
    const content = await readFile(new URL(`../gui/${name}`, import.meta.url), name === "dashboard.html" ? "utf8" : null);
    assets.set(name === "dashboard.html" ? "/ui" : "/" + name.split("/").pop(), { type, content });
  }
  const server = createServer({ requestTimeout: 15000 }, async (request, response) => {
    const path = request.url.split("?")[0];
    const send = (status, value) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(value));
    };
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    try {
      const local = `127.0.0.1:${server.address()?.port}`;
      const sources = `'self' http://${local}`;
      response.setHeader("Content-Security-Policy", `default-src 'none'; script-src ${sources}; style-src ${sources}; img-src ${sources}; connect-src ${sources}; base-uri 'none'; form-action 'none'`);
      const { host, origin } = request.headers;
      if (host !== local || (origin && origin !== "null" && origin !== `http://${local}`)) throw new InputError("仅允许本地访问。", 403);
      const asset = assets.get(path);
      if (asset && request.method === "GET") {
        let content = asset.content;
        if (path === "/ui") {
          const key = randomBytes(32).toString("hex");
          if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
          sessions.set(key, Date.now() + 3600000);
          content = content.replace("__PAGE_KEY__", key);
        }
        response.writeHead(200, { "Content-Type": asset.type });
        response.end(content);
        return;
      }
      if (!routes.has(path)) throw new InputError("页面不存在。", 404);
      if (origin === "null") {
        response.setHeader("Access-Control-Allow-Origin", "null");
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-GPTFree-Session");
        response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        response.setHeader("Access-Control-Allow-Private-Network", "true");
      }
      if (request.method === "OPTIONS") return response.writeHead(204).end();
      if (request.method !== routes.get(path)) throw new InputError("请求方式错误。", 405);
      const key = request.headers["x-gptfree-session"];
      if (!(sessions.get(key) > Date.now())) throw new InputError("页面已过期，请重新打开。", 401);
      sessions.set(key, Date.now() + 3600000);
      if (path === "/api/accounts") {
        const snapshot = await manager.snapshot();
        let payload = payloads.get(snapshot);
        if (!payload) {
          const snapshotId = randomBytes(16).toString("hex");
          payload = { snapshotId, body: Buffer.from(JSON.stringify({ ...snapshot, snapshotId })) };
          payloads.set(snapshot, payload);
        }
        const since = new URLSearchParams(request.url.split("?")[1]).get("since");
        if (since === payload.snapshotId) return response.writeHead(204).end();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(payload.body);
      } else if (path === "/api/audit") send(200, await manager.audit());
      else send(200, await manager.apply(await body(request)));
    } catch (error) {
      if (error instanceof InputError) send(error.status, { error: error.message });
      else if (path === "/api/audit") send(500, { error: "无法读取操作记录，请检查文件权限和大小（上限 256 KiB）。" });
      else send(500, { error: "无法读写管理库，请检查目录权限、文件大小（上限 8 MiB）及 manager.key 是否匹配。" });
    }
  });
  await listen(server, port, retryMs);
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
