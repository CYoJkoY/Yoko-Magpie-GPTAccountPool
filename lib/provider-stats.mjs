import { createHash, randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { optionalFile } from "./local-file.mjs";
import { changeWithRetry } from "./account-lease.mjs";
import { MAX_RECORDS } from "./pool-vault.mjs";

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

async function writeUsage(root, records) {
  return changeWithRetry(root, async rows => {
    if (!rows.some(row => records.has(row.email))) return { changed: 0 };
    const data = await readProviderStats(root);
    const retained = new Set();
    for (const row of rows) {
      const key = providerSlot(row.email);
      retained.add(key);
      const update = records.get(row.email);
      if (!update) continue;
      const previous = data.accounts[key];
      data.accounts[key] = { successCalls: Math.min(Number.MAX_SAFE_INTEGER, count(previous?.successCalls) + update.successCalls),
        failCalls: Math.min(Number.MAX_SAFE_INTEGER, count(previous?.failCalls) + update.failCalls), lastUsedAt: update.lastUsedAt };
    }
    for (const key of Object.keys(data.accounts)) if (!retained.has(key)) delete data.accounts[key];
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
  let lastUsedAt;
  try { lastUsedAt = new Date(now).toISOString(); }
  catch (error) { return Promise.reject(error); }
  const previous = pending.get(root);
  let batch = previous;
  if (!batch || batch.started || (!batch.records.has(email) && batch.records.size >= MAX_RECORDS)) {
    batch = { records: new Map(), started: false };
    batch.promise = (previous?.promise || Promise.resolve()).catch(() => {}).then(() => {
      batch.started = true;
      return writeUsage(root, batch.records);
    });
    pending.set(root, batch);
    void batch.promise.finally(() => { if (pending.get(root) === batch) pending.delete(root); }).catch(() => {});
  }
  const update = batch.records.get(email) || { successCalls: 0, failCalls: 0 };
  const field = success ? "successCalls" : "failCalls";
  update[field] = Math.min(Number.MAX_SAFE_INTEGER, update[field] + 1);
  update.lastUsedAt = lastUsedAt;
  batch.records.set(email, update);
  return batch.promise;
}

export async function flushProviderStats(root) {
  while (pending.has(root)) {
    const batch = pending.get(root);
    await batch.promise.catch(() => {});
    if (pending.get(root) === batch) pending.delete(root);
  }
}
