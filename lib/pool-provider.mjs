import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { release } from "node:os";
import { readVault } from "./pool-vault.mjs";
import { createPoolRuntime, accountEligibility, webEligibility, providerCredentials, upstreamHeaders } from "./pool-runtime.mjs";
import { boundedBytes, boundedText, completedResponse, liveResponse, responseBody } from "./response-protocol.mjs";
import { imageCatalog, imageModelInfo, imageRequest, imageResponse } from "./image-protocol.mjs";
import { createWebImageClient } from "./web-image-client.mjs";
import { createBrowserWebImageClient } from "./web-image-browser.mjs";
import { isWebImageModel, webImageCatalog, webImagePrompt } from "./web-image-models.mjs";
import { createWebImageTransportFactory } from "./web-image-transport.mjs";
import { createDeviceOAuth } from "./device-oauth.mjs";
import { createFileSignin } from "./provider-signin.mjs";
import { providerID, providerName, poolMarker, codexBase, codexVersion, providerLimits, ProviderError, providerFailure } from "./provider-config.mjs";

const connected = auth => auth?.type === "api" && auth.key === poolMarker;
const providerIcon = `data:image/svg+xml;base64,${readFileSync(new URL("../icon.svg", import.meta.url)).toString("base64")}`;
const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 && value <= 10000000 ? value : fallback;
const credentialStamp = (row, now) => createHash("sha256").update(JSON.stringify([row.credentials || {}, providerCredentials(row, now)])).digest("hex");
const catalogStamp = (rows, now) => createHash("sha256").update(JSON.stringify(rows.map(row => [row.email, credentialStamp(row, now),
  accountEligibility(row, now), webEligibility(row, now), row.meta?.disabled, row.maintenance?.status, row.maintenance?.nextCheckAt]))).digest("hex");

async function connectionState(getAuth) {
  try { return connected(await getAuth()); }
  catch { throw new ProviderError("无法读取供应商连接信息，请重新连接本地账号池。", 503, "connection_unavailable"); }
}

function upstreamFailure(response) {
  if (response.status === 401) return new ProviderError("供应商拒绝了可用账号的授权，请刷新令牌或重新授权。", 401, "upstream_unauthorized");
  if (response.status === 403) return new ProviderError("可用账号没有目标模型权限，或供应商要求人工验证。", 403, "upstream_forbidden");
  if (response.status === 429) return new ProviderError("供应商已限流或额度不足，请等待账号冷却恢复。", 429, "upstream_rate_limited",
    /^\d{1,6}$/.test(response.headers.get("retry-after") || "") ? Number(response.headers.get("retry-after")) || 60 : 60);
  return new ProviderError("供应商未返回有效结果，请检查请求内容、账号权限或稍后重试。", 502, "upstream_error");
}

const retryableImageStatus = status => [401, 403, 429].includes(status);

function parseCatalog(data) {
  if (!Array.isArray(data?.models) || data.models.length > 500) throw new ProviderError("供应商没有返回有效模型列表。", 502, "invalid_catalog");
  const models = Object.create(null);
  const instructions = new Map();
  for (const item of data.models) {
    const id = item?.slug;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id) ||
      (item.visibility && item.visibility !== "list")) continue;
    models[id] = { id, name: typeof item.display_name === "string" ? item.display_name.slice(0, 200) : id,
      api: { id, url: codexBase, npm: "@ai-sdk/openai" }, provider: { npm: "@ai-sdk/openai" }, tool_call: true,
      reasoning: Array.isArray(item.supported_reasoning_levels) && item.supported_reasoning_levels.length > 0, temperature: false,
      limit: { context: positive(item.context_window, 128000), output: positive(item.max_output_tokens, 16384) },
      modalities: { input: item.input_modalities?.includes("image") ? ["text", "image"] : ["text"],
        output: Array.isArray(item.output_modalities) && item.output_modalities.includes("image") ?
          (item.output_modalities.includes("text") ? ["text", "image"] : ["image"]) : ["text"] } };
    const prompt = item.model_messages?.instructions_template || item.base_instructions;
    if (typeof prompt === "string" && prompt.length <= 150000) instructions.set(id, prompt);
  }
  imageCatalog(models, [], codexBase);
  return { models, instructions };
}

