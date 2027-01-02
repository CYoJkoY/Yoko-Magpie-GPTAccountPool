import assert from "node:assert/strict";
import test from "node:test";
import { createWebImageClient, parseWebImageEvents, webImageCapability } from "../lib/web-image-client.mjs";
import { normalizeWebSession, renewableWebSession, webSessionHeaders } from "../lib/web-session.mjs";
import { accountEligibility, webEligibility } from "../lib/pool-runtime.mjs";

const browserSession = () => ({ userAgent: "Test browser/1.0", cookies: [
  { name: "__Secure-next-auth.session-token.0", value: "session-first", domain: ".chatgpt.com", path: "/", expires: -1, secure: true },
  { name: "__Secure-next-auth.session-token.1", value: "session-second", domain: ".chatgpt.com", path: "/", expires: -1, secure: true },
  { name: "oai-did", value: "original-device", domain: "chatgpt.com", path: "/", expires: -1, secure: true },
  { name: "scoped", value: "scoped-value", domain: "chatgpt.com", path: "/backend-api/conversation", expires: -1, secure: true },
  { name: "expired", value: "expired-value", domain: "chatgpt.com", path: "/", expires: 1, secure: true },
] });

const row = { email: "image@example.com", credentials: { webAccessToken: "web-test-session", webAccountId: "web-account" } };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNuoAAAAASUVORK5CYII=", "base64");
const asset = pointer => ({ content_type: "image_asset_pointer", asset_pointer: pointer });
const event = value => `data: ${JSON.stringify(value)}\n\n`;
const message = pointer => ({ conversation_id: "conversation-1", message: { id: "message-1", author: { role: "tool", name: "image_gen" },
  content: { content_type: "multimodal_text", parts: pointer ? [asset(pointer)] : [] } } });
