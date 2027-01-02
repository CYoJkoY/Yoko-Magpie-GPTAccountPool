import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAccountMaintenance, maintenanceDefaults } from "../lib/account-maintenance.mjs";
import { createMaintenanceClient } from "../lib/maintenance-client.mjs";
import { normalizeWebSession } from "../lib/web-session.mjs";
import { createManager } from "../lib/manager.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { startGuiServer } from "../lib/gui-service.mjs";

test("browser-only quota checks restore the same web cookies and never use Codex or persist temporary tokens", async () => {
  const credentials = { webSession: normalizeWebSession({ userAgent: "Test browser/1.0", cookies: [
    { name: "__Secure-next-auth.session-token", value: "browser-session", domain: ".chatgpt.com", path: "/", expires: -1, secure: true },
  ] }) };
  const calls = [];
  const client = createMaintenanceClient({ fetcher: async (url, options) => {
    calls.push(url);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("User-Agent"), "Test browser/1.0");
    assert.match(headers.get("Cookie"), /session-token=browser-session/);
    if (url === "https://chatgpt.com/api/auth/session") {
      assert.equal(headers.has("Authorization"), false);
      return Response.json({ user: { email: "browser@example.org" }, accessToken: "temporary-web-token" });
    }
    assert.equal(url, "https://chatgpt.com/backend-api/conversation/init");
    assert.equal(headers.get("Authorization"), "Bearer temporary-web-token");
    return Response.json({ limits_progress: [{ feature_name: "image_gen", remaining: 4 }] });
  } });
  const result = await client.maintain({ email: "browser@example.org", credentials }, { quotaOnly: true });
  assert.equal(result.status, "healthy");
  assert.equal(result.imageQuota, 4);
  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(credentials), ["webSession"]);
  assert.equal(result.credentialSource, "web");
});

test("Codex maintenance never inherits a co-imported browser session", async () => {
  const webSession = normalizeWebSession({ userAgent: "Browser/1.0", cookies: [
    { name: "__Secure-next-auth.session-token", value: "browser-session", domain: "chatgpt.com", path: "/", expires: -1 },
  ] });
  const client = createMaintenanceClient({ fetcher: async (url, options) => {
    const headers = new Headers(options.headers);
    assert.equal(headers.get("Cookie"), null);
    assert.equal(headers.get("User-Agent"), null);
    assert.equal(headers.get("Authorization"), "Bearer codex-token");
    return Response.json(url.endsWith("/me") ? { email: "browser@example.org" } :
      { limits_progress: [{ feature_name: "image_gen", remaining: 4 }] });
  } });
  const result = await client.maintain({ email: "browser@example.org", credentials: { accessToken: "codex-token", webSession } }, {});
  assert.equal(result.status, "healthy");
  assert.equal(result.credentialSource, undefined);
});

const initialTime = Date.parse("2026-12-01T12:00:00Z");
const email = "synthetic@example.org";
const token = "synthetic-access";
const refreshToken = "rt_synthetic-only";
const response = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });
const account = credentials => ({ email, credentials: credentials || { accessToken: token } });
const options = extra => ({ refreshTokens: true, clientId: maintenanceDefaults.clientId, onRefresh: async () => {}, ...extra });

async function fixture(context, settings = {}) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-maintenance-"));
  const workers = [];
  context.after(async () => { await Promise.all(workers.map(worker => worker.close())); await rm(root, { recursive: true, force: true }); });
  let time = initialTime;
  let outcome = { status: "healthy", imageQuota: 4 };
  let calls = 0;
  const manager = createManager(root, { now: () => time });
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal",
    emails: JSON.stringify([{ email, credentials: { accessToken: token, refreshToken } }]) });
  function worker(extra = {}) {
    const client = extra.client || { maintain: async () => { calls++; return { ...outcome }; } };
    const value = createAccountMaintenance(root, { now: () => time, client, quotaClient: client, ...extra });
    workers.push(value);
    return value;
  }
  const maintenance = worker();
  async function save(value, target = maintenance) {
    const previous = await target.status();
    return target.saveSettings({ revision: previous.revision, settings: { ...previous.settings, ...value } });
  }
  await save({ enabled: true, intervalMinutes: 5, invalidThreshold: 2, invalidGraceHours: 1, removeAfterDays: 1, ...settings });
  return { root, maintenance, manager, save, worker, advance(ms) { time += ms; }, outcome(value) { outcome = value; }, calls: () => calls,
    row: async () => (await readVault(root)).rows[0] };
}

