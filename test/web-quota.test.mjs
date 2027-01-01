import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccountMaintenance } from "../lib/account-maintenance.mjs";
import { createManager } from "../lib/manager.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { createWebQuotaClient } from "../lib/web-quota-client.mjs";
import { createWebQuotaWorker, runWorkerProcess } from "../lib/web-quota-worker.mjs";

const now = Date.parse("2027-01-01T12:00:00Z");
const account = { email: "synthetic@example.org", credentials: { password: "synthetic-password", totp: "JBSWY3DPEHPK3PXP" } };
const credentials = { webAccessToken: "synthetic-web-token", webExpiresAt: new Date(now + 3600000).toISOString() };
const quota = remaining => ({ quota: { limits_progress: [{ feature_name: "image_gen", remaining }] } });

function clientWith(run) {
  return createWebQuotaClient("unused", { now: () => now, worker: { prepare: async () => {}, run } });
}

async function fixture(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-batch-web-"));
  const manager = createManager(root, { now: () => now });
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal",
    emails: JSON.stringify([account]) });
  const maintenance = createAccountMaintenance(root, { now: () => now, quotaClient: options.client, ...options });
  context.after(async () => { await maintenance.close(); await rm(root, { recursive: true, force: true }); });
  return { root, manager, maintenance };
}

test("batch web client logs in without Codex OAuth and persists before querying", async () => {
  const calls = [];
  let persisted;
  const client = clientWith(async input => {
    calls.push(input);
    if (input.action === "login") return { credentials };
    assert.deepEqual(persisted, credentials);
    assert.equal(Object.hasOwn(input, "password"), false);
    assert.equal(Object.hasOwn(input, "totp"), false);
    return quota(7);
  });
  const outcome = await client.maintain(account, { onWebLogin: async value => { persisted = value; } });
  assert.equal(outcome.imageQuota, 7);
  assert.equal(outcome.authenticated, true);
  assert.equal(outcome.credentialSource, "web");
  assert.deepEqual(calls.map(input => input.action), ["login", "quota"]);
});

test("fresh web tokens are reused without sending passwords or logging in", async () => {
  const client = clientWith(async input => {
    assert.deepEqual(input, { action: "quota", email: account.email, accessToken: credentials.webAccessToken });
    return quota(0);
  });
  const result = await client.maintain({ ...account, credentials: { ...account.credentials, ...credentials } });
  assert.equal(result.status, "limited");
  assert.equal(result.imageQuota, 0);
  assert.equal(result.authenticated, false);
});

test("expired tokens log in once; access-denied tokens can also fall back once", async () => {
  for (const expired of [false, true]) {
    const actions = [];
    const client = clientWith(async input => {
      actions.push(input.action);
      if (input.action === "login") return { credentials };
      return actions.length === 1 ? { status: "blocked", quotaIssue: "access-denied" } : quota("3");
    });
    const result = await client.maintain({ ...account, credentials: { ...account.credentials, ...credentials,
      ...(expired ? { webExpiresAt: new Date(now - 1000).toISOString() } : {}) } }, { onWebLogin: async () => {} });
    assert.equal(result.imageQuota, 3);
    assert.deepEqual(actions, expired ? ["login", "quota"] : ["quota", "login", "quota"]);
  }
});

test("rate limits and unreported quotas never trigger password retries or fabricate zero", async () => {
  for (const response of [quota(null), { quota: {} }, { status: "rate-limited", quotaIssue: "rate-limited", retryAfter: new Date(now + 600000).toISOString() }]) {
    const calls = [];
    const client = clientWith(async input => { calls.push(input.action); return response; });
    const result = await client.maintain({ ...account, credentials: { ...account.credentials, ...credentials } });
    assert.equal(Object.hasOwn(result, "imageQuota"), false);
    assert.deepEqual(calls, ["quota"]);
    if (response.retryAfter) assert.equal(result.retryAt, response.retryAfter);
  }
});