const json = value => Response.json(value);
const stream = text => new Response(text + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

for (const verification of [false, true]) test(`HTTP200 submission ${verification ? "verification" : "quota"} keeps its semantic error and is never safe to replay`, async () => {
  const { client, calls } = fixture({ "/backend-api/f/conversation": () => json({ error: {
    code: verification ? "verification_required" : "rate_limit_exceeded" } }) });
  const capability = await client.discover(row, AbortSignal.timeout(1000));
  await assert.rejects(client.generate(row, capability, { prompt: "A test image" }, AbortSignal.timeout(1000)), error =>
    error.code === (verification ? "web_verification_required" : "web_image_rate_limited") && error.safeToFailover !== true);
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
  assert.equal(Boolean(client.verificationError(row)), verification);
});

function fixture(overrides = {}) {
  const calls = [];
  const fetcher = async (raw, options = {}) => {
    options.signal?.throwIfAborted();
    const url = new URL(raw);
    calls.push({ url, ...options });
    const overridden = overrides[url.pathname];
    if (overridden) return overridden(options, calls);
    if (url.pathname === "/backend-api/me") return json({ email: row.email });
    if (url.pathname === "/backend-api/conversation/init") return json({ limits_progress: [{ feature_name: "image_gen", remaining: 1 }] });
    if (url.pathname === "/backend-api/models") return json({ default_model_slug: "web-default", models: [{ slug: "web-default", title: "Actual web default" }] });
    if (url.pathname === "/backend-api/sentinel/chat-requirements") return json({ token: "requirements-test-token", proofofwork: { required: false } });
    if (url.pathname === "/backend-api/f/conversation/prepare") return json({ conduit_token: "conduit-test-token" });
    if (url.pathname === "/backend-api/f/conversation") return stream(event(message("file-service://file-generated")));
    if (url.pathname === "/backend-api/conversation/conversation-1") return json({ mapping: { generated: { message: message("sediment://generated-asset").message } } });
    if (url.pathname.endsWith("/download")) return json({ download_url: "https://files.oaiusercontent.com/generated.png?sig=test-signature" });
    if (url.hostname === "files.oaiusercontent.com") return new Response(png, { headers: { "content-type": "image/png" } });
    assert.fail(`unexpected request ${url.origin}${url.pathname}`);
  };
  const client = createWebImageClient({ fetcher, pollMs: 0, pollAttempts: 2, wait: async (_milliseconds, signal) => signal?.throwIfAborted() });
  return { client, calls };
}

test("browser web sessions preserve cookie scope, chunked sessions, device identity and user agent", () => {
  const credentials = { webSession: normalizeWebSession(browserSession()) };
  assert.equal(renewableWebSession(credentials), true);
  const auth = webSessionHeaders(credentials, "/api/auth/session");
  assert.equal(auth.get("User-Agent"), "Test browser/1.0");
  assert.equal(auth.get("OAI-Device-Id"), "original-device");
  assert.equal(auth.get("Cookie"), "__Secure-next-auth.session-token.0=session-first; __Secure-next-auth.session-token.1=session-second; oai-did=original-device");
  assert.ok(webSessionHeaders(credentials, "/backend-api/conversation/init").get("Cookie").startsWith("scoped=scoped-value;"));
  assert.equal(webSessionHeaders(credentials, "/backend-api/conversations").get("Cookie").includes("scoped="), false);
  assert.equal(webSessionHeaders({ sessionToken: "session-only" }, "/backend-api/me").has("Cookie"), false);
});

test("browser session import rejects foreign domains, duplicate cookies, header injection and oversized context", () => {
  for (const session of [
    { ...browserSession(), userAgent: "bad\r\nAuthorization: secret" },
    { ...browserSession(), cookies: [{ ...browserSession().cookies[0], domain: "chatgpt.com.evil.example" }] },
    { ...browserSession(), cookies: [{ ...browserSession().cookies[0], value: "bad; extra=secret" }] },
    { ...browserSession(), cookies: [{ ...browserSession().cookies[0], value: "bad\nvalue" }] },
    { ...browserSession(), cookies: [browserSession().cookies[0], browserSession().cookies[0]] },
    { ...browserSession(), cookies: [{ ...browserSession().cookies[0], value: "x".repeat(32769) }] },
  ]) assert.throws(() => normalizeWebSession(session), /网页浏览器会话格式无效/);
  assert.equal(renewableWebSession({ webSession: "invalid-json" }), false);
  assert.equal(renewableWebSession({ webSession: normalizeWebSession({ ...browserSession(), cookies: [browserSession().cookies[4]] }) }), false);
});

test("cookie-only and renewable expired web credentials are eligible only for web drawing", () => {
  for (const credentials of [{ sessionToken: "session-only" }, { webSession: normalizeWebSession(browserSession()) },
    { sessionToken: "session-only", webAccessToken: "old-token", webExpiresAt: "2000-01-01T00:00:00Z" }]) {
    const account = { email: row.email, credentials };
    assert.equal(webEligibility(account, Date.now()), "eligible");
    assert.equal(accountEligibility(account, Date.now()), "web-session-only");
  }
});

test("web drawing renews a browser session with cookie-only auth and retains browser context through download", async () => {
  const account = { email: row.email, credentials: { webSession: normalizeWebSession(browserSession()) } };
  const { client, calls } = fixture({ "/api/auth/session": options => {
    assert.equal(options.headers.has("Authorization"), false);
    assert.equal(options.headers.get("User-Agent"), "Test browser/1.0");
    assert.ok(options.headers.get("Cookie").includes("session-token.1=session-second"));
    return json({ accessToken: "renewed-web-token", user: { email: row.email }, expires: "2099-01-01T00:00:00Z" });
  } });
  const capability = await client.discover(account);
  await client.generate(account, capability, { prompt: "A triangle" });
  assert.equal(calls.filter(call => call.url.pathname === "/api/auth/session").length, 1);
  for (const call of calls.filter(call => call.url.origin === "https://chatgpt.com" && call.url.pathname !== "/api/auth/session")) {
    assert.equal(call.headers.get("Authorization"), "Bearer renewed-web-token");
    assert.equal(call.headers.get("User-Agent"), "Test browser/1.0");
    assert.equal(call.headers.get("OAI-Device-Id"), "original-device");
    assert.equal(call.headers.get("Cookie").includes("expired="), false);
  }
  assert.deepEqual(Object.keys(account.credentials), ["webSession"]);
  const download = calls.find(call => call.url.origin !== "https://chatgpt.com");
  assert.ok(download);
  for (const name of ["Authorization", "Cookie", "OAI-Device-Id", "User-Agent"]) assert.equal(download.headers.has(name), false);
});

test("web generation permits account failover only before submission is accepted", async () => {
  const preflight = fixture({ "/backend-api/sentinel/chat-requirements": () => new Response(null, { status: 429 }) });
  await assert.rejects(preflight.client.generate(row, { model: "web-default" }, { prompt: "Synthetic picture" }),
    error => error.code === "web_image_rate_limited" && error.safeToFailover === true);
  assert.equal(preflight.calls.some(call => call.url.pathname === "/backend-api/f/conversation"), false);
  const polling = fixture({
    "/backend-api/f/conversation": () => stream(event(message())),
    "/backend-api/conversation/conversation-1": () => new Response(null, { status: 429 }),
  });
  await assert.rejects(polling.client.generate(row, { model: "web-default" }, { prompt: "Synthetic picture" }),
    error => error.code === "web_image_rate_limited" && error.safeToFailover !== true);
  assert.equal(polling.calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
});

for (const challenge of ["json", "cloudflare"]) test(`${challenge} verification on a generation server error never permits failover`, async () => {
  for (const status of [403, 500, 503, 504]) {
    const { client, calls } = fixture({ "/backend-api/f/conversation": () => challenge === "json" ?
      Response.json({ error: "verification_required" }, { status }) :
      new Response("challenge", { status, headers: { "cf-mitigated": "challenge" } }) });
    await assert.rejects(client.generate(row, { model: "web-default" }, { prompt: "Synthetic picture" }),
      error => error.code === "web_verification_required" && error.safeToFailover === (status === 403) &&
        (status === 403 || error.upstreamStatus === status));
    const before = calls.length;
    await assert.rejects(client.generate(row, { model: "web-default" }, { prompt: "Synthetic picture" }),
      { code: "web_verification_required" });
    assert.equal(calls.length, before);
    assert.equal(calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
  }
});

test("explicit web refresh discards temporary session tokens without changing imported browser state", async () => {
  let exchanges = 0;
  const { client, calls } = fixture({ "/api/auth/session": () => {
    exchanges++;
    return json({ accessToken: `renewed-${exchanges}`, user: { email: row.email } });
  } });
  const account = { email: row.email, credentials: { webSession: normalizeWebSession(browserSession()) } };
  await client.discover(account);
  await client.discover(account);
  assert.equal(exchanges, 1);
  client.resetVerification();
  await client.discover(account);
  assert.equal(exchanges, 2);
  const identities = calls.filter(call => call.url.pathname === "/backend-api/me");
  assert.equal(identities[2].headers.get("Authorization"), "Bearer renewed-2");
  for (const call of identities) assert.equal(call.headers.get("OAI-Device-Id"), "original-device");
});

test("web renewal rejects expired, absent and mismatched session identities before sending a bearer token", async () => {
  for (const [value, code] of [[{}, "web_session_required"],
    [{ accessToken: "renewed", user: { email: row.email }, expires: "2000-01-01T00:00:00Z" }, "web_session_required"],
    [{ accessToken: "renewed", user: { email: "different@example.com" } }, "web_identity_mismatch"]]) {
    const { client, calls } = fixture({ "/api/auth/session": () => json(value) });
    await assert.rejects(client.discover({ email: row.email, credentials: { sessionToken: "session-only" } }), { code });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.has("Authorization"), false);
  }
});

test("a rejected web access token renews only at identity discovery and verification still pauses submission", async () => {
  const { client, calls } = fixture({
    "/api/auth/session": () => json({ accessToken: "renewed", user: { email: row.email } }),
    "/backend-api/me": options => options.headers.get("Authorization") === "Bearer renewed" ? json({ email: row.email }) : new Response("Expired", { status: 401 }),
    "/backend-api/sentinel/chat-requirements": () => json({ token: "requirements", turnstile: { required: true } }),
  });
  const account = { ...row, credentials: { ...row.credentials, sessionToken: "session-only" } };
  const capability = await client.discover(account);
  await assert.rejects(client.generate(account, capability, { prompt: "A triangle" }), { code: "web_verification_required" });
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/me").length, 2);
  assert.equal(calls.filter(call => call.url.pathname === "/api/auth/session").length, 1);
  assert.equal(calls.some(call => call.url.pathname.includes("/f/conversation")), false);
});

test("web capability uses actual model and image feature information", () => {
  assert.deepEqual(webImageCapability({ default_model_slug: "actual", models: [{ slug: "actual" }] },
    { limits_progress: [{ feature_name: "image_gen", remaining: 0 }] }), { model: "auto" });
  assert.deepEqual(webImageCapability({ models: [{ slug: "image-enabled", capabilities: { image_gen: true } }] }, {}), { model: "auto" });
  for (const models of [{ models: [{ slug: "arbitrary-chat" }] }, { default_model_slug: "missing", models: [] }]) {
    assert.throws(() => webImageCapability(models, {}), { code: "web_image_capability_unavailable" });
    assert.deepEqual(webImageCapability(models, { limits_progress: [{ feature_name: "image_gen" }] }), { model: "auto" });
  }
});

test("web generation uses its session, conduit, official model and image download, never Codex", async () => {
  const { client, calls } = fixture();
  const capability = await client.discover(row);
  const response = await client.generate(row, capability, { prompt: "A green triangle", size: "1024x1536" });
  assert.equal((await response.json()).data[0].b64_json, png.toString("base64"));
  assert.equal(calls.some(call => call.url.pathname.includes("codex")), false);
  const submitted = calls.find(call => call.url.pathname === "/backend-api/f/conversation");
  const body = JSON.parse(submitted.body);
  assert.equal(body.model, "auto");
  assert.match(body.messages[0].content.parts[0], /green triangle/);
  assert.match(body.messages[0].content.parts[0], /1024x1536/);
  assert.deepEqual(body.system_hints, ["picture_v2"]);
  assert.equal(submitted.headers.get("authorization"), "Bearer web-test-session");
  assert.equal(submitted.headers.get("x-conduit-token"), "conduit-test-token");
  assert.equal(submitted.headers.get("openai-sentinel-chat-requirements-token"), "requirements-test-token");
  assert.equal(calls.at(-1).headers.get("authorization"), null);
  assert.equal(calls.at(-1).headers.get("chatgpt-account-id"), null);
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
});

test("web generation waits for a conversation image and resolves sediment attachments", async () => {
  const { client, calls } = fixture({ "/backend-api/f/conversation": () => stream(event(message())) });
  await client.generate(row, { model: "actual" }, { prompt: "A triangle" });
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/conversation/conversation-1").length, 1);
  assert.ok(calls.some(call => call.url.pathname === "/backend-api/conversation/conversation-1/attachment/generated-asset/download"));
});

test("web events handle v1 patches without downloading incomplete asset pointers", () => {
  const original = message("file-service://file-");
  const found = parseWebImageEvents(event({ v: original }) + event({ p: "/message/content/parts/0/asset_pointer", o: "append", v: "complete" }));
  assert.equal(found.conversationId, "conversation-1");
  assert.deepEqual([...found.images.values()], [{ kind: "file-service", id: "file-complete" }]);
  assert.throws(() => parseWebImageEvents(event({ v: original }) + event({ p: "/__proto__/polluted", v: true })), { code: "invalid_web_image_response" });
  assert.equal({}.polluted, undefined);
  assert.equal(parseWebImageEvents(event({ message: { content: { parts: ["file-service://file-fake"] } } })).images.size, 0);
});

test("web events reject malformed JSON and report refusals rather than success", () => {
  assert.throws(() => parseWebImageEvents("data: not JSON\n\n"), { code: "invalid_web_image_response" });
  assert.throws(() => parseWebImageEvents(event({ error: { code: "rate_limit_exceeded" } })), { code: "web_image_rate_limited" });
  assert.throws(() => parseWebImageEvents(event({ error: { code: "safety_policy" } })), { code: "web_image_refused" });
});

test("web verification pauses this session and a new session can be checked", async () => {
  let challenge = true;
  const { client, calls } = fixture({ "/backend-api/me": () => challenge ? new Response("verify", { status: 403,
    headers: { "cf-mitigated": "challenge", "content-type": "text/html" } }) : json({ email: row.email }) });
  await assert.rejects(client.discover(row), { code: "web_verification_required", status: 403 });
  const count = calls.length;
  await assert.rejects(client.discover(row), error => error.code === "web_verification_required" && !error.message.includes("缺少 Codex"));
  assert.equal(calls.length, count);
  challenge = false;
  assert.deepEqual(await client.discover({ ...row, credentials: { ...row.credentials, webAccessToken: "new-web-session" } }), { model: "auto" });
});

test("web security challenges pause without solving or submitting a conversation", async () => {
  for (const requirement of ["proofofwork", "turnstile", "arkose"]) {
    const { client, calls } = fixture({ "/backend-api/sentinel/chat-requirements": () => json({ token: "unused", [requirement]: { required: true } }) });
    await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "web_verification_required" });
    assert.equal(calls.some(call => call.url.pathname === "/backend-api/f/conversation"), false);
    await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "web_verification_required" });
    assert.equal(calls.length, 1);
  }
});

