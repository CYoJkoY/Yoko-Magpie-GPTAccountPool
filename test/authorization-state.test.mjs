import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authorizationSummary, credentialExpiration, refreshWindowMs, verificationLifetimeMs } from "../lib/account-credentials.mjs";
import { accountEligibility, providerCredentials } from "../lib/pool-runtime.mjs";
import { createManager } from "../lib/manager.mjs";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { simulateMaintenance } from "../scripts/simulate-maintenance.mjs";

const initialTime = Date.parse("2027-01-01T12:00:00Z");
const jwt = expiry => `synthetic.${Buffer.from(JSON.stringify({ exp: expiry / 1000 })).toString("base64url")}.synthetic`;

test("web quota outcomes neither verify nor invalidate existing Codex credentials", () => {
  const credentials = { accessToken: "synthetic-codex", webAccessToken: "synthetic-web" };
  const row = { email: "synthetic@example.org", credentials };
  for (const status of ["healthy", "identity-mismatch", "reauth-required", "blocked", "rate-limited"]) {
    const maintenance = { credentialSource: "web", status, checkedAt: new Date(initialTime).toISOString(),
      nextCheckAt: new Date(initialTime + 60000).toISOString() };
    assert.equal(authorizationSummary({ ...row, maintenance }, initialTime).status, "unverified");
    assert.equal(accountEligibility({ ...row, maintenance }, initialTime), "eligible");
    const verified = { ...maintenance, authorization: { status: "healthy", checkedAt: new Date(initialTime).toISOString() } };
    assert.equal(authorizationSummary({ ...row, maintenance: verified }, initialTime).status, "verified");
    const invalid = { ...maintenance, authorization: { status: "identity-mismatch" } };
    assert.equal(authorizationSummary({ ...row, maintenance: invalid }, initialTime).status, "identity-mismatch");
    assert.equal(accountEligibility({ ...row, maintenance: invalid }, initialTime), "eligible");
    assert.equal(providerCredentials({ ...row, maintenance: invalid }, initialTime).accessToken, credentials.webAccessToken);
  }
  assert.equal(accountEligibility({ ...row, credentials: { webAccessToken: "synthetic-web" },
    maintenance: { credentialSource: "web", status: "healthy" } }, initialTime), "eligible");
});

test("authorization summaries separate imported fields, official authorization, expiry and renewal", () => {
  const view = (credentials, maintenance) => authorizationSummary({ credentials, maintenance }, initialTime);
  assert.equal(view({ password: "synthetic-password", totp: "ABCDEFGHIJKLMNOP" }).status, "authorization-required");
  assert.equal(view({ sessionToken: "synthetic-session" }).status, "authorization-required");
  assert.equal(view({ webAccessToken: "synthetic-web-access", webExpiresAt: "2099-01-01T00:00:00Z" },
    { status: "healthy", checkedAt: new Date(initialTime).toISOString() }).status, "authorization-required");
  assert.equal(view({ refreshToken: "synthetic-refresh" }).status, "refresh-due");
  assert.equal(view({ accessToken: "opaque" }).status, "unverified");
  const expired = { accessToken: jwt(initialTime - 1000) };
  assert.equal(view(expired).status, "expired");
  assert.equal(view({ ...expired, refreshToken: "synthetic-refresh" }).status, "refresh-due");
  const healthy = { status: "quota-unknown", checkedAt: new Date(initialTime).toISOString() };
  assert.equal(view({ accessToken: jwt(initialTime + 3600000) }, healthy).status, "verified");
  assert.equal(view({ accessToken: jwt(initialTime + refreshWindowMs), refreshToken: "synthetic-refresh" }, healthy).status, "refresh-due");
  assert.equal(view({ accessToken: "opaque" }, { ...healthy, checkedAt: new Date(initialTime - verificationLifetimeMs).toISOString() }).status, "unverified");
  for (const status of ["invalid", "reauth-required", "identity-mismatch"]) assert.equal(view({ accessToken: "opaque", refreshToken: "synthetic-refresh" }, { status }).status, status);
  const summary = view({ ...expired, refreshToken: "synthetic-refresh", password: "synthetic-password" });
  assert.ok(!JSON.stringify(summary).includes("synthetic-"));
  assert.equal(summary.refreshable, true);
});

test("expiry is the earliest valid hint and rejects non-finite or out-of-range JWT dates", () => {
  assert.equal(credentialExpiration({ accessToken: jwt(initialTime), expiresAt: new Date(initialTime + 3600000).toISOString() }), initialTime);
  assert.equal(credentialExpiration({ accessToken: jwt(initialTime + 3600000), expiresAt: new Date(initialTime).toISOString() }), initialTime);
  assert.equal(credentialExpiration({ accessToken: jwt(0) }), 0);
  assert.equal(credentialExpiration({ accessToken: jwt(1e20) }), Infinity);
  assert.equal(credentialExpiration({ accessToken: "malformed" }), Infinity);
  assert.equal(credentialExpiration(null), Infinity);
});

test("cached snapshots expire at renewal and verification boundaries without a file write", async context => {
  const root = await mkdtemp(join(tmpdir(), "gptfree-authorization-state-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let time = initialTime;
  const expiry = initialTime + 3600000;
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push({ email: "synthetic@example.invalid", group: "normal", addedAt: new Date(time).toISOString(), credentials: { accessToken: jwt(expiry), refreshToken: "synthetic-refresh" }, maintenance: { status: "healthy", checkedAt: new Date(time).toISOString() } });
    return { changed: 1 };
  });
  const manager = createManager(root, { now: () => time });
  assert.equal((await manager.snapshot()).accounts[0].auth.status, "verified");
  time = expiry - refreshWindowMs;
  assert.equal((await manager.snapshot()).accounts[0].auth.status, "refresh-due");
  const current = await readVault(root);
  await changeVault(root, current.revision, rows => { rows[0].credentials = { accessToken: "opaque" }; return { changed: 1 }; });
  time = initialTime;
  assert.equal((await manager.snapshot()).accounts[0].auth.status, "verified");
  time = initialTime + verificationLifetimeMs;
  assert.equal((await manager.snapshot()).accounts[0].auth.status, "unverified");
});

test("offline maintenance simulation handles mixed states without real fetch, deletion or manual-pause recovery", async context => {
  context.mock.method(globalThis, "fetch", async () => { throw new Error("Real network forbidden"); });
  const report = await simulateMaintenance(18);
  assert.equal(report.offline, true);
  assert.equal(report.summary.total, 18);
  assert.equal(report.summary.quarantined, 2);
  assert.equal(report.summary.failed, 4);
  assert.ok(!JSON.stringify(report).includes("synthetic-refresh-"));
  await assert.rejects(simulateMaintenance(1001));
});
