import { createHash, randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { optionalFile } from "./local-file.mjs";
import { changeWithRetry } from "./account-lease.mjs";

export const providerSlot = email => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const pending = new Map();

export async function readProviderStats(root) {
  const source = await optionalFile(join(root, "provider-stats.json"), 1024 * 1024);
  if (source === null) return { accounts: {} };
  const data = JSON.parse(source);
  if (data.version !== 1 || !data.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts) ||
    Object.keys(data.accounts).length > 1000) throw new Error("Invalid provider statistics");
  return data;
}

async function writeUsage(root, email, success, now) {
  return changeWithRetry(root, async rows => {
    if (!rows.some(row => row.email === email)) return { changed: 0 };
    const data = await readProviderStats(root);
    const retained = new Set(rows.map(row => providerSlot(row.email)));
    for (const key of Object.keys(data.accounts)) if (!retained.has(key)) delete data.accounts[key];
    const key = providerSlot(email);
    const previous = data.accounts[key];
    data.accounts[key] = { successCalls: Math.min(Number.MAX_SAFE_INTEGER, count(previous?.successCalls) + (success ? 1 : 0)),
      failCalls: Math.min(Number.MAX_SAFE_INTEGER, count(previous?.failCalls) + (success ? 0 : 1)), lastUsedAt: new Date(now).toISOString() };
    const path = join(root, "provider-stats.json");
    const temp = join(root, `.provider-stats-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify({ version: 1, accounts: data.accounts }), { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
    return { changed: 0 };
  });
}

export function recordProviderUsage(root, email, success, now) {
  const previous = pending.get(root) || Promise.resolve();
  const operation = previous.catch(() => {}).then(() => writeUsage(root, email, success, now));
  pending.set(root, operation);
  void operation.finally(() => { if (pending.get(root) === operation) pending.delete(root); }).catch(() => {});
  return operation;
}

export async function flushProviderStats(root) {
  await pending.get(root)?.catch(() => {});
}