test("web identity mismatch and session expiry never request Codex authorization", async () => {
  const mismatch = fixture({ "/backend-api/me": () => json({ email: "someone-else@example.com" }) });
  await assert.rejects(mismatch.client.discover(row), { code: "web_identity_mismatch" });
  assert.equal(mismatch.calls.length, 1);
  const expired = fixture({ "/backend-api/me": () => json({ error: "expired" }) });
  await assert.rejects(expired.client.discover(row), { code: "web_image_failed" });
  const unauthorized = fixture({ "/backend-api/me": () => new Response("secret upstream message", { status: 401 }) });
  await assert.rejects(unauthorized.client.discover(row), error => error.code === "web_session_required" && !error.message.includes("secret upstream"));
});

test("HTML errors retain HTTP meaning and do not permanently pause the session", async () => {
  for (const [status, code] of [[401, "web_session_required"], [429, "web_image_rate_limited"],
    [403, "web_image_unavailable"], [502, "web_image_unavailable"], [200, "invalid_web_image_response"]]) {
    let failed = true;
    const { client, calls } = fixture({ "/backend-api/me": () => failed ?
      new Response("<html><script>loadCaptcha()</script>Upstream unavailable</html>",
        { status, headers: { "content-type": "text/html" } }) : json({ email: row.email }) });
    await assert.rejects(client.discover(row), { code });
    failed = false;
    assert.deepEqual(await client.discover(row), { model: "auto" });
    assert.equal(calls.filter(call => call.url.pathname === "/backend-api/me").length, 2);
  }
});

