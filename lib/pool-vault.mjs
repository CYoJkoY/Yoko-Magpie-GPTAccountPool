import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { optionalFile, readLocalFile } from "./local-file.mjs";
import { validEmail } from "./import-format.mjs";
import { credentialNames, normalizeCredentials } from "./account-credentials.mjs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_RECORDS = 1000;
export const poolDir = () => resolve(process.env.MAGPIE_GPTFREE_HOME || join(homedir(), ".magpie-gptfree"));
const registry = "manager.enc.json";
const keyName = "manager.key";

const maxVaultBytes = 8 * 1024 * 1024;

async function decode(root, source, keyFile) {
  const blob = JSON.parse(source);
  if (blob?.version !== 1) throw new Error("不支持的数据格式");
  const key = await readLocalFile(join(root, keyFile), 32);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
  const rows = JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]).toString());
  if (!Array.isArray(rows) || rows.length > MAX_RECORDS || rows.some(row => typeof row?.email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(row.email))) {
    throw new Error("无效账号库");
  }
  return rows;
}

export async function sourceAccounts(root) {
  const source = await optionalFile(join(root, "pool.enc.json"), 32 * 1024 * 1024);
  if (source === null) return null;
  const rows = await decode(root, source, "master.key");
  if (rows.some(row => !validEmail(row.email))) throw new Error("来源邮箱格式无效");
  return rows.map(row => {
    const raw = { ...Object.fromEntries(credentialNames.filter(name => row[name] !== undefined).map(name => [name, row[name]])), ...row.credentials };
    const credentials = normalizeCredentials(raw);
    return { email: row.email.trim().toLowerCase(), group: row.group === "normal" ? "normal" : "burner",
      ...(Object.keys(credentials).length ? { credentials } : {}) };
  });
}

export async function readVault(root) {
  const source = await optionalFile(join(root, registry), maxVaultBytes);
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
  const key = await readLocalFile(keyFile, 32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()]);
  const blob = { version: 1, iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  const encoded = JSON.stringify(blob);
  if (Buffer.byteLength(encoded) > maxVaultBytes) throw new Error("管理库过大");
  const temp = join(root, `.manager-${randomBytes(12).toString("hex")}.tmp`);
  try {
    await writeFile(temp, encoded, { flag: "wx", mode: 0o600 });
    await rename(temp, join(root, registry));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function changeVault(root, revision, change, afterSave) {
  return transactVault(root, current => current.revision === revision ? change(current.rows) : null, afterSave);
}

export async function updateVault(root, change) {
  return transactVault(root, current => change(current.rows));
}

async function transactVault(root, change, afterSave) {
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
    const result = await change(current);
    if (result?.changed) {
      await save(root, current.rows);
      await afterSave?.(result);
    }
    return result;
  } finally {
    await rm(lock, { force: true });
  }
}
