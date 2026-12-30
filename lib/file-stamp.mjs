import { statSync } from "node:fs";

export function fileStamp(path, tolerateErrors = false) {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    if (tolerateErrors) return `error:${error.code}`;
    throw error;
  }
}