test("an explicit recheck retains the device and revalidates the same session without bypassing challenges", async () => {
  let required = true;
  const { client, calls } = fixture({ "/backend-api/sentinel/chat-requirements": () =>
    json({ token: "test-sentinel", turnstile: { required }, proofofwork: { required } }) });
  const generate = () => client.generate(row, { model: "actual" }, { prompt: "A triangle" });
  const isChallenge = error => error.code === "web_verification_required" &&
    error.message.includes("Turnstile") && error.message.includes("浏览器安全检查") &&
    error.message.includes("重新接入并检查模型") && !error.message.includes("test-sentinel");
  await assert.rejects(generate(), isChallenge);
  await assert.rejects(generate(), isChallenge);
  assert.equal(calls.length, 1);
  client.resetVerification();
  await assert.rejects(generate(), isChallenge);
  assert.equal(calls.length, 2);
  assert.equal(calls.some(call => call.url.pathname.includes("/f/conversation")), false);
  required = false;
  client.resetVerification();
  assert.equal((await generate()).ok, true);
  assert.equal(new Set(calls.filter(call => call.url.pathname.endsWith("chat-requirements"))
    .map(call => call.headers.get("oai-device-id"))).size, 1);
});

test("malformed security requirements do not submit a conversation", async () => {
  for (const turnstile of [true, "false", {}, { required: "false" }]) {
    const { client, calls } = fixture({ "/backend-api/sentinel/chat-requirements": () => json({ token: "test-sentinel", turnstile }) });
    await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "invalid_web_image_response" });
    assert.equal(calls.length, 1);
  }
});