test("region, identity and malformed credential failures cannot persist tokens", async () => {
  for (const response of [
    { status: "blocked", quotaIssue: "region-unsupported" },
    { status: "identity-mismatch", quotaIssue: "identity-mismatch" },
    { credentials: { accessToken: "unrelated-codex" } },
    { credentials: { ...credentials, refreshToken: "must-not-save" } },
    { credentials: { ...credentials, password: "must-not-save" } },
  ]) {
    let saved = false;
    const result = await clientWith(async () => response).maintain(account, { onWebLogin: async () => { saved = true; } });
    assert.equal(saved, false);
    assert.equal(Object.hasOwn(result, "imageQuota"), false);
    assert.equal(result.authenticated, false);
  }
});

test("cancellation and persistence errors stop before the quota request", async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    const client = clientWith(async () => { calls++; return { credentials }; });
    await assert.rejects(client.maintain(account, { signal: controller.signal, onWebLogin: async () => {
      if (cancel) controller.abort(); else throw new Error("vault write failed");
    } }));
    assert.equal(calls, 1);
  }
});

test("individual worker crashes become a safe per-account error", async () => {
  const result = await clientWith(async () => { throw new Error("secret must not escape"); }).maintain(account);
  assert.equal(result.status, "transient-error");
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("explicit batch run encrypts web credentials without modifying Codex state or deleting accounts", async context => {
  const loginClient = clientWith(async input => input.action === "login" ? { credentials } : quota(4));
  const { root, maintenance } = await fixture(context, { loginClient });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.accessToken = "codex-unchanged";
    rows[0].credentials.refreshToken = "refresh-unchanged";
    rows[0].credentials.expiresAt = new Date(now - 1000).toISOString();
    rows[0].maintenance = { authorization: { status: "identity-mismatch" }, credentialSource: "web" };
    return { changed: 1 };
  });
  await maintenance.loginAndCheckQuota();
  const rows = (await readVault(root)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].maintenance.imageQuota, 4);
  assert.equal(rows[0].maintenance.authorization.status, "identity-mismatch");
  assert.equal(rows[0].credentials.accessToken, "codex-unchanged");
  assert.equal(rows[0].credentials.refreshToken, "refresh-unchanged");
  assert.equal(rows[0].credentials.webAccessToken, credentials.webAccessToken);
  const snapshot = await maintenance.status();
  assert.equal(snapshot.settings.enabled, false);
  assert.equal(snapshot.summary.authenticated, 1);
  assert.equal(snapshot.summary.quotaKnown, 1);
  assert.equal(snapshot.summary.removed, 0);
  const encrypted = await readFile(join(root, "manager.enc.json"), "utf8");
  assert.equal(encrypted.includes(credentials.webAccessToken), false);
  const { summary } = await maintenance.status();
  assert.equal(JSON.stringify(summary).includes("synthetic-password"), false);
});

test("region failure stops subsequent bulk logins and preserves unknown quotas", async context => {
  let calls = 0;
  const loginClient = { prepare: async () => {}, maintain: async () => {
    calls++;
    return { status: "blocked", quotaIssue: "region-unsupported", credentialSource: "web" };
  } };
  const { root, manager, maintenance } = await fixture(context, { loginClient });
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal",
    emails: JSON.stringify(Array.from({ length: 8 }, (_, index) => ({ email: `fixture${index}@example.org`, credentials: account.credentials }))) });
  await maintenance.loginAndCheckQuota();
  assert.ok(calls <= 2);
  const snapshot = await maintenance.status();
  assert.match(snapshot.error, /地区/);
  assert.equal(snapshot.summary.total, 9);
  assert.equal(snapshot.summary.quotaKnown, 0);
  const rows = (await readVault(root)).rows;
  assert.equal(rows.length, 9);
  assert.equal(rows.some(row => row.maintenance?.imageQuota === 0), false);
  const blocked = rows.find(row => row.maintenance?.status === "blocked");
  assert.equal(blocked.maintenance.quotaIssue, "region-unsupported");
  assert.ok(Date.parse(blocked.maintenance.nextCheckAt) > now);
});

