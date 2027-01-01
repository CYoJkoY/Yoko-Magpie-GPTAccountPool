import { ProviderError, providerLimits } from "./provider-config.mjs";
import { boundedText } from "./response-protocol.mjs";

export const imageModel = "gpt-image-2";
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const invalid = message => new ProviderError(message, 400, "invalid_image_request");

export function imageModelInfo(baseURL, id = imageModel, name = "GPT Image（Codex 专用绘图）") {
  return { id, name,
    api: { id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
    provider: { npm: "@ai-sdk/openai-compatible" }, tool_call: false, reasoning: false,
    temperature: false, attachment: true,
    capabilities: { temperature: false, toolcall: false,
      input: { text: true, image: true }, output: { text: false, image: true } },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text", "image"], output: ["image"] } };
}

export function imageCatalog(models, items, baseURL) {
  models[imageModel] = imageModelInfo(baseURL);
  return new Map([[imageModel, imageModel]]);
}

function imageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

function base64Image(value) {
  if (typeof value !== "string" || !value.length || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return;
  return imageType(bytes);
}

function imageSource(value) {
  const url = typeof value === "string" ? value : value?.image_url;
  const match = typeof url === "string" && /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match || base64Image(match[2]) !== match[1]) throw invalid("参考图需要真实 PNG、JPEG 或 WebP 的 base64 data URL；不会下载外部图片。");
  return { image_url: url };
}

async function imageForm(request, bytes, signal) {
  let form;
  try { form = await new Request(request.url, { method: "POST", headers: { "Content-Type": request.headers.get("content-type") }, body: bytes }).formData(); }
  catch { throw invalid("图片编辑表单无效。"); }
  signal?.throwIfAborted();
  const value = Object.create(null);
  for (const [key, entry] of form) {
    const field = key.endsWith("[]") ? key.slice(0, -2) : key;
    if (["image", "images", "mask", "markup"].includes(field)) {
      let source = entry;
      if (typeof entry !== "string") {
        if (!imageTypes.has(entry.type) || !entry.size) throw invalid("参考图必须是 PNG、JPEG 或 WebP 文件。");
        source = `data:${entry.type};base64,${Buffer.from(await entry.arrayBuffer()).toString("base64")}`;
        signal?.throwIfAborted();
      }
      if (["image", "images"].includes(field)) {
        (value[field] ??= []).push(source);
      } else {
        if (Object.hasOwn(value, field)) throw invalid("图片编辑表单包含重复的蒙版或标注图。");
        value[field] = source;
      }
    } else {
      if (typeof entry !== "string" || Object.hasOwn(value, key)) throw invalid("图片编辑表单包含不支持或重复的字段。");
      if (["n", "output_compression"].includes(key)) value[key] = entry.trim() ? Number(entry) : null;
      else if (key === "stream" && ["true", "false"].includes(entry)) value[key] = entry === "true";
      else value[key] = entry;
    }
  }
  return value;
}

function imageOptions(value) {
  const options = {};
  const choices = { quality: ["auto", "low", "medium", "high"], background: ["auto", "transparent", "opaque"],
    output_format: ["png", "jpeg", "webp"], moderation: ["auto", "low"], input_fidelity: ["low", "high"] };
  for (const [key, choicesForKey] of Object.entries(choices)) {
    if (value[key] === undefined) continue;
    if (!choicesForKey.includes(value[key])) throw invalid(`${key} 参数无效。`);
    options[key] = value[key];
  }
  if (value.size !== undefined) {
    if (typeof value.size !== "string" || !/^(auto|[1-9]\d{1,3}x[1-9]\d{1,3})$/.test(value.size)) throw invalid("size 需要为 auto 或宽x高；实际尺寸限制由供应商决定。");
    options.size = value.size;
  }
  if (value.output_compression !== undefined) {
    if (!Number.isInteger(value.output_compression) || value.output_compression < 0 || value.output_compression > 100) throw invalid("output_compression 需要为 0 到 100 的整数。");
    options.output_compression = value.output_compression;
  }
  return options;
}

function referenceImages(value) {
  if (value.image !== undefined && value.images !== undefined) throw invalid("请只使用 image 或 images 中的一个字段。");
  const supplied = value.image ?? value.images;
  const images = Array.isArray(supplied) ? supplied : [supplied];
  if (!images.length || images.length > 16) throw invalid("图片编辑需要 1 到 16 张参考图。");
  return images.map(imageSource);
}

export async function imageRequest(request, bytes, editing, limit, signal) {
  signal?.throwIfAborted();
  if (bytes.byteLength > limit) throw new ProviderError("绘图请求超出大小限制。", 413, "body_too_large");
  let value;
  if (request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    if (!editing) throw invalid("生图请求需要 JSON 正文；上传参考图请使用图片编辑接口。");
    value = await imageForm(request, bytes, signal);
  } else {
    try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); }
    catch { throw invalid("绘图请求需要有效的 JSON 正文。"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.model !== "string" || !value.model ||
    !value.model.trim() || typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 32000) throw invalid("绘图请求需要模型名称及非空提示词（最多 32000 字符）。");
  const allowed = new Set(["model", "prompt", "n", "stream", "response_format", "size", "quality", "background", "output_format",
    "output_compression", "moderation", ...(editing ? ["image", "images", "mask", "markup", "input_fidelity"] : [])]);
  if (Object.keys(value).some(key => !allowed.has(key))) throw invalid("绘图请求包含不支持的字段。");
  if (value.n !== undefined && value.n !== 1) throw invalid("每次只生成一张图片；不会通过多次请求补齐 n。");
  if (value.stream !== undefined && value.stream !== false) throw invalid("绘图接口暂不支持图片事件流，请设置 stream=false。");
  if (value.response_format !== undefined && !["b64_json", "url"].includes(value.response_format)) throw invalid("response_format 仅支持 b64_json 或 url。");
  const body = { model: value.model, prompt: value.prompt, n: 1, ...imageOptions(value) };
  if (editing) {
    body.images = referenceImages(value);
    if (value.mask !== undefined && value.markup !== undefined) throw invalid("图片编辑只能提供 mask 或 markup 中的一种。");
    for (const field of ["mask", "markup"]) {
      if (value[field] !== undefined) body[field] = imageSource(value[field]);
    }
  }
  signal?.throwIfAborted();
  if (Buffer.byteLength(JSON.stringify(body)) > limit) throw new ProviderError("绘图请求转换后超出大小限制。", 413, "body_too_large");
  return { body, format: value.response_format || "b64_json", outputFormat: value.output_format || "png" };
}

export async function imageResponse(response, request, signal) {
  signal?.throwIfAborted();
  const text = await boundedText(response.body, providerLimits.responseBytes, signal);
  const failure = () => new ProviderError("供应商未返回完整图片；没有自动重发。请检查绘图权限、额度或内容限制。",
    response.ok ? 502 : response.status, "image_generation_failed");
  if (!response.ok) throw failure();
  let value;
  try { value = JSON.parse(text); } catch { throw failure(); }
  if (!value || value.error || !Array.isArray(value.data) || !value.data.length) throw failure();
  const data = value.data.map(item => {
    const mediaType = base64Image(item?.b64_json);
    if (!mediaType) throw failure();
    const image = request.format === "url" ? { url: `data:${mediaType};base64,${item.b64_json}` } : { b64_json: item.b64_json };
    if (typeof item.revised_prompt === "string") image.revised_prompt = item.revised_prompt;
    return image;
  });
  signal?.throwIfAborted();
  return Response.json({ created: Number.isSafeInteger(value.created) && value.created >= 0 ? value.created : Math.floor(Date.now() / 1000), data },
    { headers: { "Cache-Control": "no-store" } });
}