test("normal OAuth refresh saves rotated credentials before any identity or quota request", async () => {
  const requests = [];
  let persisted;
  const client = createMaintenanceClient({ now: () => initialTime, fetcher: async (url, input) => {
    requests.push({ url, input });
    assert.equal(input.redirect, "error");
    assert.equal(input.credentials, "omit");
    if (url.endsWith("/oauth/token")) {
      assert.deepEqual(JSON.parse(input.body), { grant_type: "refresh_token", client_id: maintenanceDefaults.clientId, refresh_token: refreshToken });
      return response({ access_token: "synthetic-new-access", refresh_token: "rt_rotated", expires_in: 3600 });
    }
    assert.equal(persisted.refreshToken, "rt_rotated");
    assert.equal(input.headers.Authorization, "Bearer synthetic-new-access");
    if (url.endsWith("/me")) return response({ email });
    return response({ limits_progress: [{ feature_name: "image_gen", remaining: 3, reset_after: "2026-12-02T12:00:00Z" }] });
  } });
  const result = await client.maintain(account({ refreshToken, expiresAt: "2026-11-30T00:00:00Z" }), options({ onRefresh: async value => { persisted = value; } }));
  assert.equal(result.status, "healthy");
  assert.equal(result.imageQuota, 3);
  assert.equal(result.refreshed, true);
  assert.equal(persisted.expiresAt, "2026-12-01T13:00:00.000Z");
  assert.equal(requests.length, 3);
  assert.deepEqual(new Set(requests.map(item => new URL(item.url).hostname)), new Set(["auth.openai.com", "chatgpt.com"]));
});

test("maintenance renews at the earliest expiry hint even when the declared expiry is later", async () => {
  const hinted = `synthetic.${Buffer.from(JSON.stringify({ exp: initialTime / 1000 + 60 })).toString("base64url")}.synthetic`;
  let renewed = false;
  let persisted = false;
  const client = createMaintenanceClient({ now: () => initialTime, fetcher: async (url, input) => {
    if (url.endsWith("/oauth/token")) {
      renewed = true;
      return response({ access_token: "synthetic-renewed-access", refresh_token: "rt_synthetic-rotation", expires_in: 3600 });
    }
    assert.equal(renewed, true);
    assert.equal(persisted, true);
    assert.equal(input.headers.Authorization, "Bearer synthetic-renewed-access");
    return response(url.endsWith("/me") ? { email } : {});
  } });
  const outcome = await client.maintain(account({ accessToken: hinted, refreshToken, expiresAt: new Date(initialTime + 7200000).toISOString() }), options({ onRefresh: async () => { persisted = true; } }));
  assert.equal(outcome.status, "quota-unknown");
  assert.equal(outcome.refreshed, true);
});

test("successful maintenance schedules before expiry with a retry floor and never overrides failure backoff", async context => {
  for (const [offset, status, refreshTokens, expected] of [
    [600000, "healthy", true, 300000],
    [120000, "quota-unknown", true, 60000],
    [600000, "healthy", false, 1800000],
    [120000, "transient-error", true, 3600000],
    [120000, "rate-limited", true, 7200000],
  ]) {
    const item = await fixture(context, { intervalMinutes: 30, refreshTokens });
    const vault = await readVault(item.root);
    await changeVault(item.root, vault.revision, rows => {
      rows[0].credentials.expiresAt = new Date(initialTime + offset).toISOString();
      return { changed: 1 };
    });
    item.outcome({ status, retryAt: new Date(initialTime + 7200000).toISOString() });
    await item.maintenance.run();
    assert.equal(Date.parse((await item.row()).maintenance.nextCheckAt), initialTime + expected);
    const snapshot = await item.maintenance.status();
    assert.equal(snapshot.summary.healthy, ["healthy", "quota-unknown"].includes(status) ? 1 : 0);
  }
});

test("maintenance progress is published while running and status callers cannot modify live counters", async context => {
  const item = await fixture(context);
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const worker = item.worker({ client: { async maintain() { enter(); await held; return { status: "quota-unknown" }; } } });
  const pending = worker.run();
  await entered;
  try {
    const active = await worker.status();
    assert.equal(active.running, true);
    assert.equal(active.lastFinishedAt, null);
    assert.equal(active.summary.total, 1);
    assert.equal(active.summary.processed, 0);
    active.summary.processed = 999;
    assert.equal((await worker.status()).summary.processed, 0);
  } finally { release(); await pending; }
  const finished = await worker.status();
  assert.equal(finished.running, false);
  assert.equal(finished.lastFinishedAt, new Date(initialTime).toISOString());
  assert.equal(finished.summary.processed, 1);
  assert.equal(finished.summary.healthy, 1);
  await item.save({ enabled: false });
  item.advance(60000);
  await worker.run();
  assert.equal((await worker.status()).lastFinishedAt, finished.lastFinishedAt);
  assert.equal((await worker.status()).lastRunAt, finished.lastRunAt);
});

