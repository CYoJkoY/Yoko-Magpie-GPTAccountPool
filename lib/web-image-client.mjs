import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { boundedBytes, boundedText } from "./response-protocol.mjs";
import { ProviderError, providerLimits } from "./provider-config.mjs";
import { credentialExpiration, normalizeCredentials } from "./account-credentials.mjs";
import { renewableWebSession, webSessionHeaders } from "./web-session.mjs";
import { webImagePrompt } from "./web-image-models.mjs";
import { webImageReference } from "./web-image-reference.mjs";

export { webImageModel } from "./web-image-models.mjs";
const origin = "https://chatgpt.com";
const verification = (requirements = []) => new ProviderError(`网页绘图已暂停${requirements.length ? `（上游要求：${requirements.join("、")}）` : ""}：请先在 ChatGPT 网页完成验证，然后在管理页点击「重新接入并检查模型」后重试；会话失效时需更新网页会话。没有向 Codex 转发请求。`, 403, "web_verification_required");
const invalid = () => new ProviderError("ChatGPT 网页返回了无法识别的绘图响应。", 502, "invalid_web_image_response");
const object = value => value && typeof value === "object" && !Array.isArray(value);
const blockedKey = row => createHash("sha256").update(JSON.stringify([row.email, row.credentials])).digest("hex");
const safeKey = key => !["__proto__", "prototype", "constructor"].includes(key);

function checkEvent(value) {
  if (!object(value)) return;
  if (value.error || value.is_error) {
    const text = JSON.stringify(value);
    if (/rate.?limit|quota|Free plan limit/i.test(text)) throw new ProviderError("网页绘图额度暂不可用，请等待额度恢复。", 429, "web_image_rate_limited");
    if (/policy|safety|moderation/i.test(text)) throw new ProviderError("ChatGPT 网页拒绝了这次绘图请求。", 400, "web_image_refused");
    if (/verification|turnstile|captcha|challenge_required/i.test(text)) throw verification();
    throw new ProviderError("ChatGPT 网页绘图失败；没有自动重发。", 502, "web_image_failed");
  }
}

export function webImageCapability(models, initialized) {
  const items = Array.isArray(models?.models) ? models.models : [];
  const available = value => value === true || object(value) && value.enabled === true;
  const capable = item => [item?.capabilities, item?.product_features].some(features =>
    ["image_gen", "image_generation", "dalle"].some(key => available(features?.[key])));
  const global = initialized?.limits_progress?.some(item => item?.feature_name === "image_gen") ||
    [models?.features, initialized?.enabled_features].some(features => Array.isArray(features) &&
      features.some(item => ["image_gen", "image_generation"].includes(item)));
  if (!global && !items.some(capable)) {
    throw new ProviderError("网页会话未返回可确认的绘图能力，请先在 ChatGPT 网页检查此账号的绘图权限。", 503, "web_image_capability_unavailable");
  }
  return { model: "auto" };
}

function collectImages(value, found, depth = 0) {
  if (depth > 80) throw invalid();
  if (!value || typeof value !== "object") return;
  checkEvent(value);
  if (["user", "system", "developer"].includes(value.author?.role)) return;
  if (typeof value.conversation_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value.conversation_id)) found.conversationId = value.conversation_id;
  if (value.content_type === "image_asset_pointer" && typeof value.asset_pointer === "string") {
    const match = /^(file-service|sediment):\/\/([A-Za-z0-9_-]{1,200})$/.exec(value.asset_pointer);
    if (match && match[2] !== "file_upload" && !found.excluded?.has(match[2])) found.images.set(value.asset_pointer, { kind: match[1], id: match[2] });
  }
  for (const child of Object.values(value)) collectImages(child, found, depth + 1);
}

