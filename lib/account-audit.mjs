import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { optionalFile } from "./local-file.mjs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { poolDir } from "./pool-vault.mjs";

const AUDIT_FILE = "account-audit.jsonl";
const MAX_LIMIT = 200;
const ALLOWED_ACTIONS = new Set([
  "import", "remove", "group", "meta", "tags", "pause", "resume", "sync", "oauth", "web-login", "maintenance", "maintenance-settings",
]);
let pending = Promise.resolve();
const memoryEntries = [];

function auditFile(root = poolDir()) {
  return root ? join(root, AUDIT_FILE) : null;
}

function cleanDetails(details) {
  const source = details && typeof details === "object" ? details : {};
  const result = {};
  for (const key of ["count", "updated", "removed", "skipped"]) {
    const value = source[key];
    if (Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  return result;
}

export function sanitizeAuditEntry(entry) {
  const action = entry?.action;
  if (!ALLOWED_ACTIONS.has(action)) throw new Error("未知审计操作");
  return {
    at: new Date(entry.at ?? Date.now()).toISOString(),
    action,
    actor: entry?.actor === "system" ? "system" : "user",
    details: cleanDetails(entry?.details),
  };
}

export function appendAccountAudit(entry, { root = poolDir() } = {}) {
  const row = sanitizeAuditEntry(entry);
  const file = auditFile(root);
  if (!file) {
    memoryEntries.push(row);
    if (memoryEntries.length > MAX_LIMIT) memoryEntries.shift();
    return Promise.resolve(row);
  }
  const run = pending.then(async () => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const rows = await readAccountAudit({ root, limit: MAX_LIMIT - 1 });
    rows.reverse().push(row);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, rows.map((item) => JSON.stringify(item)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    return row;
  });
  pending = run.catch(() => {});
  return run;
}

export async function readAccountAudit({ root = poolDir(), limit = 50 } = {}) {
  const size = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || 50));
  if (!root) return memoryEntries.slice(-size).reverse();
  const raw = await optionalFile(auditFile(root), 256 * 1024);
  if (!raw) return [];
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(sanitizeAuditEntry(JSON.parse(line)));
    } catch {
    }
  }
  return rows.slice(-size).reverse();
}

export const ACCOUNT_AUDIT_FILE = AUDIT_FILE;
