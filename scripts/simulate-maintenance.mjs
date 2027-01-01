import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAccountMaintenance } from "../lib/account-maintenance.mjs";
import { createMaintenanceClient } from "../lib/maintenance-client.mjs";
import { createManager } from "../lib/manager.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";

export async function simulateMaintenance(count = 90) {
  if (!Number.isSafeInteger(count) || count < 9 || count > 1000) throw new Error("Account count must be an integer from 9 to 1000.");
  const root = await mkdtemp(join(tmpdir(), "gptfree-offline-simulation-"));
  const instant = Date.parse("2027-01-01T12:00:00Z");
  const now = () => instant;
  const kinds = ["verified", "refresh", "limited", "unknown", "transient", "invalid", "pending", "mismatch", "paused"];
  const scenarios = new Map();
  const access = new Map();
  const renewals = new Map();
  const counts = Object.fromEntries(kinds.map(kind => [kind, 0]));
  const requests = { refresh: 0, identity: 0, quota: 0, unexpected: 0, paused: 0 };
  const jwt = email => `synthetic.${Buffer.from(JSON.stringify({ email, exp: instant / 1000 + 3600 })).toString("base64url")}.synthetic`;
  let worker;
  try {
    const rows = Array.from({ length: count }, (entry, index) => {
      const kind = kinds[index % kinds.length];
      const email = `synthetic-${index}@example.invalid`;
      const token = jwt(email);
      const refreshToken = `synthetic-refresh-${index}`;
      scenarios.set(email, kind);
      access.set(token, email);
      renewals.set(refreshToken, email);
      counts[kind]++;
      return { email, group: "normal", addedAt: new Date(instant).toISOString(),
        ...(kind === "pending" ? {} : { credentials: ["refresh", "invalid"].includes(kind) ? { refreshToken } : { accessToken: token } }),
        ...(kind === "paused" ? { meta: { disabled: true, disabledAt: new Date(instant - 10000).toISOString() } } : {}),
        ...(kind === "invalid" ? { maintenance: { status: "invalid", invalidCount: 1, firstInvalidAt: new Date(instant - 7200000).toISOString(), checkedAt: new Date(instant - 3600000).toISOString() } } : {}) };
    });
    await changeVault(root, (await readVault(root)).revision, saved => { saved.push(...rows); return { changed: count }; });
    const client = createMaintenanceClient({ now, fetcher: async (url, input) => {
      input.signal.throwIfAborted();
      if (url === "https://auth.openai.com/oauth/token") {
        requests.refresh++;
        const email = renewals.get(JSON.parse(input.body).refresh_token);
        assert.ok(email, "Unknown synthetic refresh token");
        if (scenarios.get(email) === "invalid") return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: jwt(email), refresh_token: `synthetic-rotated-${email.split("@")[0]}`, expires_in: 3600 });
      }
      const email = access.get(input.headers.Authorization?.replace(/^Bearer /, ""));
      assert.ok(email, "Unknown synthetic access token");
      const kind = scenarios.get(email);
      if (kind === "paused") requests.paused++;
      if (url === "https://chatgpt.com/backend-api/me") {
        requests.identity++;
        if (kind === "transient") return Response.json({}, { status: 503 });
        return Response.json({ email: kind === "mismatch" ? "different@example.invalid" : email });
      }
      if (url === "https://chatgpt.com/backend-api/conversation/init") {
        requests.quota++;
        return Response.json(kind === "unknown" ? {} : { limits_progress: [{ feature_name: "image_gen", remaining: kind === "limited" ? 0 : 5 }] });
      }
      requests.unexpected++;
      throw new Error("Unexpected simulated endpoint");
    } });
    worker = createAccountMaintenance(root, { now, client });
    await worker.saveSettings({ revision: (await worker.status()).revision, settings: { enabled: true, refreshTokens: true, invalidPolicy: "quarantine", invalidThreshold: 2, invalidGraceHours: 1 } });
    const started = performance.now();
    await worker.run();
    const durationMs = Number((performance.now() - started).toFixed(2));
    const { summary, error } = await worker.status();
    assert.equal(error, null);
    assert.equal(summary.processed, count);
    assert.equal(summary.healthy, counts.verified + counts.refresh + counts.limited + counts.unknown);
    assert.equal(summary.failed, counts.transient + counts.mismatch);
    assert.equal(summary.invalid, counts.invalid);
    assert.equal(summary.quarantined, counts.invalid);
    assert.equal(summary.refreshed, counts.refresh);
    assert.equal(summary.awaitingAuthorization, counts.pending);
    assert.equal(summary.skipped, counts.pending + counts.paused);
    assert.equal(summary.removed, 0);
    assert.equal(requests.unexpected, 0);
    assert.equal(requests.paused, 0);
    for (const row of (await readVault(root)).rows) {
      const kind = scenarios.get(row.email);
      if (kind === "paused") assert.equal(row.meta.disabled, true);
      else if (kind === "invalid") {
        assert.equal(row.meta.disabled, true);
        assert.equal(row.meta.disabledAt, row.maintenance.quarantinedAt);
      } else assert.equal(Boolean(row.meta?.disabled), false);
      if (kind === "refresh") assert.ok(row.credentials.refreshToken.includes("-rotated-"));
    }
    const snapshot = await createManager(root, { now }).snapshot();
    assert.equal(snapshot.accounts.length, count);
    const authorization = {};
    for (const account of snapshot.accounts) authorization[account.auth.status] = (authorization[account.auth.status] || 0) + 1;
    const encrypted = await readFile(join(root, "manager.enc.json"), "utf8");
    assert.ok(!encrypted.includes("@example.invalid") && !encrypted.includes("synthetic-refresh-"));
    return { offline: true, accounts: count, durationMs, scenarios: counts, summary, authorization, requests };
  } finally {
    await worker?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  globalThis.fetch = async () => { throw new Error("Real networking is disabled in this simulation."); };
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !/^--accounts=\d+$/.test(args[0]))) throw new Error("Usage: node scripts/simulate-maintenance.mjs --accounts=90");
  console.log(JSON.stringify(await simulateMaintenance(args.length ? Number(args[0].split("=")[1]) : 90), null, 2));
}