function deltaValue(document, operation, inherited = {}) {
  if (!object(operation)) throw invalid();
  const path = operation.p ?? inherited.path ?? "";
  const action = operation.o ?? inherited.action ?? "add";
  if (typeof path !== "string" || path && !path.startsWith("/")) throw invalid();
  if (action === "patch") {
    if (!Array.isArray(operation.v)) throw invalid();
    for (const patch of operation.v) document = deltaValue(document, patch, { path, action: "add" });
    return document;
  }
  if (!["add", "replace", "append"].includes(action)) throw invalid();
  const parts = path ? path.slice(1).split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~")) : [];
  if (parts.some(part => !safeKey(part))) throw invalid();
  const merge = current => {
    if (action !== "append" || current === undefined || current === null) return structuredClone(operation.v);
    if (typeof current === "string" && typeof operation.v === "string") return current + operation.v;
    if (Array.isArray(current)) return current.concat(operation.v);
    if (object(current) && object(operation.v)) return { ...current, ...operation.v };
    throw invalid();
  };
  if (!parts.length) return merge(document);
  if (!document || typeof document !== "object") throw invalid();
  let parent = document;
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(parent, part) || !parent[part] || typeof parent[part] !== "object") throw invalid();
    parent = parent[part];
  }
  const key = parts.at(-1);
  if (Array.isArray(parent) && !/^(0|[1-9]\d*)$/.test(key)) throw invalid();
  if (Array.isArray(parent) && Number(key) > parent.length) throw invalid();
  parent[key] = merge(Object.hasOwn(parent, key) ? parent[key] : undefined);
  return document;
}

export function parseWebImageEvents(text, excluded = new Set()) {
  const found = { conversationId: undefined, images: new Map(), excluded };
  const documents = new Map();
  let document, path = "", action = "add";
  for (const block of text.replace(/\r\n?/g, "\n").split("\n\n")) {
    if (Buffer.byteLength(block) > providerLimits.eventBytes) throw invalid();
    const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    let value;
    try { value = JSON.parse(data); } catch { throw invalid(); }
    checkEvent(value);
    if (object(value) && Object.hasOwn(value, "v")) {
      document = deltaValue(document, value, { path, action });
      path = value.p ?? path;
      action = value.o ?? action;
      documents.set(document?.message?.id || document?.id || "latest", document);
      if (documents.size > 1000) throw invalid();
    } else collectImages(value, found);
  }
  for (const value of documents.values()) collectImages(value, found);
  return found;
}

function mediaURL(raw) {
  let url;
  try { url = new URL(raw, origin); } catch { throw invalid(); }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
    !(url.hostname === "chatgpt.com" || url.hostname.endsWith(".oaiusercontent.com") || url.hostname.endsWith(".blob.core.windows.net"))) throw invalid();
  return url;
}

