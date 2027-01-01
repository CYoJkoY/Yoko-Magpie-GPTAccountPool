import { ProviderError } from "./provider-config.mjs";

const imageModels = ["gpt-image-2", "gpt-image-1.5"];
const modelNames = { "gpt-image-2": "GPT Image 2", "gpt-image-1.5": "GPT Image 1.5" };
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const invalid = message => new ProviderError(message, 400, "invalid_image_request");

export function imageCatalog(models, items, baseURL) {
  const routes = new Map();
  const supportsImages = item => !Array.isArray(item.supported_tools) || item.supported_tools.some(tool =>
    tool === "image_generation" || tool?.type === "image_generation");
  const candidates = items.filter(item => Object.hasOwn(models, item.slug) && /^gpt-5(?:\.|-|$)/.test(item.slug) &&
    !item.slug.includes("codex") && supportsImages(item));
  const selected = candidates.find(item => item.slug === "gpt-5.4-mini") || candidates[0];
  if (!selected) return routes;
  for (const id of imageModels) {
    models[id] ??= { id, name: `${modelNames[id]}（Codex 绘图适配）`,
      api: { id, url: baseURL, npm: "@ai-sdk/openai" }, provider: { npm: "@ai-sdk/openai" },
      tool_call: false, reasoning: false, temperature: false, attachment: true,
      limit: { context: models[selected.slug].limit.context, output: 0 },
      modalities: { input: ["text", "image"], output: ["image"] } };
    routes.set(id, selected.slug);
  }
  return routes;
}

async function imageForm(request, bytes) {
  let form;
  try { form = await new Request(request.url, { method: "POST", headers: { "Content-Type": request.headers.get("content-type") }, body: bytes }).formData(); }
  catch { throw invalid("图片编辑表单无效。"); }
  const value = Object.create(null);
  value.image = [];
  for (const [key, entry] of form) {
    if (["image", "image[]"].includes(key)) {
      if (typeof entry === "string" || !imageTypes.has(entry.type) || !entry.size) throw invalid("参考图必须是 PNG、JPEG 或 WebP 文件。");
      value.image.push(`data:${entry.type};base64,${Buffer.from(await entry.arrayBuffer()).toString("base64")}`);
    } else {
      if (typeof entry !== "string" || Object.hasOwn(value, key)) throw invalid("图片编辑表单包含不支持或重复的字段。");
      value[key] = ["n", "output_compression"].includes(key) ? Number(entry) : entry;
    }
  }
  return value;
}

function imageTool(value, editing) {
  const tool = { type: "image_generation", action: editing ? "edit" : "generate", model: value.model };
  const choices = { quality: ["auto", "low", "medium", "high"], background: ["auto", "transparent", "opaque"],
    output_format: ["png", "jpeg", "webp"], moderation: ["auto", "low"], input_fidelity: ["low", "high"] };
  for (const [key, choicesForKey] of Object.entries(choices)) {
    if (value[key] === undefined) continue;
    if (!choicesForKey.includes(value[key])) throw invalid(`${key} 参数无效。`);
    tool[key] = value[key];
  }
  if (value.size !== undefined) {
    if (typeof value.size !== "string" || !/^(auto|[1-9]\d{1,3}x[1-9]\d{1,3})$/.test(value.size)) throw invalid("size 需要为 auto 或宽x高；实际尺寸限制由供应商决定。");
    tool.size = value.size;
  }
  if (value.output_compression !== undefined) {
    if (!Number.isInteger(value.output_compression) || value.output_compression < 0 || value.output_compression > 100) throw invalid("output_compression 需要为 0 到 100 的整数。");
    tool.output_compression = value.output_compression;
  }
  return tool;
}

function referenceImages(value) {
  if (value.image !== undefined && value.images !== undefined) throw invalid("请只使用 image 或 images 中的一个字段。");
  const supplied = value.image ?? value.images;
  const images = Array.isArray(supplied) ? supplied : [supplied];
  if (!images.length || images.length > 16) throw invalid("图片编辑需要 1 到 16 张参考图。");
  return images.map(image => {
    const url = typeof image === "string" ? image : image?.image_url;
    if (typeof url !== "string" || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) throw invalid("参考图需要 PNG、JPEG 或 WebP 的 base64 data URL；不会下载外部图片。");
    return { type: "input_image", image_url: url };
  });
}

export async function imageRequest(request, bytes, editing, limit, signal) {
  let value;
  if (request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    if (!editing) throw invalid("生图请求需要 JSON 正文；上传参考图请使用图片编辑接口。");
    value = await imageForm(request, bytes);
  } else {
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch { throw invalid("绘图请求需要有效的 JSON 正文。"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.model !== "string" || !value.model ||
    typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 32000) throw invalid("绘图请求需要模型名称及非空提示词（最多 32000 字符）。");
  const allowed = new Set(["model", "prompt", "n", "stream", "response_format", "size", "quality", "background", "output_format",
    "output_compression", "moderation", ...(editing ? ["image", "images", "input_fidelity"] : [])]);
  if (Object.keys(value).some(key => !allowed.has(key))) throw invalid("绘图请求包含不支持的字段；目前不支持蒙版或局部图像流。");
  if (value.n !== undefined && value.n !== 1) throw invalid("每次只生成一张图片；不会通过多次请求补齐 n。");
  if (value.stream !== undefined && value.stream !== false) throw invalid("绘图接口暂不支持图片事件流，请设置 stream=false。");
  if (value.response_format !== undefined && !["b64_json", "url"].includes(value.response_format)) throw invalid("response_format 仅支持 b64_json 或 url。");
  const content = [{ type: "input_text", text: value.prompt }, ...(editing ? referenceImages(value) : [])];
  const body = { model: value.model, input: [{ role: "user", content }], tools: [imageTool(value, editing)], tool_choice: { type: "image_generation" } };
  signal?.throwIfAborted();
  if (Buffer.byteLength(JSON.stringify(body)) > limit) throw new ProviderError("绘图请求转换后超出大小限制。", 413, "body_too_large");
  return { body, format: value.response_format || "b64_json", outputFormat: value.output_format || "png" };
}

export async function imageResponse(response, request) {
  const value = await response.json();
  const calls = Array.isArray(value.output) ? value.output.filter(item => item?.type === "image_generation_call") : [];
  if (value.status !== "completed" || !calls.length || calls.some(item => item.status !== "completed" ||
    typeof item.result !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.result))) {
    throw new ProviderError("供应商未返回完整图片；没有自动重发。请检查绘图权限、额度或内容限制。", 502, "image_generation_failed");
  }
  const data = calls.map(item => {
    const format = ["png", "jpeg", "webp"].includes(item.output_format) ? item.output_format : request.outputFormat;
    const image = request.format === "url" ? { url: `data:image/${format};base64,${item.result}` } : { b64_json: item.result };
    if (typeof item.revised_prompt === "string") image.revised_prompt = item.revised_prompt;
    return image;
  });
  return Response.json({ created: Number.isSafeInteger(value.created_at) ? value.created_at : Math.floor(Date.now() / 1000), data },
    { headers: { "Cache-Control": "no-store" } });
}
