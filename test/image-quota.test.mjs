import assert from "node:assert/strict";
import { test } from "node:test";
import { parseImageQuota, quotaIssues } from "../lib/image-quota.mjs";
import { createMaintenanceClient } from "../lib/maintenance-client.mjs";

const account = { email: "quota@example.invalid", credentials: { accessToken: "test-access", accountId: "synthetic-workspace" } };
const payload = (remaining, reset_after) => ({ limits_progress: [{ feature_name: "image_gen", remaining, reset_after }] });

test("image quota accepts safe integer counts and numeric strings without coercing malformed or absent values to zero", () => {
  for (const value of [5, "5", " 5 ", "0005"]) assert.deepEqual(parseImageQuota(payload(value)), { status: "healthy", imageQuota: 5 });
  for (const value of [0, "0"]) assert.deepEqual(parseImageQuota(payload(value)), { status: "limited", imageQuota: 0 });
  for (const value of [null, undefined, "", " ", true, false, -1, 0.5, "1.5", "Infinity", "1e3", {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(parseImageQuota(payload(value)), { status: "quota-unknown", quotaIssue: "unsupported-response" });
  }
  for (const value of [{}, { limits_progress: null }, { limits_progress: [] }, { limits_progress: [{ feature_name: "text", remaining: 5 }] }]) {
    assert.deepEqual(parseImageQuota(value), { status: "quota-unknown", quotaIssue: "not-reported" });
  }
  assert.equal(parseImageQuota({ limits_progress: {} }).quotaIssue, "unsupported-response");
  assert.equal(parseImageQuota({ limits_progress: [...payload(5).limits_progress, ...payload(0).limits_progress] }).quotaIssue, "unsupported-response");
  assert.equal(parseImageQuota({ limits_progress: [...payload(5).limits_progress, ...payload("5").limits_progress] }).imageQuota, 5);
});

test("image quota normalizes ISO and Unix reset times without accepting relative or malformed date strings", () => {
  const restoreAt = "2026-12-02T12:00:00.000Z";
  for (const value of [restoreAt, Date.parse(restoreAt), Date.parse(restoreAt) / 1000, String(Date.parse(restoreAt) / 1000)]) {
    assert.equal(parseImageQuota(payload("3", value)).restoreAt, restoreAt);
  }
  for (const value of [null, {}, "tomorrow", "60", -1, Infinity]) assert.equal(parseImageQuota(payload(3, value)).restoreAt, undefined);
});

test("quota requests carry workspace and same-site context and normalize upstream numeric text", async () => {
  const requests = [];
  const client = createMaintenanceClient({ fetcher: async (url, init) => {
    requests.push({ url, init });
    return Response.json(url.endsWith("/me") ? { email: account.email } : payload("5"));
  } });
  const result = await client.maintain(account, { refreshTokens: false });
  assert.equal(result.imageQuota, 5);
  assert.equal(requests.length, 2);
  const { url, init } = requests[1];
  assert.equal(url, "https://chatgpt.com/backend-api/conversation/init");
  assert.equal(init.headers["ChatGPT-Account-Id"], account.credentials.accountId);
  assert.equal(init.headers.Origin, "https://chatgpt.com");
  assert.equal(init.headers.Referer, "https://chatgpt.com/");
  assert.equal(JSON.parse(init.body).conversation_id, null);
});

test("quota permission and verification failures remain actionable without leaking private error bodies", async () => {
  for (const [headers, error, quotaIssue] of [
    [{}, { code: "insufficient_scope" }, "insufficient-scope"],
    [{ "www-authenticate": 'Bearer error="insufficient_scope"' }, {}, "insufficient-scope"],
    [{ "cf-mitigated": "challenge" }, {}, "verification-required"],
  ]) {
    const client = createMaintenanceClient({ fetcher: async url => url.endsWith("/me") ? Response.json({ email: account.email }) :
      Response.json({ error: { ...error, message: "synthetic-private-upstream-body" } }, { status: 403, headers }) });
    const result = await client.maintain(account, { refreshTokens: false });
    assert.equal(result.status, "quota-unknown");
    assert.equal(result.quotaIssue, quotaIssue);
    assert.ok(Object.hasOwn(quotaIssues, result.quotaIssue));
    assert.ok(!JSON.stringify(result).includes("synthetic-private-upstream-body"));
  }
});

test("existing web sessions query quota without rotating or persisting credentials", async () => {
  for (const accessToken of [undefined, "scope-limited-access"]) {
    const credentials = { sessionToken: "session.value", ...(accessToken ? { accessToken } : {}) };
    const requests = [];
    const client = createMaintenanceClient({ fetcher: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith("/api/auth/session")) {
        assert.equal(init.headers.Cookie, "__Secure-next-auth.session-token=session.value");
        return Response.json({ accessToken: "web-access", expires: "2030-01-01T00:00:00Z" });
      }
      assert.equal(init.headers.Cookie, undefined);
      if (init.headers.Authorization === "Bearer scope-limited-access") return Response.json({}, { status: 403 });
      return Response.json(url.endsWith("/me") ? { email: account.email } : payload("4"));
    } });
    const result = await client.maintain({ ...account, credentials }, { refreshTokens: false,
      onRefresh: () => assert.fail("Session checks must not persist ephemeral access tokens") });
    assert.equal(result.imageQuota, 4);
    assert.equal(result.refreshed, false);
    assert.equal(requests.filter(item => item.url.endsWith("/api/auth/session")).length, 1);
    assert.equal(credentials.accessToken, accessToken);
  }
});

test("expired, malformed or mismatched web sessions cannot fabricate balances or retry indefinitely", async () => {
  for (const kind of ["expired", "missing-token", "mismatch", "bad-cookie"]) {
    let sessions = 0, quotas = 0;
    const client = createMaintenanceClient({ fetcher: async url => {
      if (url.endsWith("/api/auth/session")) {
        sessions++;
        if (kind === "expired") return Response.json({}, { status: 401 });
        return Response.json(kind === "missing-token" ? {} : { accessToken: "web-access" });
      }
      if (url.endsWith("/me")) return Response.json({ email: "other@example.invalid" });
      quotas++;
      return Response.json(payload(50));
    } });
    const result = await client.maintain({ ...account, credentials: { sessionToken: kind === "bad-cookie" ? "bad; cookie=1" : "synthetic.web.session" } }, { refreshTokens: false });
    assert.equal(result.status, kind === "mismatch" ? "identity-mismatch" : kind === "bad-cookie" ? "unsupported-response" : "reauth-required");
    assert.equal(sessions, kind === "bad-cookie" ? 0 : 1);
    assert.equal(quotas, 0);
    assert.equal(result.imageQuota, undefined);
  }
});