export function createPoolProvider(root, options = {}) {
  const runtime = createPoolRuntime(root, options);
  const accountCatalogs = new Map();
  const webCatalogs = new Map();
  const webDiscovering = new Set();
  const deadlineSignals = new WeakSet();
  const webImageMode = options.webImageMode ?? (options.environment || process.env).MAGPIE_GPTFREE_WEB_IMAGE_MODE ?? "http";
  if (!["http", "browser"].includes(webImageMode)) throw new ProviderError("网页绘图模式只能为 http 或 browser。", 400, "invalid_web_image_mode");
  const webImages = webImageMode === "browser" ? createBrowserWebImageClient({ launch: options.webBrowserLaunch,
    channel: (options.environment || process.env).MAGPIE_GPTFREE_WEB_IMAGE_BROWSER, now: runtime.now }) :
    createWebImageClient({ fetcher: runtime.fetcher, now: runtime.now,
      transportFactory: options.webTransportFactory || (!options.fetcher ? createWebImageTransportFactory(root) : undefined),
      rejected: (row, response) => runtime.rejected(row, response, "web", webDiscovering.has(row.email) ? "discovery" : "generation") });
  let catalog;
  let discovering;
  let catalogCursor = 0;
  let webImageStarted = false;

  async function discover() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { rows } = await readVault(root);
      const revision = catalogStamp(rows, runtime.now());
      for (const email of accountCatalogs.keys()) if (!rows.some(row => row.email === email)) accountCatalogs.delete(email);
      if (catalog?.revision === revision && catalog.expires > runtime.now()) return structuredClone(catalog.models);
      const pending = discovering ||= combinedCatalog(rows);
      let result;
      try { result = await pending; }
      finally { if (discovering === pending) discovering = undefined; }
      if (result.revision !== catalogStamp((await readVault(root)).rows, runtime.now())) continue;
      catalog = result;
      return structuredClone(result.models);
    }
    throw new ProviderError("模型检查期间账号资料发生变化，请重新检查模型。", 409, "account_changed");
  }

  async function webCatalog(row, signal, reserved = false) {
    const key = createHash("sha256").update(JSON.stringify([row.email, row.credentials])).digest("hex");
    const cached = webCatalogs.get(key);
    if (runtime.cooling(row, "web")) {
      if (cached?.error) throw cached.error;
      throw new ProviderError("网页账号正在冷却，请稍后重试。", 429, "accounts_cooling");
    }
    if (cached?.expires > runtime.now()) return cached.value;
    if (!reserved) {
      const reservation = await runtime.reserve(signal, candidate => candidate.email === row.email, "web", { trackTurn: false });
      try { return await webCatalog(reservation.row, signal, true); }
      finally { reservation.release(); }
    }
    await runtime.assertCurrent(row, "web");
    let value;
    webDiscovering.add(row.email);
    try { value = await webImages.discover(row, signal); }
    catch (error) {
      const upstreamFailure = !signal?.aborted || deadlineSignals.has(signal);
      if (upstreamFailure && error.code !== "web_verification_required" && !runtime.cooling(row, "web") &&
        (!(error instanceof ProviderError) || error.status >= 500 || [401, 403, 429].includes(error.status))) {
        runtime.rejected(row, new Response(null, { status: [401, 403, 429].includes(error.status) ? error.status : 503 }), "web", "discovery");
      }
      if (upstreamFailure && runtime.cooling(row, "web")) {
        if (webCatalogs.size >= 1000) webCatalogs.delete(webCatalogs.keys().next().value);
        webCatalogs.set(key, { error });
      }
      throw error;
    }
    finally { webDiscovering.delete(row.email); }
    await runtime.assertCurrent(row, "web");
    runtime.recovered(row, "web", "discovery");
    if (webCatalogs.size >= 1000) webCatalogs.delete(webCatalogs.keys().next().value);
    webCatalogs.set(key, { expires: runtime.now() + providerLimits.catalogMs, value });
    return value;
  }

  async function combinedCatalog(rows) {
    let result, failure;
    const signal = AbortSignal.timeout(providerLimits.catalogTimeoutMs);
    deadlineSignals.add(signal);
    if (rows.some(row => accountEligibility(row, runtime.now()) === "eligible")) {
      try { result = await availableCatalog(rows, signal); } catch (error) { failure = error; }
    }
    for (const row of rows.filter(item => webEligibility(item, runtime.now()) === "eligible").slice(0, providerLimits.catalogAccounts)) {
      if (signal.aborted) break;
      try {
        await webCatalog(row, signal);
        result ||= { models: {}, instructions: new Map(), revision: catalogStamp(rows, runtime.now()), expires: runtime.now() + providerLimits.catalogMs };
        Object.assign(result.models, webImageCatalog(codexBase));
        break;
      } catch (error) { failure = error; }
    }
    if (result) return result;
    if (failure) throw failure;
    const reservation = await runtime.reserve(AbortSignal.timeout(providerLimits.catalogTimeoutMs), () => true,
      rows.some(row => row.credentials?.webAccessToken || row.credentials?.sessionToken || row.credentials?.webSession) ? "web" : "codex");
    reservation.release();
    throw new ProviderError("此账号没有可用的模型。", 503, "no_models");
  }

  async function availableCatalog(rows, signal) {
    const examined = new Set();
    const eligible = rows.filter(row => accountEligibility(row, runtime.now()) === "eligible");
    for (const row of eligible) {
      const value = cachedCatalog(row);
      if (value) examined.add(row.email);
    }
    const unknown = eligible.filter(row => !examined.has(row.email));
    const start = unknown.length ? catalogCursor % unknown.length : 0;
    const ordered = [...unknown.slice(start), ...unknown.slice(0, start)].slice(0, providerLimits.catalogAccounts);
    const candidates = new Set(ordered.map(row => row.email));
    catalogCursor += ordered.length;
    let previousError;
    for (let attempt = 0; attempt < ordered.length && !signal.aborted; attempt++) {
      let reservation;
      try {
        reservation = await runtime.reserve(signal, row => candidates.has(row.email) && !examined.has(row.email));
        examined.add(reservation.row.email);
        await retrieveCatalog(reservation, signal);
      } catch (error) {
        if (["credentials_changed", "account_changed"].includes(error.code)) throw error;
        previousError = error;
        if (!reservation || signal.aborted) break;
      } finally { reservation?.release(); }
    }
    const currentRows = (await readVault(root)).rows;
    const currentModels = Object.create(null);
    for (const row of currentRows) {
      if (accountEligibility(row, runtime.now()) !== "eligible") continue;
      const value = cachedCatalog(row);
      if (value) Object.assign(currentModels, value.models);
    }
    if (Object.keys(currentModels).length) return { models: currentModels, revision: catalogStamp(currentRows, runtime.now()), expires: runtime.now() + providerLimits.catalogMs };
    throw previousError || new ProviderError("模型检查未完成，请重新检查模型。", 504, "model_discovery_timeout");
  }

  async function retrieveCatalog(supplied, signal = AbortSignal.timeout(providerLimits.catalogTimeoutMs)) {
    const reservation = supplied || await runtime.reserve(signal);
    try {
      let row = reservation.row;
      let credentials;
      async function request() {
        await runtime.assertCurrent(row);
        credentials = providerCredentials(row, runtime.now());
        return runtime.fetcher(`${codexBase}/models?client_version=${codexVersion}`, {
          headers: upstreamHeaders(credentials), signal, redirect: "error", credentials: "omit",
        });
      }
      let response = await request();
      if (response.status === 401 && credentials.refreshToken) {
        await response.body?.cancel();
        row = await runtime.prepare(row.email, signal, credentials.accessToken);
        reservation.row = row;
        response = await request();
      }
      if (!response.ok) {
        runtime.rejected(row, response);
        await response.body?.cancel();
        throw upstreamFailure(response);
      }
      let data;
      try { data = JSON.parse(await boundedText(response.body, providerLimits.catalogBytes, signal)); }
      catch (error) { if (error instanceof ProviderError) throw error; throw new ProviderError("模型列表内容无效。", 502, "invalid_catalog"); }
      const parsed = parseCatalog(data);
      const { rows } = await readVault(root);
      const current = rows.find(item => item.email === row.email);
      if (!current || accountEligibility(current, runtime.now()) !== "eligible" ||
        JSON.stringify(current.credentials) !== JSON.stringify(row.credentials) ||
        JSON.stringify(providerCredentials(current, runtime.now())) !== JSON.stringify(credentials)) throw new ProviderError("账号资料已改变，请刷新模型列表。", 409, "account_changed");
      const value = { ...parsed, revision: catalogStamp(rows, runtime.now()), credentials: credentialStamp(row, runtime.now()), expires: runtime.now() + providerLimits.catalogMs };
      accountCatalogs.set(row.email, value);
      return value;
    } catch (error) {
      if (["reauth_required", "refresh_unavailable", "identity_mismatch"].includes(error.code)) {
        runtime.rejected(reservation.row, new Response(null, { status: error.status }));
      }
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("无法读取供应商模型列表，请检查网络、授权与模型权限。", 503, "catalog_unavailable");
    } finally { if (!supplied) reservation.release(); }
  }

  function cachedCatalog(row) {
    const value = accountCatalogs.get(row.email);
    return value?.credentials === credentialStamp(row, runtime.now()) && value.expires > runtime.now() ? value : null;
  }

  async function modelReservation(model, signal) {
    const examined = new Set();
    const rows = (await readVault(root)).rows;
    const proven = new Set(rows.filter(row => Object.hasOwn(cachedCatalog(row)?.models || {}, model)).map(row => row.email));
    const catalogSignal = AbortSignal.any([signal, AbortSignal.timeout(providerLimits.catalogTimeoutMs)]);
    let previousError;
    for (let attempt = 0; attempt < providerLimits.routingAccounts; attempt++) {
      let reservation;
      try {
        try {
          reservation = await runtime.reserve(catalogSignal, row => !examined.has(row.email) && proven.has(row.email));
        } catch (error) {
          if (!["no_matching_accounts", "account_busy", "accounts_cooling", "reauth_required", "refresh_unavailable", "identity_mismatch", "account_unavailable"].includes(error.code)) throw error;
          try { reservation = await runtime.reserve(catalogSignal, row => !examined.has(row.email) && !cachedCatalog(row)); }
          catch (fallback) {
            if (fallback.code === "no_matching_accounts" && error.code !== "no_matching_accounts") throw error;
            throw fallback;
          }
        }
        examined.add(reservation.row.email);
        const value = cachedCatalog(reservation.row) || await retrieveCatalog(reservation, catalogSignal);
        if (Object.hasOwn(value.models, model)) {
          return { ...reservation, instructions: value.instructions.get(model) };
        }
      } catch (error) {
        reservation?.release();
        if (catalogSignal.aborted || ["credentials_changed", "account_changed"].includes(error.code)) throw error;
        if (!reservation) {
          if (!previousError && error.code === "no_matching_accounts") break;
          throw previousError || error;
        }
        previousError = error;
        continue;
      }
      reservation.release();
    }
    if (previousError) throw previousError;
    throw new ProviderError("已检查的账号均无目标模型权限，请在供应商页刷新模型列表。", 403, "model_unavailable");
  }

  async function poolFetch(input, init) {
    let reservation;
    let transferred = false;
    let attempted = false;
    let successful = false;
    let channel = "codex";
    const controller = new AbortController();
    let timeout;
    let timedOut = false;
    let unlink = () => {};
    try {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const endpoint = url.pathname.slice(new URL(codexBase).pathname.length);
      const drawing = ["/images/generations", "/images/edits"].includes(endpoint);
      if (url.origin !== new URL(codexBase).origin || url.username || url.password || url.hash || url.search ||
        !url.pathname.startsWith(`${new URL(codexBase).pathname}/`) ||
        (!drawing && endpoint !== "/responses") || request.method !== "POST") {
        throw new ProviderError("此供应商仅支持固定地址的 Responses、生图和图片编辑请求。", 400, "unsupported_endpoint");
      }
      if (request.signal.aborted) throw request.signal.reason;
      const abort = () => controller.abort(request.signal.reason);
      request.signal.addEventListener("abort", abort, { once: true });
      unlink = () => request.signal.removeEventListener("abort", abort);
      timeout = setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOut = true;
        deadlineSignals.add(controller.signal);
        controller.abort(new Error("Request timeout"));
      }, providerLimits.requestTimeoutMs);
      timeout.unref?.();
      const signal = controller.signal;
      let body;
      let image;
      if (!request.body) throw new ProviderError("请求需要 JSON 正文。", 400, "invalid_json");
      try {
        if (drawing) {
          image = await imageRequest(request, await boundedBytes(request.body, providerLimits.requestBytes, signal),
            endpoint === "/images/edits", providerLimits.requestBytes * 2, signal);
          body = image.body;
        } else body = JSON.parse(await boundedText(request.body, providerLimits.requestBytes, signal));
      }
      catch (error) { if (error instanceof ProviderError) throw error; throw new ProviderError("请求正文不是有效的 JSON。", 400, "invalid_json"); }
      if (drawing) {
        if (body.model !== "gpt-image-2" && !isWebImageModel(body.model)) throw new ProviderError("未知的绘图模型，请刷新绘图模型列表。", 400, "unknown_model");
        channel = isWebImageModel(body.model) ? "web" : "codex";
        if (channel === "web") webImagePrompt(body);
        const examined = new Set();
        let previousError;
        let result;
        for (let imageAttempt = 0; imageAttempt < providerLimits.imageAttempts; imageAttempt++) {
          let verificationError;
          try {
            reservation = await runtime.reserve(signal, row => {
              if (examined.has(row.email)) return false;
              const blocked = channel === "web" && webImages.verificationError(row);
              if (blocked) verificationError = blocked;
              return !blocked;
            }, channel, {
              limit: providerLimits.imageAttempts - examined.size,
              onSelected: row => examined.add(row.email),
              preferred: row => {
                if (channel !== "web" || webImageStarted && !examined.size) return false;
                const cached = webCatalogs.get(createHash("sha256").update(JSON.stringify([row.email, row.credentials])).digest("hex"));
                return cached?.expires > runtime.now() && Boolean(cached.value?.model);
              },
            });
          } catch (error) {
            if (previousError && ["accounts_cooling", "no_eligible_accounts", "no_matching_accounts"].includes(error.code)) throw previousError;
            if (verificationError && error.code === "no_matching_accounts") throw verificationError;
            throw error;
          }
          if (channel === "web") webImageStarted = true;
          examined.add(reservation.row.email);
          await runtime.assertCurrent(reservation.row, channel);
          let response;
          let retryError;
          try {
            if (channel === "web") {
              const capability = await webCatalog(reservation.row, signal, true);
              await runtime.assertCurrent(reservation.row, "web");
              attempted = true;
              response = await webImages.generate(reservation.row, capability, body, signal);
            } else {
              const headers = upstreamHeaders(providerCredentials(reservation.row, runtime.now()));
              headers.set("Content-Type", "application/json");
              headers.set("Accept", "application/json");
              headers.delete("OpenAI-Beta");
              headers.set("originator", "codex_cli_rs");
              const system = process.platform === "win32" ? `Windows ${release()}` : process.platform === "darwin" ? `Mac OS ${release()}` : `Linux ${release()}`;
              const architecture = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
              const terminal = process.platform === "win32" ? "WindowsTerminal" : process.platform === "darwin" ? "Apple_Terminal/455" : "xterm-256color";
              headers.set("User-Agent", `codex_cli_rs/${codexVersion} (${system}; ${architecture}) ${terminal}`);
              headers.set("x-codex-imagegen-request-id", randomUUID());
              headers.set("x-codex-image-turn-id", randomUUID());
              const serialized = JSON.stringify(body);
              if (Buffer.byteLength(serialized) > providerLimits.requestBytes * 2) throw new ProviderError("请求体过大。", 413, "request_too_large");
              attempted = true;
              response = await runtime.fetcher(`${codexBase}${endpoint}`, {
                method: "POST", headers, body: serialized, signal, redirect: "error", credentials: "omit" });
            }
            if (!response.ok) {
              runtime.rejected(reservation.row, response, channel);
              await response.body?.cancel();
              const error = upstreamFailure(response);
              if (!retryableImageStatus(response.status) || imageAttempt + 1 >= providerLimits.imageAttempts) throw error;
              retryError = error;
            }
          } catch (error) {
            if (!reservation) throw error;
            if (!signal.aborted && error.code !== "web_verification_required" && (!response || response.ok) &&
              !runtime.cooling(reservation.row, channel) &&
              (!(error instanceof ProviderError) || error.status >= 500 || retryableImageStatus(error.status))) {
              runtime.rejected(reservation.row, new Response(null, { status: [401, 403, 429].includes(error.status) ? error.status : 503 }), channel);
            }
            if ((response && !response.ok) || channel !== "web" || (attempted && !error?.safeToFailover) || !Number.isInteger(error?.status) ||
              !(retryableImageStatus(error.status) || !attempted && error.code === "web_image_capability_unavailable") ||
              imageAttempt + 1 >= providerLimits.imageAttempts) throw error;
            retryError = error;
          }
          if (retryError) {
            if (examined.size >= providerLimits.imageAttempts) throw retryError;
            previousError = retryError;
            runtime.record(reservation.row, false, channel);
            attempted = false;
            reservation.release();
            reservation = undefined;
            continue;
          }
          result = await imageResponse(response, image, signal);
          await runtime.assertCurrent(reservation.row, channel);
          successful = true;
          break;
        }
        if (!successful) throw previousError || new ProviderError("没有可用账号完成图片生成。", 503, "image_routing_exhausted");
        return result;
      }
      responseBody(body);
      if (body.model === "gpt-image-2" || isWebImageModel(body.model)) throw new ProviderError("绘图模型需要使用 /images/generations 或 /images/edits，而不是对话接口。", 400, "image_endpoint_required");
      reservation = await modelReservation(body.model, signal);
      const serialized = responseBody(body, reservation.instructions);
      await runtime.assertCurrent(reservation.row);
      const headers = upstreamHeaders(providerCredentials(reservation.row, runtime.now()));
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "text/event-stream");
      attempted = true;
      const response = await runtime.fetcher(`${codexBase}/responses`, {
        method: "POST", headers, body: serialized, signal, redirect: "error", credentials: "omit",
      });
      if (!response.ok) {
        runtime.rejected(reservation.row, response);
        await response.body?.cancel();
        throw upstreamFailure(response);
      }
      if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
        await response.body?.cancel();
        throw new ProviderError("供应商没有返回 Responses 事件流。", 502, "invalid_content_type");
      }
      if (!body.stream) {
        const completed = await completedResponse(response, signal);
        successful = true;
        return completed;
      }
      const result = liveResponse(response, controller, signal, success => {
        clearTimeout(timeout);
        unlink();
        reservation.release();
        runtime.record(reservation.row, success, channel);
      });
      transferred = true;
      return result;
    } catch (error) {
      if (reservation && attempted && !successful && !runtime.cooling(reservation.row, channel) &&
        (timedOut || (!controller.signal.aborted && (!(error instanceof ProviderError) ||
          ["image_generation_failed", "empty_body", "body_too_large"].includes(error.code))))) {
        runtime.rejected(reservation.row, new Response(null, { status: 503 }), channel);
      }
      if (controller.signal.aborted) return providerFailure(new ProviderError("请求已取消或等待超时；没有自动重发。", 504, "request_aborted"));
      return providerFailure(error);
    } finally {
      if (!transferred) {
        clearTimeout(timeout);
        unlink();
        controller.abort();
        reservation?.release();
        if (attempted && reservation) runtime.record(reservation.row, successful, channel);
      }
    }
  }

  return {
    config: async config => {
      config.provider ??= {};
      config.provider[providerID] ??= { name: providerName, npm: "@ai-sdk/openai", api: codexBase, models: {} };
    },
    auth: {
      provider: providerID,
      icon: providerIcon,
      single: true,
      maxConcurrency: providerLimits.concurrency,
      methods: [createDeviceOAuth(root, options), { type: "api", label: "连接已有账号池（无需重复登录）", keyless: true,
        async authorize() {
          try {
            const { rows } = await readVault(root);
            if (!rows.length) return { type: "failed", error: "账号池尚无账号。请先在管理页导入账号，或选择「官方设备码登录并加入号池（首次使用）」完成授权。" };
            return { type: "success", key: poolMarker };
          } catch { return { type: "failed", error: "无法读取本地账号库，请先在管理页检查存储与文件权限。" }; }
        } }, createFileSignin(root, options)],
      async loader(getAuth) {
        if (!await connectionState(getAuth)) return {};
        return { baseURL: codexBase, apiKey: poolMarker, maxRetries: 0,
          fetch: async (input, init) => {
            try {
              if (!await connectionState(getAuth)) return providerFailure(new ProviderError("本地账号池连接已断开，请重新连接供应商。", 401, "pool_disconnected"));
              return poolFetch(input, init);
            } catch (error) { return providerFailure(error); }
          } };
      },
    },
    provider: {
      id: providerID,
      async models(_provider, { auth, refresh = false } = {}) {
        if (!connected(auth)) return {};
        try {
          if (refresh) {
            if (discovering) await discovering.catch(() => {});
            catalog = undefined;
            accountCatalogs.clear();
            webCatalogs.clear();
            webImages.resetVerification();
          }
          return await discover();
        }
        catch (error) {
          if (error instanceof ProviderError) throw error;
          if (["TimeoutError", "AbortError"].includes(error?.name)) {
            throw new ProviderError("模型检查超时或已取消，请检查网络连接后重新接入；本地账号库未因此失效。", 504, "model_discovery_timeout");
          }
          throw new ProviderError("无法读取本地账号库，请检查管理页与文件权限。", 503, "registry_unavailable");
        }
      },
    },
  };
}
