import { ProviderError } from "./provider-config.mjs";

const invalid = () => new ProviderError("参考图尺寸无效或超出限制，请使用完整的 PNG、JPEG 或 WebP 图片。", 400, "invalid_web_reference");

export function webImageReference(source, index) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(source?.image_url || "");
  if (!match) throw invalid();
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.toString("base64") !== match[2] || bytes.length > 10 * 1024 * 1024) throw invalid();
  const type = match[1];
  let width, height;
  if (type === "image/png" && bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString("ascii", 12, 16) === "IHDR") {
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (type === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216) {
    let position = 2;
    while (position + 4 < bytes.length) {
      if (bytes[position] !== 255) throw invalid();
      const marker = bytes[position + 1];
      if (marker === 255) { position++; continue; }
      const length = bytes.readUInt16BE(position + 2);
      if (length < 2 || position + 2 + length > bytes.length) throw invalid();
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
        if (length < 8) throw invalid();
        height = bytes.readUInt16BE(position + 5);
        width = bytes.readUInt16BE(position + 7);
        break;
      }
      position += 2 + length;
    }
  } else if (type === "image/webp" && bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    const format = bytes.toString("ascii", 12, 16);
    if (format === "VP8X") {
      width = bytes.readUIntLE(24, 3) + 1;
      height = bytes.readUIntLE(27, 3) + 1;
    } else if (format === "VP8 " && bytes.toString("hex", 23, 26) === "9d012a") {
      width = bytes.readUInt16LE(26) & 16383;
      height = bytes.readUInt16LE(28) & 16383;
    } else if (format === "VP8L" && bytes[20] === 47) {
      width = 1 + (bytes.readUInt32LE(21) & 16383);
      height = 1 + ((bytes.readUInt32LE(21) >>> 14) & 16383);
    }
  }
  if (!width || !height || width > 32768 || height > 32768 || width * height > 100000000) throw invalid();
  return { bytes, mimeType: type, width, height, name: `reference-${index + 1}.${type.split("/")[1]}` };
}