test("password-only login-required records are eligible only for explicit bulk login", async context => {
  let calls = 0;
  const loginClient = clientWith(async input => { calls++; return input.action === "login" ? { credentials } : quota(2); });
  const { root, maintenance } = await fixture(context, { loginClient });
  await maintenance.checkQuota();
  assert.equal(calls, 0);
  await maintenance.loginAndCheckQuota();
  const snapshot = await maintenance.status();
  assert.equal(calls, 2);
  assert.equal(snapshot.summary.awaitingAuthorization, 0);
  assert.equal(snapshot.summary.quotaKnown, 1);
});

test("explicit login can follow token rejection immediately but failed passwords remain cooled down", async context => {
  let calls = 0;
  const loginClient = clientWith(async input => {
    calls++;
    return input.action === "quota" ? { status: "blocked", quotaIssue: "access-denied" } : { status: "reauth-required", quotaIssue: "login-failed" };
  });
  const client = { maintain: async () => ({ status: "blocked", quotaIssue: "access-denied" }) };
  const { root, maintenance } = await fixture(context, { loginClient, client });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials.accessToken = "existing-codex-token";
    return { changed: 1 };
  });
  await maintenance.checkQuota();
  await maintenance.loginAndCheckQuota();
  assert.equal(calls, 2);
  const row = (await readVault(root)).rows[0];
  assert.equal(row.maintenance.status, "reauth-required");
  assert.equal(Date.parse(row.maintenance.webLoginAttemptedAt), now);
  await maintenance.loginAndCheckQuota();
  assert.equal(calls, 2);
  assert.equal((await maintenance.status()).summary.skipped, 1);
});

test("official Retry-After survives bulk integration and suppresses repeated login attempts", async context => {
  let calls = 0;
  const retryAt = new Date(now + 23 * 3600000).toISOString();
  const { root, maintenance } = await fixture(context, { loginClient: clientWith(async () => {
    calls++;
    return { status: "rate-limited", quotaIssue: "rate-limited", retryAfter: retryAt };
  }) });
  await maintenance.loginAndCheckQuota();
  const row = (await readVault(root)).rows[0];
  assert.equal(row.maintenance.nextCheckAt, retryAt);
  await maintenance.loginAndCheckQuota();
  assert.equal(calls, 1);
  assert.equal((await maintenance.status()).summary.skipped, 1);
});

test("removing an account during login cannot recreate it or save its returned token", async context => {
  const { root, maintenance } = await fixture(context, { loginClient: clientWith(async () => {
    const snapshot = await readVault(root);
    await changeVault(root, snapshot.revision, rows => { rows.splice(0); return { changed: 1 }; });
    return { credentials };
  }) });
  await maintenance.loginAndCheckQuota();
  assert.equal((await readVault(root)).rows.length, 0);
  assert.match((await maintenance.status()).error, /凭据已改变/);
});

test("read-only quota reuses an existing access token without sending stored password or TOTP", async () => {
  const requests = [];
  const client = clientWith(async input => { requests.push(input); return quota(5); });
  const saved = { ...account, credentials: { ...account.credentials, accessToken: "existing-access-token", expiresAt: credentials.webExpiresAt } };
  const result = await client.maintain(saved, { allowPassword: false });
  assert.equal(result.imageQuota, 5);
  assert.equal(result.authenticated, false);
  assert.equal(result.passwordAttempted, false);
  assert.deepEqual(requests, [{ action: "quota", email: saved.email, accessToken: saved.credentials.accessToken }]);
});

test("read-only quota never falls back to password login after token rejection", async () => {
  for (const quotaIssue of ["login-failed", "access-denied", "identity-mismatch"]) {
    let calls = 0;
    const client = clientWith(async input => {
      calls++;
      assert.equal(input.action, "quota");
      return { status: "reauth-required", quotaIssue };
    });
    const result = await client.maintain({ ...account, credentials: { ...account.credentials, ...credentials } }, { allowPassword: false });
    assert.equal(result.quotaIssue, quotaIssue);
    assert.equal(result.passwordAttempted, false);
    assert.equal(calls, 1);
  }
});

