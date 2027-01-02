import { ProviderError, providerLimits } from "./provider-config.mjs";

export async function boundedBytes(body, maxBytes, signal) {
  if (!body) throw new ProviderError("请求或响应内容为空。", 502, "empty_body");
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ProviderError("请求或响应内容超出大小限制。", 413, "body_too_large");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export async function boundedText(body, maxBytes, signal) {
  return (await boundedBytes(body, maxBytes, signal)).toString("utf8");
}

export function responseBody(value, instructions) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.model !== "string" || !value.model) {
    throw new ProviderError("请求需要模型名称及 Responses 格式的消息。", 400, "invalid_request");
  }
  if (value.previous_response_id) throw new ProviderError("号池不保存云端会话，请发送完整消息历史。", 400, "stateful_request_unsupported");
  if (value.stream !== undefined && typeof value.stream !== "boolean") throw new ProviderError("stream 必须为布尔值。", 400, "invalid_request");
  const body = { ...value, store: false, stream: true };
  for (const key of ["max_output_tokens", "max_completion_tokens", "temperature", "top_p", "user", "safety_identifier", "previous_response_id", "prompt_cache_options"]) delete body[key];
  if (!Array.isArray(body.input) && typeof body.input !== "string") throw new ProviderError("消息列表格式不正确。", 400, "invalid_input");
  if (typeof body.input === "string") body.input = [{ role: "user", content: [{ type: "input_text", text: body.input }] }];
  if (body.input.some(item => item?.type === "item_reference")) throw new ProviderError("不支持仅含引用的历史消息，请发送完整消息历史。", 400, "stateful_request_unsupported");
  body.input = body.input.map(item => {
    if (!item || typeof item !== "object") throw new ProviderError("消息列表格式不正确。", 400, "invalid_input");
    const copy = { ...item };
    delete copy.id;
    if (copy.type === "message" || copy.type === "reasoning") delete copy.status;
    if (copy.role === "system") copy.role = "developer";
    return copy;
  });
  body.instructions = typeof body.instructions === "string" && body.instructions.trim() ? body.instructions : instructions || "You are a helpful assistant.";
  if (body.reasoning !== undefined) {
    if (!body.reasoning || typeof body.reasoning !== "object" || Array.isArray(body.reasoning)) {
      throw new ProviderError("reasoning 必须为对象。", 400, "invalid_request");
    }
    body.reasoning = { ...body.reasoning };
    if (body.reasoning.effort === "ultra") body.reasoning.effort = "max";
    if (body.reasoning.effort !== "none" && !body.reasoning.summary) body.reasoning.summary = "auto";
  }
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.some(value => typeof value !== "string"))) {
    throw new ProviderError("include 必须为字符串列表。", 400, "invalid_request");
  }
  if (body.reasoning?.effort !== "none") body.include = [...new Set([...(body.include || []), "reasoning.encrypted_content"])];
  return JSON.stringify(body);
}

export async function completedResponse(response, signal) {
  const text = await boundedText(response.body, providerLimits.responseBytes, signal);
  let completed;
  for (const block of text.replace(/\r\n/g, "\n").split(/\n\n/)) {
    if (Buffer.byteLength(block) > providerLimits.eventBytes) throw new ProviderError("响应事件过大。", 502, "invalid_stream");
    const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    let event;
    try { event = JSON.parse(data); } catch { throw new ProviderError("供应商返回了无效的流式响应。", 502, "invalid_stream"); }
    if (event.type === "error" || event.type === "response.failed") throw new ProviderError("供应商未能完成请求，请检查账号状态。", 502, "upstream_failed");
    if (["response.completed", "response.incomplete"].includes(event.type) && event.response?.id) completed = event.response;
  }
  if (!completed) throw new ProviderError("响应在完成前中断；为避免重复生成，未自动重发。", 502, "incomplete_stream");
  return Response.json(completed, { headers: { "Cache-Control": "no-store" } });
}

export function liveResponse(response, controller, signal, release) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let buffer = "";
  let successful = false;
  let terminal = false;
  let pending = [];
  let settled = false;
  let target;
  function finish() {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", abort);
    release(successful);
  }
  function abort() {
    successful = false;
    void reader.cancel().catch(() => {});
    try { target?.error(new ProviderError("请求已取消或响应超时。", 504, "request_aborted")); } catch {}
    finish();
  }
  function events(text, final = false) {
    buffer += text;
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = final ? "" : blocks.pop();
    if (!final && Buffer.byteLength(buffer) > providerLimits.eventBytes) throw new Error("Oversized event");
    const output = [];
    for (const block of blocks) {
      if (!block.trim()) continue;
      if (Buffer.byteLength(block) > providerLimits.eventBytes) throw new Error("Oversized event");
      const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") { output.push(encoder.encode(block + "\n\n")); continue; }
      const event = JSON.parse(data);
      if (["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type)) terminal = true;
      if (event.type === "response.completed" || event.type === "response.incomplete") successful = true;
      if (event.type === "error" || event.type === "response.failed") {
        successful = false;
        const error = { message: "供应商未能完成请求；没有自动重发。", type: "provider_error", code: "upstream_failed" };
        const safe = event.type === "error" ? { ...error, type: "error" } :
          { type: "response.failed", response: { status: "failed", error } };
        output.push(encoder.encode(`data: ${JSON.stringify(safe)}\n\n`));
      } else output.push(encoder.encode(block + "\n\n"));
    }
    return output;
  }
  const body = new ReadableStream({
    start(stream) {
      target = stream;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(stream) {
      if (settled) return;
      try {
        while (!pending.length) {
          const { done, value } = await reader.read();
          if (settled) return;
          pending = events(decoder.decode(value, { stream: !done }), done);
          if (done) {
            if (!terminal) throw new Error("Incomplete stream");
            for (const chunk of pending) stream.enqueue(chunk);
            stream.close();
            finish();
            return;
          }
        }
        stream.enqueue(pending.shift());
      } catch {
        successful = false;
        void reader.cancel().catch(() => {});
        try { stream.error(new ProviderError("流式连接中断；请求没有被自动重发。", 502, "stream_interrupted")); } catch {}
        finish();
      }
    },
    async cancel() {
      successful = false;
      controller.abort();
      try { await reader.cancel(); } finally { finish(); }
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" } });
}
