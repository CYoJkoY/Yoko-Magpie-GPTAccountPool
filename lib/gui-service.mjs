import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createManager, InputError } from "./manager.mjs";
import { createPoolConnection } from "./pool-connection.mjs";
import { maxBytes as maxBody } from "./import-format.mjs";
import { createAccountMaintenance, MaintenanceError } from "./account-maintenance.mjs";
import { poolDir } from "./pool-vault.mjs";
import { createPageAuthorization } from "./page-authorization.mjs";
import { createWebLogin } from "./web-login.mjs";

const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

const routes = new Map([["/api/actions", "POST"], ["/api/accounts", "GET"], ["/api/audit", "GET"], ["/api/ping", "GET"],
  ["/api/maintenance", "GET"], ["/api/maintenance/settings", "POST"], ["/api/maintenance/run", "POST"], ["/api/maintenance/quota", "POST"],
  ["/api/maintenance/login-quota", "POST"], ["/api/maintenance/cancel", "POST"],
  ["/api/provider", "GET"], ["/api/provider/connect", "POST"], ["/api/authorization", "GET"],
  ["/api/authorization/start", "POST"], ["/api/authorization/cancel", "POST"],
  ["/api/authorization/queue", "POST"], ["/api/authorization/skip", "POST"],
  ["/api/web-login", "GET"], ["/api/web-login/start", "POST"], ["/api/web-login/save", "POST"], ["/api/web-login/cancel", "POST"]]);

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

async function listen(server, port, { retryMs, signal, onBusy }) {
  const deadline = performance.now() + retryMs;
  let wait = 50;
  while (true) {
    signal?.throwIfAborted();
    try {
      server.listen({ port, host: "127.0.0.1", exclusive: true });
      await once(server, "listening");
      return;
    } catch (error) {
      if (error.code === "EACCES") {
        throw new Error(`系统禁止监听本地管理端口 ${port}，请在插件选项中设置其他 port。`, { cause: error });
      }
      if (error.code !== "EADDRINUSE") throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const conflict = new Error(`本地管理端口 ${port} 仍被占用。若刚从旧版升级，请完全退出并重新打开 Magpie；否则请在插件选项中更改 port。`, { cause: error });
        conflict.code = error.code;
        throw conflict;
      }
      await onBusy?.();
      await delay(Math.min(wait, remaining), undefined, { signal });
      wait = Math.min(wait * 2, 500);
    }
  }
}

