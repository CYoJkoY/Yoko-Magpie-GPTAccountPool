import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { codexBase, poolMarker, providerID } from "../lib/provider-config.mjs";
import { readVault } from "../lib/pool-vault.mjs";

const runtime = process.env.TEST_HOST_RUNTIME;
const hostPath = process.env.TEST_MAGPIE_HOST;

test("native Magpie host supports imports, official authorization, cancellation, errors, persisted reload and generation", {
  skip: !runtime || !hostPath, timeout: 30000,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "gptfree-native-connect-"));
  const blocker = createServer();
  let child, lines;
  context.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    lines?.close();
    await new Promise(resolveClose => blocker.close(resolveClose));
    await rm(root, { recursive: true, force: true });
  });
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const port = blocker.address().port;
  const wrapper = join(root, "mock-native.mjs");
  await writeFile(wrapper, `
let starts = 0;
const jwt = payload => 'synthetic.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.synthetic';
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === 'https://auth.openai.com/api/accounts/deviceauth/usercode') {
    if (++starts === 3) return new Response('synthetic-upstream-secret', { status: 404 });
    return Response.json({ device_auth_id: 'synthetic-device', user_code: 'ABCD-EFGH', interval: 1 });
  }
  if (url === 'https://auth.openai.com/api/accounts/deviceauth/token') return Response.json({ authorization_code: 'synthetic-code', code_verifier: 'a'.repeat(43) });
  if (url === 'https://auth.openai.com/oauth/token') return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-rotation', expires_in: 3600,
    id_token: jwt({ email: 'synthetic@example.org', email_verified: true, 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } }) });
  if (new Headers(init?.headers).get("authorization") !== "Bearer synthetic-access") throw new Error("Incorrect synthetic authorization");
  if (url.startsWith(${JSON.stringify(`${codexBase}/models?`)})) return Response.json({ models: [{ slug: "synthetic-codex", supported_in_api: false, visibility: "list", context_window: 128000, input_modalities: ["text"] }, { slug: "gpt-6-luna", visibility: "list", context_window: 128000, input_modalities: ["text", "image"] }] });
  if (url === ${JSON.stringify(`${codexBase}/responses`)}) return new Response('data: {"type":"response.completed","response":{"id":"synthetic-response","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Synthetic native reply"}]}]}}\\n\\n', { headers: { "Content-Type": "text/event-stream" } });
  throw new Error("Unexpected external request blocked");
};
await import(${JSON.stringify(pathToFileURL(resolve(hostPath)).href)});
`, { flag: "wx" });
  const waiting = new Map();
  let sequence = 0;
  function startHost() {
    child = spawn(runtime, [wrapper], { env: { ...process.env, MAGPIE_GPTFREE_HOME: root }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const item = waiting.get(message.id);
      if (!item) return;
      if (message.event) { item.events.push(message); return; }
      waiting.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(JSON.stringify(message.error)));
      else item.resolve({ result: message.result, events: item.events });
    });
    child.stderr.resume();
  }
  startHost();
  const rpc = (method, params) => new Promise((resolveRPC, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`Native host timed out: ${method}`));
    }, 15000);
    waiting.set(id, { resolve: resolveRPC, reject, events: [], timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const spec = "gptfree-native-fixture";
  const authPath = join(root, "plugin-auth.json");
  const parameters = { authPath, directory: resolve("."), plugins: [{ spec, target: resolve("."), path: true, options: { port } }] };
  const initialized = await rpc("init", parameters);
  assert.ok(initialized.result.plugins.length > 0);
  const unconnected = (await rpc("providers", {})).result.find(value => value.id === providerID);
  assert.ok(unconnected);
  assert.equal(unconnected.signedIn, false);
  await new Promise(resolveClose => blocker.close(resolveClose));
  await rpc("init", parameters);
  const base = `http://127.0.0.1:${port}`;
  const page = await (await fetch(`${base}/ui`)).text();
  const key = page.match(/name="page-key" content="([a-f0-9]{64})"/)[1];
  const imported = await fetch(`${base}/api/actions`, { method: "POST", headers: { "X-GPTFree-Session": key, "Content-Type": "application/json", origin: "null" },
    body: JSON.stringify({ action: "import", revision: "", group: "normal", emails: JSON.stringify([
      { email: "synthetic@example.org", credentials: { accessToken: "synthetic-access" } },
    ]) }) });
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).provider.state, "synced");
  const savedAuth = JSON.parse(await readFile(authPath, "utf8"));
  assert.ok(JSON.stringify(savedAuth).includes(poolMarker));
  assert.equal(JSON.stringify(savedAuth).includes("synthetic-access"), false);
  const providers = (await rpc("providers", {})).result;
  const pool = providers.find(value => value.id === providerID);
  assert.match(pool.icon, /^data:image\/svg\+xml;base64,/);
  assert.equal(pool.signedIn, true);
  assert.match(pool.accountId, /1 个已登记账号$/);
  assert.equal(pool.single, true);
  assert.ok(pool.models.some(value => value.id === "synthetic-codex"));
  const drawing = pool.models.find(value => value.id === "gpt-image-2");
  assert.ok(drawing);
  assert.deepEqual(drawing.outputs, ["image"]);
  assert.equal(drawing.outputsSaid, true);
  assert.equal(drawing.npm, "@ai-sdk/openai-compatible");
  const loaded = (await rpc("load", { provider: providerID })).result;
  assert.equal(loaded.fetch, true);
  const reply = await rpc("fetch", { provider: providerID, model: "synthetic-codex", npm: "@ai-sdk/openai", url: `${codexBase}/responses`,
    method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.from(JSON.stringify({ model: "synthetic-codex", input: "Synthetic native request", stream: false })).toString("base64") });
  assert.equal(reply.events.find(event => event.event === "head").status, 200);
  const payload = reply.events.filter(event => event.event === "chunk").map(event => Buffer.from(event.data, "base64").toString("utf8")).join("");
  assert.equal(JSON.parse(payload).output[0].content[0].text, "Synthetic native reply");

  const before = await readVault(root);
  const cancelled = (await rpc("authorize", { provider: providerID, method: 0, account: "new" })).result;
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.url, "https://auth.openai.com/codex/device");
  assert.equal(cancelled.method, "auto");
  assert.match(cancelled.instructions, /ABCD-EFGH/);
  await rpc("cancelAuthorization", { session: cancelled.session });
  await assert.rejects(rpc("callback", { session: cancelled.session }), /no such sign-in/);
  assert.equal((await readVault(root)).revision, before.revision);

  const authorization = (await rpc("authorize", { provider: providerID, method: 0, account: "new" })).result;
  assert.equal(authorization.ok, true);
  const completed = (await rpc("callback", { session: authorization.session })).result;
  assert.equal(completed.ok, true);
  const authorized = await readVault(root);
  assert.equal(authorized.rows.length, 1);
  assert.equal(authorized.rows[0].credentials.refreshToken, "synthetic-rotation");
  assert.equal(authorized.rows[0].credentials.accountId, "synthetic-account");
  const publicStorage = await readFile(authPath, "utf8");
  const ciphertext = await readFile(join(root, "manager.enc.json"), "utf8");
  const audit = await readFile(join(root, "account-audit.jsonl"), "utf8");
  for (const secret of ["synthetic-access", "synthetic-rotation", "ABCD-EFGH", "synthetic@example.org"]) {
    assert.equal(publicStorage.includes(secret), false);
    assert.equal(ciphertext.includes(secret), false);
    assert.equal(audit.includes(secret), false);
  }
  const denied = (await rpc("authorize", { provider: providerID, method: 0, account: "new" })).result;
  assert.equal(denied.ok, false);
  assert.match(denied.error, /设备码/);
  assert.equal(denied.error.includes("synthetic-upstream-secret"), false);
  assert.equal((await readVault(root)).revision, authorized.revision);

  const exited = once(child, "exit");
  child.kill();
  await exited;
  lines.close();
  startHost();
  await rpc("init", parameters);
  const restored = (await rpc("providers", {})).result.find(value => value.id === providerID);
  assert.equal(restored.signedIn, true);
  assert.ok(restored.models.some(value => value.id === "synthetic-codex"));
  assert.equal((await readVault(root)).revision, authorized.revision);
});
