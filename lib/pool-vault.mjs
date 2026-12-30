import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_RECORDS = 1000;
export const poolDir = () => resolve(process.env.MAGPIE_GPTFREE_HOME || join(homedir(), ".magpie-gptfree"));
const registry = "manager.enc.json";
const keyName = "manager.key";

export async function optionalFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function decode(root, source, keyFile) {
  const blob = JSON.parse(source);
  if (blob?.version !== 1) throw new Error("不支持的数据格式");
  const key = await readFile(join(root, keyFile));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
  const rows = JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]).toString());
  if (!Array.isArray(rows) || rows.length > MAX_RECORDS || rows.some(row => typeof row?.email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(row.email))) {
    throw new Error("无效账号库");
  }
  return rows;
}

export async function sourceAccounts(root) {
  const source = await optionalFile(join(root, "pool.enc.json"));
  if (source === null) return null;
  const rows = await decode(root, source, "master.key");
  return rows.map(({ email, group }) => ({ email: email.trim().toLowerCase(), group: group === "normal" ? "normal" : "burner" }));
}

export async function readVault(root) {
  const source = await optionalFile(join(root, registry));
  if (source === null) return { rows: [], revision: "" };
  const rows = await decode(root, source, keyName);
  return { rows, revision: createHash("sha256").update(source).digest("hex") };
}

async function save(root, rows) {
  const keyFile = join(root, keyName);
  try {
    await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const key = await readFile(keyFile);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()]);
  const blob = { version: 1, iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  const temp = join(root, `.manager-${randomBytes(12).toString("hex")}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(blob), { flag: "wx", mode: 0o600 });
    await rename(temp, join(root, registry));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function changeVault(root, revision, change) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = join(root, ".manager.lock");
  try {
    await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  try {
    const current = await readVault(root);
    if (current.revision !== revision) return null;
    const result = await change(current.rows);
    if (result.changed) await save(root, current.rows);
    return result;
  } finally {
    await rm(lock, { force: true });
  }
}