test("401 renews once; failed quota checks retain a rotated refresh token; persistence failures stop the sequence", async () => {
  let calls = 0;
  let saved;
  const client = createMaintenanceClient({ fetcher: async url => {
    calls++;
    if (url.endsWith("/oauth/token")) return response({ access_token: "new-access", refresh_token: "rt_new" });
    if (calls === 1) return response({ error: "unauthorized" }, 401);
    if (url.endsWith("/me")) return response({ email });
    throw new Error("synthetic network failure");
  } });
  const value = await client.maintain(account({ accessToken: token, refreshToken }), options({ onRefresh: async credentials => { saved = credentials; } }));
  assert.equal(value.status, "quota-unknown");
  assert.equal(value.quotaIssue, "transient-error");
  assert.equal(saved.refreshToken, "rt_new");
  assert.equal(value.refreshed, true);
  assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(client.maintain(account({ refreshToken }), options({ onRefresh: async () => { throw new Error("synthetic disk failure"); } })), /disk failure/);
  assert.equal(calls, 1);
  calls = 0;
  const rejected = createMaintenanceClient({ fetcher: async url => {
    calls++;
    return url.endsWith("/oauth/token") ? response({ access_token: "new" }) : response({}, 401);
  } });
  assert.equal((await rejected.maintain(account({ accessToken: token, refreshToken }), options())).status, "reauth-required");
  assert.equal(calls, 3);
});

test("manual quota queries work with maintenance disabled, coalesce requests and cap concurrency", async context => {
  const item = await fixture(context, { enabled: false, invalidPolicy: "remove" });
  const snapshot = await item.manager.snapshot();
  await item.manager.apply({ action: "import", revision: snapshot.revision, group: "normal", emails:
    JSON.stringify([1, 2, 3].map(index => ({ email: `quota${index}@example.org`, credentials: { accessToken: token } }))) });
  let active = 0, peak = 0, calls = 0;
  const client = { maintain: async (_, options) => {
    assert.equal(options.refreshTokens, false);
    calls++;
    peak = Math.max(peak, ++active);
    await delay(40);
    active--;
    return { status: "healthy", imageQuota: 3 };
  } };
  const worker = createAccountMaintenance(item.root, { now: () => initialTime, client, quotaClient: client });
  context.after(() => worker.close());
  await worker.run(true);
  assert.equal(calls, 0);
  const pending = worker.checkQuota();
  assert.equal(worker.checkQuota(), pending);
  await pending;
  const status = await worker.status();
  assert.equal(status.settings.enabled, false);
  assert.equal(status.mode, "quota");
  assert.equal(status.error, null);
  assert.equal(status.summary.quotaKnown, 4);
  assert.equal(status.summary.processed, 4);
  assert.equal(calls, 4);
  assert.equal(peak, 2);
  assert.ok((await item.manager.snapshot()).accounts.every(row => row.imageQuota === 3));
  await worker.checkQuota();
  assert.equal(calls, 4);
});

test("session-only accounts with old login-required state can query quota while remaining unauthorized for Codex", async context => {
  const item = await fixture(context, { enabled: false });
  const saved = await readVault(item.root);
  await changeVault(item.root, saved.revision, rows => {
    rows[0].credentials = { sessionToken: "test-web-session" };
    rows[0].maintenance = { status: "login-required", checkedAt: new Date(initialTime - 120000).toISOString() };
    return { changed: 1 };
  });
  const before = (await item.manager.snapshot()).accounts[0];
  assert.equal(before.auth.status, "authorization-required");
  assert.equal(before.maintenance, null);
  const requests = [];
  const client = createMaintenanceClient({ now: () => initialTime, fetcher: async url => {
    requests.push(url);
    if (url.endsWith("/api/auth/session")) return response({ accessToken: "test-web-access", user: { email } });
    assert.ok(url.endsWith("/conversation/init"));
    return response({ limits_progress: [{ feature_name: "image_gen", remaining: 7 }] });
  } });
  const worker = item.worker({ client });
  await worker.checkQuota();
  const after = (await item.manager.snapshot()).accounts[0];
  assert.equal(after.auth.status, "authorization-required");
  assert.equal(after.quotaState, "available");
  assert.equal(after.imageQuota, 7);
  assert.equal(after.maintenance.status, "healthy");
  assert.equal((await worker.status()).summary.quotaKnown, 1);
  assert.equal((await worker.status()).summary.awaitingAuthorization, 0);
  assert.equal(requests.length, 2);
  assert.deepEqual((await item.row()).credentials, { sessionToken: "test-web-session" });
});