export async function startGuiServer({ port = 37991, root = poolDir(), retryMs = 5000, signal, onBusy, maintenanceOptions,
  poolConnection, authorizationOptions, webLoginOptions } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("管理端口无效");
  let closing;
  const ownsConnection = !poolConnection;
  poolConnection ||= createPoolConnection(root);
  const manager = createManager(root);
  const maintenance = createAccountMaintenance(root, maintenanceOptions);
  const authorization = createPageAuthorization(root, { ...authorizationOptions, onAuthorized: () => poolConnection.sync(true) });
  const webLogin = createWebLogin(root, { ...webLoginOptions, onSaved: () => poolConnection.connect() });
  const payloads = new WeakMap();
  const sessions = new Map();
  const assets = new Map();
  for (const [name, type] of [
    ["dashboard.html", "text/html; charset=utf-8"],
    ["app.js", "text/javascript; charset=utf-8"],
    ["maintenance-ui.js", "text/javascript; charset=utf-8"],
    ["provider-ui.js", "text/javascript; charset=utf-8"],
    ["authorization-ui.js", "text/javascript; charset=utf-8"],
    ["web-login-ui.js", "text/javascript; charset=utf-8"],
    ["../lib/import-format.mjs", "text/javascript; charset=utf-8"],
    ["../lib/account-credentials.mjs", "text/javascript; charset=utf-8"],
    ["../lib/web-session.mjs", "text/javascript; charset=utf-8"],
    ["../lib/image-quota.mjs", "text/javascript; charset=utf-8"],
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
    response.setHeader("X-GPTFree-Version", version);
    if (closing) return send(503, { error: "管理服务正在更新，请稍后重新打开页面。" });
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    try {
      const local = `127.0.0.1:${server.address()?.port}`;
      const sources = `'self' http://${local}`;
      response.setHeader("Content-Security-Policy", `default-src 'none'; script-src ${sources}; style-src ${sources}; img-src ${sources}; connect-src ${sources}; base-uri 'none'; form-action 'none'`);
      const { host, origin } = request.headers;
      if (host !== local || (origin && origin !== "null" && origin !== `http://${local}`)) throw new InputError("仅允许本地访问。", 403);
      const asset = assets.get(path === "/gptfree-manager-v2" ? "/ui" : path);
      if (asset && request.method === "GET") {
        let content = asset.content;
        if (origin === "null" && asset.type.startsWith("text/javascript")) response.setHeader("Access-Control-Allow-Origin", "null");
        if (asset === assets.get("/ui")) {
          const key = randomBytes(32).toString("hex");
          if (sessions.size >= 64) {
            const oldest = sessions.keys().next().value;
            authorization.cancel(oldest);
            void webLogin.cancel(oldest);
            sessions.delete(oldest);
          }
          sessions.set(key, Date.now() + 3600000);
          content = content.replace("__PAGE_KEY__", key).replace("__PLUGIN_VERSION__", version);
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
      if (path.startsWith("/api/web-login")) {
        if (request.method === "GET") return send(200, webLogin.status(key));
        const input = await body(request);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new InputError("网页登录需要 JSON 对象。");
        if (path.endsWith("/start")) {
          if (Object.keys(input).some(field => !["ids", "revision", "browser"].includes(field)) ||
            !Array.isArray(input.ids) || input.ids.length !== 1 || !["chrome", "msedge"].includes(input.browser)) {
            throw new InputError("请选择一个已导入账号，以及 Chrome 或 Microsoft Edge。");
          }
          const [target] = await manager.authorizationTargets({ ids: input.ids, revision: input.revision });
          return send(202, await webLogin.start(key, target, input.browser));
        }
        if (Object.keys(input).length) throw new InputError("保存或取消网页登录不接受额外参数。");
        return send(200, path.endsWith("/save") ? await webLogin.save(key) : await webLogin.cancel(key));
      }
      if (path.startsWith("/api/authorization")) {
        if (request.method === "POST") {
          const input = await body(request);
          if (path.endsWith("/queue")) return send(200, authorization.prepare(key, await manager.authorizationTargets(input)));
          if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new InputError("授权操作不接受额外参数。");
        }
        const result = path.endsWith("/start") ? await authorization.start(key) : path.endsWith("/cancel") ? authorization.cancel(key) :
          path.endsWith("/skip") ? authorization.skip(key) : authorization.status(key);
        return send(200, result);
      }
      if (path === "/api/ping") return response.writeHead(204).end();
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
      else if (path === "/api/provider") send(200, await poolConnection.status());
      else if (path === "/api/maintenance") send(200, await maintenance.status());
      else {
        const input = await body(request);
        if (closing) return send(503, { error: "管理服务正在更新，未提交本次操作。" });
        if (path === "/api/provider/connect") {
          if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new InputError("接入供应商不接受额外字段。");
          send(200, await poolConnection.connect());
        } else if (path === "/api/maintenance/settings") send(200, await maintenance.saveSettings(input));
        else if (path === "/api/maintenance/login-quota" || path === "/api/maintenance/cancel") {
          if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new InputError("批量查询控制不接受额外字段。");
          if (path.endsWith("/cancel")) maintenance.cancel(); else void maintenance.loginAndCheckQuota();
          send(202, { accepted: true });
        } else if (path === "/api/maintenance/quota") {
          if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new InputError("额度查询不接受额外字段。");
          void maintenance.checkQuota();
          send(202, { accepted: true });
        } else if (path === "/api/maintenance/run") {
          if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new InputError("立即维护不接受额外字段。");
          if (!(await maintenance.status()).settings.enabled) throw new InputError("请先启用并保存自动维护设置。");
          void maintenance.run(true);
          send(202, { accepted: true });
        } else {
          const result = await manager.apply(input);
          await poolConnection.sync();
          const provider = await poolConnection.status();
          if (provider.state === "error") result.warning = [result.warning, provider.error].filter(Boolean).join(" ");
          send(200, { ...result, provider });
        }
      }
    } catch (error) {
      if (error instanceof InputError || error instanceof MaintenanceError) send(error.status, { error: error.message });
      else if (path.startsWith("/api/maintenance")) send(500, { error: "无法读取或保存维护设置，请检查本地文件与权限。" });
      else if (path === "/api/audit") send(500, { error: "无法读取操作记录，请检查文件权限和大小（上限 256 KiB）。" });
      else send(500, { error: "无法读写管理库，请检查目录权限、文件大小（上限 8 MiB）及 manager.key 是否匹配。" });
    }
  });
  await listen(server, port, { retryMs, signal, onBusy });
  maintenance.start();
  const service = {
    port: server.address().port,
    unref: () => server.unref(),
    close() {
      if (!closing) {
        sessions.clear();
        const networkClosed = new Promise(resolve => {
          const timeout = setTimeout(() => server.closeAllConnections?.(), 1500);
          timeout.unref();
          server.close(() => {
            clearTimeout(timeout);
            resolve();
          });
          server.closeIdleConnections?.();
        });
        if (ownsConnection) poolConnection.close();
        closing = Promise.all([networkClosed, maintenance.close(), authorization.close(), webLogin.close()]).then(() => {});
      }
      return closing;
    },
  };
  if (signal?.aborted) {
    await service.close();
    signal.throwIfAborted();
  }
  return service;
}
