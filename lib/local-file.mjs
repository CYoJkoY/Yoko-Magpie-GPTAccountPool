import { open } from "node:fs/promises";

export async function readLocalFile(path, maxBytes) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("本地文件类型或大小不符合要求");
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("读取时文件大小发生变化");
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function optionalFile(path, maxBytes) {
  try {
    return (await readLocalFile(path, maxBytes)).toString("utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