export function createWebImageClient({ fetcher = fetch, transportFactory, pollMs = 2000, pollAttempts = 90, now = Date.now,
  wait = (milliseconds, signal) => delay(milliseconds, undefined, { signal }), rejected = () => {} } = {}) {
  const blocked = new Map();
  const devices = new Map();
  const sessions = new Map();
  const transports = new AsyncLocalStorage();
  const network = (url, options) => (transports.getStore()?.fetch || fetcher)(url, options);

  async function credentials(row, signal, renew) {
    const key = blockedKey(row);
    const cached = sessions.get(key);
    if (!renew && cached?.expires > now()) return cached.credentials;
    const saved = row.credentials;
    if (!renew && saved.webAccessToken && credentialExpiration({ accessToken: saved.webAccessToken, expiresAt: saved.webExpiresAt }) > now()) return saved;
    if (!renewableWebSession(saved, now())) {
      throw new ProviderError("ChatGPT 网页会话已失效或缺少可用的网页登录资料；无需为此进行 Codex 授权。", 401, "web_session_required");
    }
    const value = await json(row, "/api/auth/session", { signal, session: true });
    if (!object(value) || !value.accessToken || typeof value.user?.email !== "string") {
      throw new ProviderError("ChatGPT 网页会话已失效，请重新网页登录。", 401, "web_session_required");
    }
    if (value.user.email.toLowerCase() !== row.email.toLowerCase()) {
      throw new ProviderError("网页会话与账号邮箱不一致，请重新登录对应账号。", 409, "web_identity_mismatch");
    }
    let token;
    try {
      token = normalizeCredentials({ webAccessToken: value.accessToken,
        ...(value.expires !== undefined ? { webExpiresAt: value.expires } : {}) });
    } catch { throw invalid(); }
    const expires = credentialExpiration({ accessToken: token.webAccessToken, expiresAt: token.webExpiresAt });
    if (!token.webAccessToken || expires <= now()) throw new ProviderError("ChatGPT 网页会话已失效，请重新网页登录。", 401, "web_session_required");
    const result = { ...saved, ...token };
    if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value);
    sessions.set(key, { credentials: result, expires: Math.min(expires, now() + 300000) });
    return result;
  }

  async function headers(row, path, signal, renew) {
    const key = blockedKey(row);
    if (blocked.has(key)) throw blocked.get(key);
    if (!devices.has(key)) {
      if (devices.size >= 1000) devices.delete(devices.keys().next().value);
      devices.set(key, randomUUID());
    }
    const resolved = await credentials(row, signal, renew);
    const result = new Headers({ Authorization: `Bearer ${resolved.webAccessToken}`, Accept: "application/json",
      Origin: origin, Referer: `${origin}/`, "OAI-Device-Id": devices.get(key), "OAI-Language": "zh-CN",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" });
    for (const [name, value] of webSessionHeaders(row.credentials, path, now())) result.set(name, value);
    if (row.credentials.webAccountId) result.set("chatgpt-account-id", row.credentials.webAccountId);
    return result;
  }

  async function request(row, path, { signal, method = "GET", body, extraHeaders, session = false, renew = false, allowHtml = false } = {}) {
    signal?.throwIfAborted();
    if (blocked.has(blockedKey(row))) throw blocked.get(blockedKey(row));
    const auth = session ? webSessionHeaders(row.credentials, path, now()) : await headers(row, path, signal, renew);
    auth.set("Accept", "application/json");
    if (body !== undefined) auth.set("Content-Type", "application/json");
    for (const [name, value] of new Headers(extraHeaders)) auth.set(name, value);
    let response;
    try {
      response = await network(`${origin}${path}`, { method, headers: auth,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: "error", credentials: "omit" });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (["AbortError", "TimeoutError"].includes(error?.name)) throw error;
      throw new ProviderError("无法连接 ChatGPT 网页服务，请稍后重试。", 503, "web_image_unavailable");
    }
    const verificationFailure = () => Object.assign(verification(), { upstreamStatus: response.status,
      safeToFailover: method !== "POST" || path !== "/backend-api/f/conversation" || response.status < 500 });
    if (response.headers.get("cf-mitigated") === "challenge") {
      await response.body?.cancel();
      throw verificationFailure();
    }
    const html = response.headers.get("content-type")?.toLowerCase().includes("text/html");
    if (!response.ok) {
      if (response.status === 401 && path === "/backend-api/me" && !renew && renewableWebSession(row.credentials, now())) {
        await response.body?.cancel();
        sessions.delete(blockedKey(row));
        return request(row, path, { signal, method, body, extraHeaders, renew: true });
      }
      let text;
      try { text = response.body ? await boundedText(response.body, 65536, signal) : ""; }
      catch (error) { rejected(row, response); throw error; }
      if (!html && /verification_required|challenge_required|captcha|turnstile/i.test(text)) {
        throw verificationFailure();
      }
      rejected(row, response);
      if (response.status === 401) throw new ProviderError("ChatGPT 网页会话已失效，请重新网页登录；无需为此进行 Codex 授权。", 401, "web_session_required");
      if (response.status === 429) throw new ProviderError("ChatGPT 网页绘图请求受到限流，请稍后重试。", 429, "web_image_rate_limited");
      throw new ProviderError("ChatGPT 网页暂时拒绝了绘图请求，请在网页检查账号状态。", response.status === 403 ? 403 : 502, "web_image_unavailable");
    }
    if (html && !allowHtml) {
      await response.body?.cancel();
      throw invalid();
    }
    return response;
  }

  function parseResult(row, response, parse) {
    try { return parse(); }
    catch (error) {
      if (error.code === "web_image_rate_limited") rejected(row, new Response(null, { status: 429, headers: response.headers }));
      throw error;
    }
  }

  async function json(row, path, options) {
    const response = await request(row, path, options);
    if (!response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel();
      throw invalid();
    }
    let value;
    try { value = JSON.parse(await boundedText(response.body, providerLimits.catalogBytes, options?.signal)); }
    catch (error) { if (error instanceof SyntaxError) throw invalid(); throw error; }
    parseResult(row, response, () => checkEvent(value));
    return value;
  }

  async function discover(row, signal) {
    const identity = await json(row, "/backend-api/me", { signal });
    if (typeof identity?.email !== "string" || identity.email.toLowerCase() !== row.email.toLowerCase()) {
      throw new ProviderError("网页会话与账号邮箱不一致，请重新登录对应账号。", 409, "web_identity_mismatch");
    }
    const initialized = await json(row, "/backend-api/conversation/init", { signal, method: "POST",
      body: { gizmo_id: null, requested_default_model: null, conversation_id: null, timezone_offset_min: 0 } });
    let models;
    try { models = await json(row, "/backend-api/models", { signal }); }
    catch (error) {
      if (error.code !== "web_image_unavailable") throw error;
      return webImageCapability({}, initialized);
    }
    return webImageCapability(models, initialized);
  }

  async function generate(row, capability, body, signal, onAccepted) {
    const prompt = webImagePrompt(body);
    const references = [];
    if (body.images?.length > 10) throw new ProviderError("网页图片编辑每次最多支持 10 张参考图。", 400, "invalid_web_reference");
    const inputs = (body.images || []).map(webImageReference);
    const sentinel = await json(row, "/backend-api/sentinel/chat-requirements", { signal, method: "POST", body: {} });
    if (["turnstile", "arkose", "proofofwork"].some(key => sentinel?.[key] != null &&
      (!object(sentinel[key]) || typeof sentinel[key].required !== "boolean"))) throw invalid();
    const requirements = [["turnstile", "Turnstile 验证"], ["arkose", "Arkose 验证"], ["proofofwork", "浏览器安全检查"]]
      .filter(([key]) => sentinel?.[key]?.required === true).map(([, label]) => label);
    if (requirements.length) throw verification(requirements);
    if (typeof sentinel?.token !== "string" || !sentinel.token) throw invalid();
    const extraHeaders = { "OpenAI-Sentinel-Chat-Requirements-Token": sentinel.token };
    for (const input of inputs) references.push(await upload(row, input, signal));
    const parent = randomUUID(), messageId = randomUUID();
    const common = { action: "next", parent_message_id: parent, model: "auto",
      timezone_offset_min: 0, timezone: "UTC", conversation_mode: { kind: "primary_assistant" },
      system_hints: ["picture_v2"], supports_buffering: true, supported_encodings: ["v1"],
      client_contextual_info: { app_name: "chatgpt.com" } };
    const message = { id: messageId, author: { role: "user" }, content: references.length ?
      { content_type: "multimodal_text", parts: [...references.map(item => ({ content_type: "image_asset_pointer",
        asset_pointer: `file-service://${item.id}`, width: item.width, height: item.height, size_bytes: item.size })), prompt] } :
      { content_type: "text", parts: [prompt] } };
    const prepared = await json(row, "/backend-api/f/conversation/prepare", { signal, method: "POST", extraHeaders,
      body: { ...common, fork_from_shared_post: false, client_prepare_state: "success", partial_query: message } });
    if (typeof prepared?.conduit_token !== "string" || !prepared.conduit_token) throw invalid();
    const response = await request(row, "/backend-api/f/conversation", { signal, method: "POST",
      extraHeaders: { ...extraHeaders, Accept: "text/event-stream", "X-Conduit-Token": prepared.conduit_token,
        "X-Oai-Turn-Trace-Id": randomUUID() },
      body: { ...common, client_prepare_state: "sent", messages: [{ ...message, create_time: Date.now() / 1000,
        metadata: { system_hints: ["picture_v2"], developer_mode_connector_ids: [], selected_github_repos: [],
          selected_all_github_repos: false, serialization_metadata: { custom_symbol_offsets: [] },
          ...(references.length ? { attachments: references.map(item => ({ id: item.id, mimeType: item.mimeType,
            name: item.name, size: item.size, width: item.width, height: item.height })) } : {}) } }],
        enable_message_followups: true, force_parallel_switch: "auto", paragen_cot_summary_display_override: "allow" } });
    onAccepted();
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      if (response.headers.get("content-type")?.includes("application/json")) {
        const text = await boundedText(response.body, 64 * 1024, signal);
        let value;
        try { value = JSON.parse(text); } catch { throw invalid(); }
        parseResult(row, response, () => checkEvent(value));
      }
      await response.body?.cancel();
      throw invalid();
    }
    const text = await boundedText(response.body, providerLimits.responseBytes, signal);
    const found = parseResult(row, response, () => parseWebImageEvents(text, new Set(references.map(item => item.id))));
    for (let attempt = 0; !found.images.size && attempt < pollAttempts; attempt++) {
      if (!found.conversationId) throw invalid();
      await wait(pollMs, signal);
      const value = await json(row, `/backend-api/conversation/${found.conversationId}`, { signal });
      collectImages(value, found);
    }
    if (!found.images.size) throw new ProviderError("网页绘图等待超时；没有自动重发。", 504, "web_image_timeout");
    const image = found.images.values().next().value;
    if (image.kind === "sediment" && !found.conversationId) throw invalid();
    const path = image.kind === "sediment" ? `/backend-api/conversation/${found.conversationId}/attachment/${image.id}/download` :
      `/backend-api/files/${image.id}/download`;
    let resolved;
    try { resolved = await json(row, path, { signal }); }
    catch (error) {
      if (image.kind !== "file-service" || error.status !== 502 || error.code !== "web_image_unavailable") throw error;
      resolved = await json(row, `/backend-api/files/download/${image.id}`, { signal });
    }
    if (typeof (resolved?.download_url || resolved?.url) !== "string") throw invalid();
    let url = mediaURL(resolved.download_url || resolved.url);
    for (let redirects = 0; redirects <= 3; redirects++) {
      const download = await network(url.href, { signal, redirect: "manual", credentials: "omit",
        headers: url.origin === origin ? await headers(row, url.pathname, signal) : new Headers({ Accept: "image/*" }) });
      if ([301, 302, 303, 307, 308].includes(download.status)) {
        const location = download.headers.get("location");
        await download.body?.cancel();
        if (!location) throw invalid();
        url = mediaURL(new URL(location, url).href);
        continue;
      }
      if (!download.ok || !download.headers.get("content-type")?.startsWith("image/")) {
        await download.body?.cancel();
        throw new ProviderError("网页绘图已生成，但图片文件暂时无法下载；没有重新生成。", 502, "web_image_download_failed");
      }
      const bytes = await boundedBytes(download.body, 24 * 1024 * 1024, signal);
      return Response.json({ created: Math.floor(now() / 1000), data: [{ b64_json: bytes.toString("base64") }] });
    }
    throw invalid();
  }

  async function upload(row, input, signal) {
    const value = await json(row, "/backend-api/files", { signal, method: "POST", body: {
      file_name: input.name, file_size: input.bytes.length, use_case: "multimodal", width: input.width, height: input.height } });
    if (typeof value?.file_id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value.file_id) || typeof value.upload_url !== "string") throw invalid();
    const url = mediaURL(value.upload_url);
    const response = await network(url.href, { method: "PUT", signal, redirect: "error", credentials: "omit",
      headers: { "Content-Type": input.mimeType, "x-ms-blob-type": "BlockBlob", "x-ms-version": "2020-04-08", Origin: origin, Referer: `${origin}/` }, body: input.bytes });
    await response.body?.cancel();
    if (!response.ok) throw new ProviderError("参考图上传失败；没有开始生成图片。", 502, "web_image_upload_failed");
    await json(row, `/backend-api/files/${value.file_id}/uploaded`, { signal, method: "POST", body: {} });
    return { id: value.file_id, width: input.width, height: input.height, size: input.bytes.length,
      mimeType: input.mimeType, name: input.name };
  }

  const guarded = operation => async (row, ...args) => {
    let transport;
    let accepted = false;
    try {
      const signal = operation === generate ? args[2] : args[0];
      signal?.throwIfAborted();
      if (blocked.has(blockedKey(row))) throw blocked.get(blockedKey(row));
      transport = await transportFactory?.(signal);
      return await transports.run(transport, async () => {
        if (transport) {
          const bootstrap = await request(row, "/", { signal, session: true, allowHtml: true,
            extraHeaders: { Accept: "text/html", "User-Agent": webSessionHeaders(row.credentials, "/", now()).get("User-Agent") ||
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36" } });
          await boundedBytes(bootstrap.body, 8 * 1024 * 1024, signal);
        }
        return operation === generate ? generate(row, args[0], args[1], signal, () => { accepted = true; }) : operation(row, ...args);
      });
    }
    catch (error) {
      if (error?.code === "web_verification_required") {
        if (blocked.size >= 1000) blocked.delete(blocked.keys().next().value);
        blocked.set(blockedKey(row), error);
      }
      if (operation === generate && !accepted && error.safeToFailover !== false &&
        error instanceof ProviderError && [401, 403, 429].includes(error.status)) {
        const rejection = new ProviderError(error.message, error.status, error.code, error.retryAfter);
        rejection.safeToFailover = true;
        throw rejection;
      }
      throw error;
    }
    finally { transport?.close(); }
  };
  return { discover: guarded(discover), generate: guarded(generate), verificationError: row => blocked.get(blockedKey(row)),
    resetVerification() { blocked.clear(); sessions.clear(); } };
}