test("importing an official web session unlocks a password-only account's quota without Codex OAuth", async context => {
  const item = await fixture(context, { enabled: false });
  const saved = await readVault(item.root);
  await changeVault(item.root, saved.revision, rows => {
    rows[0].credentials = { password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP" };
    rows[0].maintenance = { status: "login-required", checkedAt: new Date(initialTime - 120000).toISOString() };
    return { changed: 1 };
  });
  await item.manager.apply({ action: "import", revision: (await item.manager.snapshot()).revision, group: "normal", updateCredentials: true,
    emails: JSON.stringify({ user: { email }, accessToken: "synthetic-web-access", expires: "2099-01-01T00:00:00Z" }) });
  const client = createMaintenanceClient({ now: () => initialTime, fetcher: async url => {
    if (url.endsWith("/me")) return response({ email });
    assert.ok(url.endsWith("/conversation/init"));
    return response({ limits_progress: [{ feature_name: "image_gen", remaining: 7 }] });
  } });
  const worker = item.worker({ client });
  await worker.checkQuota();
  const after = (await item.manager.snapshot()).accounts[0];
  assert.equal(after.auth.status, "authorization-required");
  assert.equal(after.quotaState, "available");
  assert.equal(after.imageQuota, 7);
  assert.equal(after.maintenance.status, "healthy");
  const status = await worker.status();
  assert.equal(status.summary.quotaKnown, 1);
  assert.equal(status.summary.awaitingAuthorization, 0);
  assert.deepEqual((await item.row()).credentials, { password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP",
    webAccessToken: "synthetic-web-access", webExpiresAt: "2099-01-01T00:00:00.000Z" });
});

test("web quota maintenance preserves prior Codex authorization across consecutive checks", async context => {
  for (const previousStatus of ["healthy", "identity-mismatch"]) {
    const item = await fixture(context, { enabled: false });
    const checkedAt = new Date(initialTime - 120000).toISOString();
    await changeVault(item.root, (await readVault(item.root)).revision, rows => {
      rows[0].credentials.webAccessToken = "synthetic-web";
      rows[0].maintenance = { status: previousStatus, checkedAt };
      return { changed: 1 };
    });
    let failWeb = false;
    const client = createMaintenanceClient({ now: () => initialTime, fetcher: async url => {
      if (url.endsWith("/me")) return response({ email: failWeb ? "other@example.org" : email });
      assert.ok(url.endsWith("/conversation/init"));
      return response({ limits_progress: [{ feature_name: "image_gen", remaining: 5 }] });
    } });
    const worker = item.worker({ client });
    for (const failure of [false, true]) {
      failWeb = failure;
      await worker.checkQuota();
      const after = (await item.manager.snapshot()).accounts[0];
      assert.equal(after.maintenance.status, failure ? "identity-mismatch" : "healthy");
      assert.equal(after.auth.status, previousStatus === "healthy" ? "verified" : "identity-mismatch");
      const stored = await item.row();
      assert.equal(stored.maintenance.credentialSource, "web");
      assert.equal(stored.maintenance.authorization.status, previousStatus);
      assert.equal(stored.maintenance.authorization.checkedAt, checkedAt);
      assert.equal(stored.credentials.accessToken, token);
      assert.equal(stored.credentials.refreshToken, refreshToken);
      assert.notEqual(stored.meta?.disabled, true);
      item.advance(6 * 60000);
    }
  }
});

test("manual quota queries never remove, quarantine, resume accounts or rotate refresh tokens", async context => {
  for (const outcome of [{ status: "invalid", reason: "invalid-grant" }, { status: "healthy", imageQuota: 2 }]) {
    const item = await fixture(context, { enabled: false, invalidPolicy: "remove", invalidThreshold: 2, removeAfterDays: 1 });
    const saved = await readVault(item.root);
    const quarantinedAt = "2026-11-01T00:00:00.000Z";
    await changeVault(item.root, saved.revision, rows => {
      rows[0].maintenance = { status: "invalid", invalidCount: 3, firstInvalidAt: quarantinedAt, quarantinedAt };
      rows[0].meta = { ...rows[0].meta, disabled: true, disabledAt: quarantinedAt };
      return { changed: 1 };
    });
    const client = { maintain: async (_, options) => {
      assert.equal(options.refreshTokens, false);
      return outcome;
    } };
    const worker = createAccountMaintenance(item.root, { now: () => initialTime, client, quotaClient: client });
    context.after(() => worker.close());
    await worker.checkQuota();
    const row = await item.row();
    assert.equal(row.meta.disabled, true);
    assert.equal(row.meta.disabledAt, quarantinedAt);
    assert.equal(row.maintenance.quarantinedAt, quarantinedAt);
    if (outcome.status === "invalid") assert.equal(row.maintenance.invalidCount, 3);
    assert.equal(row.credentials.refreshToken, refreshToken);
    assert.equal((await worker.status()).summary.removed, 0);
    assert.equal((await worker.status()).summary.quarantined, 0);
  }
});

test("quota endpoint failures preserve verified identity without refreshing or invalidating the account", async () => {
  for (const [httpStatus, quotaIssue] of [[401, "access-denied"], [403, "access-denied"], [429, "rate-limited"], [503, "transient-error"], [200, "not-reported"]]) {
    const requests = [];
    const client = createMaintenanceClient({ now: () => initialTime, fetcher: async url => {
      requests.push(url);
      return url.endsWith("/me") ? response({ email }) : response({ error: "{{SECRET_n3zjssve}}" }, httpStatus, { "Retry-After": "7200" });
    } });
    const result = await client.maintain(account({ accessToken: token, refreshToken }), options({ onRefresh: async () => { assert.fail("Quota rejection must not trigger token rotation"); } }));
    assert.equal(result.status, "quota-unknown");
    assert.equal(result.quotaIssue, quotaIssue);
    assert.equal(result.imageQuota, undefined);
    assert.equal(result.refreshed, false);
    assert.equal(requests.length, 2);
    assert.ok(!JSON.stringify(result).includes("synthetic-upstream-private-body"));
    if (httpStatus === 429) assert.equal(result.retryAt, new Date(initialTime + 7200000).toISOString());
  }
  for (const [payload, quotaIssue] of [[{ limits_progress: [{ feature_name: "image_gen", remaining: -1 }] }, "unsupported-response"],
    [{ limits_progress: [] }, "not-reported"]]) {
    const client = createMaintenanceClient({ fetcher: async url => response(url.endsWith("/me") ? { email } : payload) });
    assert.equal((await client.maintain(account(), options())).quotaIssue, quotaIssue);
  }
  for (const kind of ["malformed", "network", "deactivated"]) {
    const client = createMaintenanceClient({ fetcher: async url => {
      if (url.endsWith("/me")) return response({ email });
      if (kind === "network") throw new Error("synthetic-private-network-error");
      if (kind === "malformed") return new Response("not-json");
      return response({ error: { code: "account_deactivated" } }, 403);
    } });
    const result = await client.maintain(account(), options());
    assert.equal(result.status, "quota-unknown");
    assert.equal(result.quotaIssue, kind === "network" ? "transient-error" : kind === "deactivated" ? "access-denied" : "unsupported-response");
  }
});

test("quota-only failures retain backoff, expose safe diagnostics and leave provider authorization eligible", async context => {
  const item = await fixture(context);
  item.outcome({ status: "quota-unknown", quotaIssue: "rate-limited", retryAt: new Date(initialTime + 7200000).toISOString() });
  await item.maintenance.run();
  let row = await item.row();
  assert.equal(row.maintenance.quotaIssue, "rate-limited");
  assert.equal(row.maintenance.invalidCount, 0);
  assert.equal(row.maintenance.nextCheckAt, new Date(initialTime + 7200000).toISOString());
  assert.equal(Boolean(row.meta?.disabled), false);
  const account = (await item.manager.snapshot()).accounts[0];
  assert.equal(account.auth.status, "verified");
  assert.equal(account.provider.state, "eligible");
  assert.equal(account.imageQuota, null);
  assert.equal(account.maintenance.quotaIssue, "rate-limited");
  assert.equal((await item.maintenance.status()).summary.healthy, 1);
  await item.maintenance.run();
  assert.equal(item.calls(), 1);
  item.advance(7200000);
  item.outcome({ status: "healthy", imageQuota: 3 });
  await item.maintenance.run();
  row = await item.row();
  assert.equal(row.maintenance.quotaIssue, null);
  assert.equal(row.maintenance.failures, 0);
  assert.equal((await item.manager.snapshot()).accounts[0].imageQuota, 3);
});

test("unknown quota, mismatched identity, absent credentials and transient errors never imply invalidity", async () => {
  const cases = [[403, { error: "forbidden" }, "blocked"], [429, {}, "rate-limited"], [500, { error: "invalid_grant" }, "transient-error"],
    [401, {}, "reauth-required"], [403, { error: { code: "account_deactivated" } }, "invalid"]];
  for (const [status, payload, expected] of cases) {
    const client = createMaintenanceClient({ now: () => initialTime, fetcher: async () => response(payload, status, { "Retry-After": "600" }) });
    const result = await client.maintain(account(), options());
    assert.equal(result.status, expected);
    if (status === 429) assert.equal(result.retryAt, "2026-12-01T12:10:00.000Z");
  }
  const client = createMaintenanceClient({ fetcher: async url => url.endsWith("/me") ? response({ email }) : response({ limits_progress: [] }) });
  const unknown = await client.maintain(account(), options());
  assert.equal(unknown.status, "quota-unknown");
  assert.equal(unknown.imageQuota, undefined);
  let requests = 0;
  const loginRequired = createMaintenanceClient({ fetcher: async () => { requests++; throw new Error("unexpected request"); } });
  assert.equal((await loginRequired.maintain(account({ password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP" }), options())).status, "login-required");
  assert.equal(requests, 0);
  const mismatch = createMaintenanceClient({ fetcher: async () => response({ email: "different@example.org" }) });
  assert.equal((await mismatch.maintain(account(), options())).status, "identity-mismatch");
  const invalid = createMaintenanceClient({ fetcher: async () => response({ error: "invalid_grant" }, 400) });
  assert.equal((await invalid.maintain(account({ refreshToken }), options())).status, "invalid");
});

test("password and 2FA records are classified once without repeated network checks", async context => {
  const item = await fixture(context, { invalidPolicy: "remove" });
  const current = await readVault(item.root);
  await changeVault(item.root, current.revision, rows => {
    rows[0].credentials = { password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP" };
    rows[0].imageQuota = 99;
    rows[0].quotaCheckedAt = new Date(initialTime - 1000).toISOString();
    return { changed: 1 };
  });
  let calls = 0;
  const worker = createAccountMaintenance(item.root, { now: () => initialTime,
    client: createMaintenanceClient({ fetcher: async () => { calls++; throw new Error("unexpected request"); } }) });
  context.after(() => worker.close());
  const status = await worker.status();
  await worker.saveSettings({ revision: status.revision, settings: { ...status.settings, enabled: true } });
  await worker.run();
  assert.equal((await readVault(item.root)).rows[0].maintenance.status, "login-required");
  const snapshot = await item.manager.snapshot();
  assert.equal(snapshot.accounts[0].maintenance.status, "login-required");
  assert.equal(snapshot.accounts[0].imageQuota, null);
  assert.equal(snapshot.accounts[0].quotaCheckedAt, null);
  assert.equal(snapshot.accounts[0].quotaState, "unchecked");
  assert.equal((await worker.status()).summary.failed, 0);
  assert.equal((await worker.status()).summary.awaitingAuthorization, 1);
  await worker.run();
  assert.equal(calls, 0);
  assert.equal((await worker.status()).summary.skipped, 1);
  assert.equal((await worker.status()).summary.awaitingAuthorization, 1);
  assert.equal((await item.row()).meta?.disabled || false, false);
  assert.equal((await worker.status()).summary.removed, 0);
  assert.equal((await worker.status()).summary.quarantined, 0);
  const saved = await readVault(item.root);
  await changeVault(item.root, saved.revision, rows => {
    rows[0].credentials = { accessToken: token };
    return { changed: 1 };
  });
  assert.equal((await item.manager.snapshot()).accounts[0].maintenance, null);
  item.advance(5 * 60000);
  await item.maintenance.run();
  const authorized = (await item.manager.snapshot()).accounts[0];
  assert.equal(authorized.maintenance.status, "healthy");
  assert.equal(authorized.imageQuota, 4);
  assert.equal(authorized.quotaState, "available");
});

test("bounded response bodies, unsafe redirects, timeouts and aborts are handled without leaking upstream data", async () => {
  for (const fetcher of [async () => response({ oversized: "a".repeat(1024 * 1024) }), async () => new Response("<html>secret upstream error</html>"),
    async () => { throw new TypeError("redirect containing secret"); }]) {
    const client = createMaintenanceClient({ fetcher });
    const value = await client.maintain(account(), options());
    assert.equal(["unsupported-response", "transient-error"].includes(value.status), true);
    assert.equal(JSON.stringify(value).includes("secret"), false);
  }
  const client = createMaintenanceClient({ timeoutMs: 10, fetcher: async (url, input) => {
    await delay(500, undefined, { signal: input.signal });
    return response({ email });
  } });
  assert.equal((await client.maintain(account(), options())).status, "transient-error");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.maintain(account(), options({ signal: controller.signal })), { name: "AbortError" });
});

test("settings persist with revisions, strict types and no arbitrary upstream destinations; disabled means no account requests", async context => {
  const item = await fixture(context, { enabled: false });
  await item.maintenance.run();
  assert.equal(item.calls(), 0);
  for (const patch of [{ clientId: {} }, { enabled: "true" }, { intervalMinutes: 0 }, { invalidThreshold: 1 }, { invalidPolicy: "delete-all" }, { endpoint: "https://example.org" }]) {
    await assert.rejects(item.save(patch));
  }
  await assert.rejects(item.maintenance.saveSettings({ revision: "stale", settings: {} }), error => error.status === 409);
  assert.equal((await item.worker().status()).settings.enabled, false);
  assert.equal((await item.manager.audit()).some(entry => entry.action === "maintenance-settings"), true);
});

test("maintenance publishes secret-free fresh quota and status, and respects Retry-After even on manual runs", async context => {
  const item = await fixture(context);
  await item.maintenance.run();
  const row = (await item.manager.snapshot()).accounts[0];
  assert.equal(row.imageQuota, 4);
  assert.equal(row.quotaState, "available");
  assert.equal(row.maintenance.status, "healthy");
  assert.equal(JSON.stringify(row).includes(token), false);
  item.advance(5 * 60000);
  item.outcome({ status: "rate-limited", retryAt: "2026-12-01T14:00:00Z" });
  await item.maintenance.run();
  const calls = item.calls();
  item.advance(60000);
  await item.maintenance.run(true);
  assert.equal(item.calls(), calls);
  const failed = (await item.manager.snapshot()).accounts[0];
  assert.equal(failed.imageQuota, null);
  assert.equal(failed.quotaState, "error");
  assert.equal(JSON.stringify(await item.manager.audit()).includes(email), false);
});

test("only repeated explicit invalidity after grace quarantines; recovered automatic quarantines resume", async context => {
  const item = await fixture(context);
  item.outcome({ status: "invalid", reason: "invalid-grant" });
  await item.maintenance.run();
  item.advance(5 * 60000);
  await item.maintenance.run();
  assert.equal(!!(await item.row()).meta?.disabled, false);
  item.advance(3600000);
  await item.maintenance.run();
  assert.equal((await item.row()).meta.disabled, true);
  assert.ok((await item.row()).maintenance.quarantinedAt);
  item.outcome({ status: "healthy", imageQuota: 6 });
  item.advance(5 * 60000);
  await item.maintenance.run();
  assert.equal((await item.row()).meta.disabled, false);
  assert.equal((await item.row()).maintenance.invalidCount, 0);
  assert.equal((await item.row()).maintenance.quarantinedAt, null);
});

test("automatic removal requires opt-in, an owned quarantine, retention and a fresh invalid result", async context => {
  const item = await fixture(context, { invalidPolicy: "remove" });
  item.outcome({ status: "invalid", reason: "invalid-grant" });
  await item.maintenance.run();
  item.advance(3600000);
  await item.maintenance.run();
  assert.ok((await item.row()).maintenance.quarantinedAt);
  item.advance(86400000);
  item.outcome({ status: "transient-error" });
  await item.maintenance.run();
  assert.ok(await item.row());
  assert.equal((await item.row()).maintenance.invalidCount, 0);
  item.outcome({ status: "invalid", reason: "invalid-grant" });
  item.advance(3600000);
  await item.maintenance.run();
  item.advance(3600000);
  await item.maintenance.run();
  assert.equal(await item.row(), undefined);
  assert.equal((await item.maintenance.status()).summary.removed, 1);
});

test("manual pauses take ownership and are never checked, unpaused or removed by maintenance", async context => {
  const item = await fixture(context, { invalidPolicy: "remove" });
  item.outcome({ status: "invalid", reason: "invalid-grant" });
  await item.maintenance.run();
  item.advance(3600000);
  await item.maintenance.run();
  const snapshot = await item.manager.snapshot();
  await item.manager.apply({ action: "pause", ids: [snapshot.accounts[0].id], revision: snapshot.revision });
  assert.equal((await item.row()).maintenance, undefined);
  const calls = item.calls();
  item.advance(2 * 86400000);
  await item.maintenance.run(true);
  assert.equal(item.calls(), calls);
  assert.ok(await item.row());
});

test("concurrent services serialize renewals and coalesce sweeps; disabling cancels an in-flight check", async context => {
  const item = await fixture(context);
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const worker = item.worker({ client: { async maintain() { entered(); await held; return { status: "healthy", imageQuota: 9 }; } } });
  const pending = worker.run();
  assert.equal(worker.run(), pending);
  await started;
  await item.maintenance.run();
  assert.equal(item.calls(), 0);
  assert.match((await item.maintenance.status()).error, /另一个/);
  await item.save({ enabled: false }, worker);
  release();
  await pending;
  assert.equal((await item.row()).maintenance, undefined);
  await assert.rejects(readFile(join(item.root, ".maintenance.lock")), { code: "ENOENT" });
});

test("an in-flight result uses the latest cross-process cleanup policy and cannot commit after remote disable", async context => {
  for (const patch of [{ invalidPolicy: "keep" }, { enabled: false }]) {
    const item = await fixture(context, { invalidPolicy: "remove" });
    item.outcome({ status: "invalid", reason: "invalid-grant" });
    await item.maintenance.run();
    item.advance(3600000);
    await item.maintenance.run();
    const previous = await item.row();
    item.advance(86400000);
    let entered;
    let release;
    const started = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const worker = item.worker({ client: { async maintain() { entered(); await held; return { status: "invalid", reason: "invalid-grant" }; } } });
    const pending = worker.run();
    await started;
    await item.save(patch);
    release();
    await pending;
    assert.ok(await item.row());
    if (patch.enabled === false) assert.deepEqual(await item.row(), previous);
  }
});

test("a refresh persistence failure stops the sweep; corrupt settings never enable networking", async context => {
  const item = await fixture(context);
  const snapshot = await item.manager.snapshot();
  await item.manager.apply({ action: "import", revision: snapshot.revision, group: "normal",
    emails: JSON.stringify([{ email: "second@example.org", accessToken: token }]) });
  let calls = 0;
  const worker = item.worker({ client: { async maintain(row, { onRefresh }) {
    calls++;
    const vault = await readVault(item.root);
    await changeVault(item.root, vault.revision, rows => { rows[0].credentials.accessToken = "edited"; return { changed: 1 }; });
    await onRefresh({ accessToken: "synthetic-new", refreshToken: "rt_synthetic-new" });
    return { status: "healthy", imageQuota: 3 };
  } } });
  await worker.run();
  assert.equal(calls, 1);
  assert.match((await worker.status()).error, /账号资料已变化/);
  assert.equal((await item.row()).credentials.accessToken, "edited");
  await writeFile(join(item.root, "maintenance-settings.json"), "{malformed synthetic settings");
  await worker.run();
  assert.equal(calls, 1);
  await assert.rejects(worker.status());
});

test("credential edits defeat stale writes; rotated tokens survive a later failure and are encrypted", async context => {
  const item = await fixture(context);
  const worker = item.worker({ client: { async maintain(row, { onRefresh }) {
    await onRefresh({ accessToken: "synthetic-new", refreshToken: "rt_rotated-synthetic" });
    assert.equal((await item.row()).credentials.refreshToken, "rt_rotated-synthetic");
    const vault = await readVault(item.root);
    await changeVault(item.root, vault.revision, rows => { rows[0].credentials.accessToken = "synthetic-user-edit"; return { changed: 1 }; });
    return { status: "invalid", reason: "invalid-grant", refreshed: true };
  } } });
  await worker.run();
  assert.equal((await item.row()).credentials.accessToken, "synthetic-user-edit");
  assert.equal((await item.row()).maintenance, undefined);
  assert.equal((await readFile(join(item.root, "manager.enc.json"), "utf8")).includes("rt_rotated-synthetic"), false);
});

test("background maintenance runs without a dashboard; close aborts work and releases the lease", async context => {
  const item = await fixture(context);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const worker = item.worker({ initialDelayMs: 5, client: { async maintain(row, { signal }) {
    entered();
    await delay(10000, undefined, { signal });
    return { status: "healthy", imageQuota: 1 };
  } } });
  worker.start();
  await Promise.race([started, delay(1000).then(() => { throw new Error("maintenance did not start"); })]);
  await worker.close();
  assert.equal((await worker.status()).running, false);
  assert.equal((await item.row()).maintenance, undefined);
  await assert.rejects(readFile(join(item.root, ".maintenance.lock")), { code: "ENOENT" });
});

test("stale dead-process leases recover and separate registries have independent maintenance", async context => {
  const item = await fixture(context);
  await writeFile(join(item.root, ".maintenance.lock"), JSON.stringify({ pid: 2147483647, nonce: "synthetic-dead-worker" }));
  await item.maintenance.run();
  assert.equal(item.calls(), 1);
  const other = await fixture(context);
  await other.maintenance.run();
  assert.equal(other.calls(), 1);
});

test("maintenance API requires the page key and trusted origin and closes pending background work", async context => {
  const item = await fixture(context, { enabled: false });
  const client = { maintain: async () => ({ status: "healthy", imageQuota: 3 }) };
  const service = await startGuiServer({ port: 0, root: item.root, maintenanceOptions: {
    client, quotaClient: client, now: () => initialTime,
  } });
  context.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(base + "/ui")).text();
  const key = html.match(/name="page-key" content="([a-f0-9]+)"/)[1];
  const headers = { "X-GPTFree-Session": key, "Content-Type": "application/json", Origin: "null" };
  for (const path of ["maintenance", "maintenance/settings", "maintenance/run", "maintenance/quota", "maintenance/login-quota", "maintenance/cancel"]) {
    const input = path === "maintenance" ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
    assert.equal((await fetch(base + "/api/" + path, input)).status, 401);
  }
  assert.equal((await fetch(base + "/api/maintenance", { headers: { ...headers, Origin: "https://example.org" } })).status, 403);
  const status = await (await fetch(base + "/api/maintenance", { headers })).json();
  assert.equal(status.settings.enabled, false);
  assert.equal((await fetch(base + "/api/maintenance/run", { method: "POST", headers, body: "{}" })).status, 400);
  const quotaURL = base + "/api/maintenance/quota";
  assert.equal((await fetch(quotaURL, { method: "POST", headers: { ...headers, Origin: "https://example.org" }, body: "{}" })).status, 403);
  assert.equal((await fetch(quotaURL, { method: "POST", headers, body: '{"extra":true}' })).status, 400);
  assert.equal((await fetch(quotaURL, { headers })).status, 405);
  assert.equal((await fetch(quotaURL, { method: "POST", headers, body: "{}" })).status, 202);
  for (const action of ["login-quota", "cancel"]) {
    const controlURL = base + "/api/maintenance/" + action;
    assert.equal((await fetch(controlURL, { headers })).status, 405);
    assert.equal((await fetch(controlURL, { method: "POST", headers: { ...headers, Origin: "https://example.org" }, body: "{}" })).status, 403);
    assert.equal((await fetch(controlURL, { method: "POST", headers, body: '{"extra":true}' })).status, 400);
  }
  let checked;
  for (let attempt = 0; attempt < 100; attempt++) {
    checked = await (await fetch(base + "/api/maintenance", { headers })).json();
    if (!checked.running) break;
    await delay(10);
  }
  assert.equal(checked.settings.enabled, false);
  assert.equal(checked.error, null);
  assert.equal(checked.summary.quotaKnown, 1);
  assert.equal(JSON.stringify(checked).includes(refreshToken), false);
  const quotaModule = await fetch(base + "/image-quota.mjs", { headers: { Origin: "null" } });
  assert.equal(quotaModule.status, 200);
  assert.match(await quotaModule.text(), /parseImageQuota/);
  const saved = await fetch(base + "/api/maintenance/settings", { method: "POST", headers,
    body: JSON.stringify({ revision: status.revision, settings: { ...status.settings, intervalMinutes: 10 } }) });
  assert.equal(saved.status, 200);
  assert.equal(JSON.stringify(await saved.json()).includes(refreshToken), false);
  assert.equal((await fetch(base + "/maintenance-ui.js", { headers: { Origin: "null" } })).headers.get("access-control-allow-origin"), "null");
});