test("100-account manual quota uses the upstream transport and never logs in the 99 password-only accounts", async context => {
  let prepared = 0, quotaRequests = 0, oldRequests = 0;
  const loginClient = createWebQuotaClient("unused", { now: () => now, worker: {
    prepare: async () => { prepared++; },
    run: async input => {
      assert.equal(input.action, "quota");
      assert.deepEqual(Object.keys(input).sort(), ["accessToken", "action", "email"]);
      quotaRequests++;
      return quota(5);
    },
  } });
  const client = { maintain: async () => { oldRequests++; return { status: "transient-error" }; } };
  const { root, manager, maintenance } = await fixture(context, { client, loginClient, quotaClient: loginClient });
  const accounts = Array.from({ length: 98 }, (_, index) => ({ email: `password-${index}@example.org`, credentials: { ...account.credentials } }));
  accounts.push({ email: "existing-token@example.org", credentials: { accessToken: "existing-access-token", expiresAt: credentials.webExpiresAt } });
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal", emails: JSON.stringify(accounts) });
  const before = new Map((await readVault(root)).rows.map(row => [row.email, JSON.stringify(row.credentials)]));
  await maintenance.checkQuota();
  const { rows } = await readVault(root);
  assert.equal(rows.length, 100);
  assert.equal(rows.find(row => row.email === "existing-token@example.org").maintenance.imageQuota, 5);
  for (const row of rows) assert.equal(JSON.stringify(row.credentials), before.get(row.email));
  assert.equal(prepared, 1);
  assert.equal(quotaRequests, 1);
  assert.equal(oldRequests, 0);
  const status = await maintenance.status();
  assert.equal(status.error, null);
  assert.equal(status.summary.quotaKnown, 1);
  assert.equal(status.summary.awaitingAuthorization, 99);
  assert.equal(status.summary.authenticated, 0);
  assert.equal(status.summary.removed, 0);
});

test("password-only manual quota does not prepare Python or attempt login", async context => {
  const loginClient = createWebQuotaClient("unused", { now: () => now, worker: {
    prepare: async () => { throw new Error("unexpected environment preparation"); },
    run: async () => { throw new Error("unexpected network request"); },
  } });
  const { maintenance } = await fixture(context, { loginClient });
  await maintenance.checkQuota();
  const status = await maintenance.status();
  assert.equal(status.error, null);
  assert.equal(status.summary.awaitingAuthorization, 1);
});

test("cookie-only quota retains the existing session transport and never prepares the token worker", async context => {
  let calls = 0;
  const client = { maintain: async (_, options) => {
    calls++;
    assert.equal(options.allowPassword, false);
    assert.equal(options.refreshTokens, false);
    return { status: "healthy", imageQuota: 3, credentialSource: "web" };
  } };
  const { root, maintenance } = await fixture(context, { client, quotaClient: { prepare: async () => { throw new Error("unexpected token transport"); } } });
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows[0].credentials = { sessionToken: "saved-official-session" };
    return { changed: 1 };
  });
  await maintenance.checkQuota();
  assert.equal(calls, 1);
  assert.equal((await readVault(root)).rows[0].maintenance.imageQuota, 3);
});

test("worker checks dependencies once and sends secrets on stdin, never command arguments", async () => {
  const calls = [];
  const worker = createWebQuotaWorker("unused", { environment: { MAGPIE_GPTFREE_PYTHON: "chosen-python" }, execute: async (command, args, options) => {
    calls.push({ command, args, options });
    return JSON.stringify(quota(1));
  } });
  await Promise.all([worker.prepare(), worker.prepare()]);
  await worker.run({ action: "login", ...account, password: account.credentials.password });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, "chosen-python");
  assert.equal(JSON.stringify(calls[1].args).includes(account.credentials.password), false);
  assert.equal(calls[1].options.input.password, account.credentials.password);
});

test("worker processes bound output, support timeout and suppress secret stderr", async () => {
  const result = await runWorkerProcess(process.execPath, ["-e", "process.stderr.write('synthetic-secret'); process.stdout.write('{}')"]);
  assert.equal(result, "{}");
  await assert.rejects(runWorkerProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(140000))"]), /数据过大/);
  await assert.rejects(runWorkerProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 30 }), /超时/);
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => runWorkerProcess(process.execPath, [], { signal: controller.signal }), { name: "AbortError" });
});