test("web image polling is bounded and does not regenerate on timeout", async () => {
  const { client, calls } = fixture({ "/backend-api/f/conversation": () => stream(event(message())),
    "/backend-api/conversation/conversation-1": () => json({ mapping: {} }) });
  await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "web_image_timeout" });
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
  assert.equal(calls.filter(call => call.url.pathname === "/backend-api/conversation/conversation-1").length, 2);
});

test("web downloads reject foreign destinations and redirects without leaking session headers", async () => {
  for (const url of ["https://evil.example/image", "http://files.oaiusercontent.com/image", "https://user:pass@chatgpt.com/image", "https://chatgpt.com:444/image"]) {
    const { client, calls } = fixture({ "/backend-api/files/file-generated/download": () => json({ download_url: url }) });
    await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "invalid_web_image_response" });
    assert.equal(calls.some(call => call.url.href === url), false);
  }
  const { client, calls } = fixture({ "/generated.png": () => new Response(null, { status: 302, headers: { location: "https://evil.example/image" } }) });
  await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "invalid_web_image_response" });
  assert.equal(calls.at(-1).headers.get("authorization"), null);
  assert.equal(calls.some(call => call.url.hostname === "evil.example"), false);
});

test("web abort stops requests and releases a stalled event stream", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const { client } = fixture({ "/backend-api/f/conversation": () => new Response(new ReadableStream({
    start() { setImmediate(() => controller.abort(new Error("cancelled by caller"))); }, cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } }) });
  await assert.rejects(client.generate(row, { model: "actual" }, { prompt: "A triangle" }, controller.signal), /cancelled by caller/);
  assert.equal(cancelled, true);
});

test("web rate limits and failed downloads are sanitized and never retried", async () => {
  const limited = fixture({ "/backend-api/f/conversation": () => new Response("secret session contents", { status: 429 }) });
  await assert.rejects(limited.client.generate(row, { model: "actual" }, { prompt: "A triangle" }), error =>
    error.code === "web_image_rate_limited" && !error.message.includes("secret session"));
  assert.equal(limited.calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
  const failed = fixture({ "/generated.png": () => new Response("not an image", { status: 503 }) });
  await assert.rejects(failed.client.generate(row, { model: "actual" }, { prompt: "A triangle" }), { code: "web_image_download_failed" });
  assert.equal(failed.calls.filter(call => call.url.pathname === "/backend-api/f/conversation").length, 1);
});
