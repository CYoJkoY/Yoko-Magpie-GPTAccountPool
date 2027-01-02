import { imageModelInfo } from "./image-protocol.mjs";
import { ProviderError } from "./provider-config.mjs";

export const webImageModel = "gpt-image-web";
export const webImageModels = Object.freeze([webImageModel, "web-gpt-image-2", "web-gpt-image-2.6",
  "web-gpt-image-2.6-flare", "web-gpt-image-2.6-sunburst"]);
export const isWebImageModel = id => webImageModels.includes(id);

export function webImageCatalog(baseURL) {
  return Object.fromEntries(webImageModels.map(id => [id, imageModelInfo(baseURL, id,
    id === webImageModel ? "ChatGPT 网页绘图" : `${id.slice(4)}（网页绘图配置）`)]));
}

export function webImagePrompt(body) {
  if (body.mask || body.markup || body.input_fidelity || body.output_compression !== undefined ||
    body.moderation && body.moderation !== "auto") {
    throw new ProviderError("网页绘图不支持蒙版、输入保真度、编码压缩或自定义审核设置。", 400, "unsupported_web_image_option");
  }
  const hints = [];
  if (body.size && body.size !== "auto") hints.push(`输出图片尺寸为 ${body.size}。`);
  if (body.quality && body.quality !== "auto") hints.push(`输出图片质量为 ${body.quality}。`);
  if (body.output_format) hints.push(`输出图片格式为 ${body.output_format}。`);
  if (body.background && body.background !== "auto") hints.push(`背景要求为 ${body.background}。`);
  return hints.length ? `${body.prompt}\n\n${hints.join("\n")}` : body.prompt;
}
