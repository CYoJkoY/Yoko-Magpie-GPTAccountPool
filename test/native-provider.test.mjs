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

const runtime = process.env.TEST_HOST_RUNTIME;
const hostPath = process.env.TEST_MAGPIE_HOST;

test("native Magpie host auto-connects the imported pool and performs model discovery and generation without manual auth", {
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
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (new Headers(init?.headers).get("authorization") !== "Bearer synthetic-access") throw new Error("Incorrect synthetic authorization");
  if (url.startsWith(${JSON.stringify(`${codexBase}/models?`)})) return Response.json({ models: [{ slug: "synthetic-codex", supported_in_api: false, visibility: "list", context_window: 128000, input_modalities: ["text"] }] });
  if (url === ${JSON.stringify(`${codexBase}/responses`)}) return new Response('data: {"type":"response.completed","response":{"id":"synthetic-response","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Synthetic native reply"}]}]}}\\n\\n', { headers: { "Content-Type": "text/event-stream" } });
  throw new Error("Unexpected external request blocked");
};
await import(${JSON.stringify(pathToFileURL(resolve(hostPath)).href)});
`, { flag: "wx" });
  child = spawn(runtime, [wrapper], { env: { ...process.env, MAGPIE_GPTFREE_HOME: root }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map();
  let sequence = 0;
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
  assert.equal(pool.signedIn, true);
  assert.match(pool.accountId, /1 个待验证账号$/);
  assert.equal(pool.single, true);
  assert.ok(pool.models.some(value => value.id === "synthetic-codex"));
  const loaded = (await rpc("load", { provider: providerID })).result;
  assert.equal(loaded.fetch, true);
  const reply = await rpc("fetch", { provider: providerID, model: "synthetic-codex", npm: "@ai-sdk/openai", url: `${codexBase}/responses`,
    method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.from(JSON.stringify({ model: "synthetic-codex", input: "Synthetic native request", stream: false })).toString("base64") });
  assert.equal(reply.events.find(event => event.event === "head").status, 200);
  const payload = reply.events.filter(event => event.event === "chunk").map(event => Buffer.from(event.data, "base64").toString("utf8")).join("");
  assert.equal(JSON.parse(payload).output[0].content[0].text, "Synthetic native reply");
});
