import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startGuiServer } from "../lib/gui-service.mjs";
import { createLifecycle } from "../lib/service-lifecycle.mjs";

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-host-"));
  const cleanup = [];
  context.after(async () => {
    await Promise.all(cleanup.map(close => close()));
    await rm(root, { recursive: true, force: true });
  });
  async function reserve(port = 0) {
    const server = createServer(socket => socket.end());
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const close = () => server.listening && new Promise(resolve => server.close(resolve));
    cleanup.push(close);
    return { port: server.address().port, close };
  }
  function controller(options = {}) {
    const lifecycle = createLifecycle({ root, retryMs: 250, ...options });
    cleanup.push(lifecycle.stop);
    return lifecycle;
  }
  async function host(port, expected = "ready") {
    const source = `
      import { createInterface } from "node:readline";
      import { GPTFreeManagerPlugin, GPTFreePoolPlugin } from ${JSON.stringify(new URL("../index.mjs", import.meta.url).href)};
      const input = createInterface({ input: process.stdin });
      input.on("line", async line => {
        try {
          await GPTFreeManagerPlugin({}, { port: Number(line) });
          const hooks = await GPTFreePoolPlugin();
          if (hooks.auth?.provider !== "gptfree-manager-pool") throw new Error("provider missing");
          console.log("ready");
        } catch (error) {
          console.log(error.code || error.message);
        }
      });
    `;
    const child = spawn(process.env.TEST_HOST_RUNTIME || process.execPath, ["--input-type=module", "-e", source], {
      env: { ...process.env, MAGPIE_GPTFREE_HOME: root }, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    });
    const output = createInterface({ input: child.stdout });
    const exited = once(child, "exit");
    const close = async () => {
      child.stdin.end();
      await exited;
    };
    cleanup.push(close);
    const start = async target => {
      const result = once(output, "line", { signal: AbortSignal.timeout(8000) });
      child.stdin.write(`${target}\n`);
      return (await result)[0];
    };
    assert.equal(await start(port), expected);
    return { child, start, close };
  }
  return { root, reserve, controller, host };
}

const base = port => `http://127.0.0.1:${port}`;
async function pageKey(port) {
  const response = await fetch(base(port) + "/gptfree-manager-v2");
  return (await response.text()).match(/name="page-key" content="([a-f0-9]{64})"/)[1];
}
async function status(port, key) {
  const response = await fetch(base(port) + "/api/accounts", { headers: { "X-GPTFree-Session": key } });
  await response.arrayBuffer();
  return response.status;
}

test("a failed port change preserves sessions; cancelled starts do not reclaim a freed port", async context => {
  const { controller, reserve } = await fixture(context);
  const original = await reserve();
  const busy = await reserve();
  const manager = controller();
  await original.close();
  await Promise.all([manager.start(original.port), manager.start(original.port)]);
  const key = await pageKey(original.port);
  await assert.rejects(manager.start(busy.port), { code: "EADDRINUSE" });
  assert.equal(await status(original.port, key), 200);
  const cancelled = assert.rejects(manager.start(busy.port), { name: "AbortError" });
  await delay(70);
  await manager.start(original.port);
  await cancelled;
  await busy.close();
  await delay(300);
  await reserve(busy.port);
  assert.equal(await status(original.port, key), 200);
});

test("reloading a module in one shared host replaces its server and retires old hooks", async context => {
  const { reserve, controller } = await fixture(context);
  const original = await reserve();
  const other = await reserve();
  const manager = controller({ retryMs: 2000 });
  const first = {};
  const second = {};
  await original.close();
  await manager.start(original.port, first);
  const key = await pageKey(original.port);
  await manager.start(original.port, second);
  assert.equal(await status(original.port, key), 401);
  await assert.rejects(manager.start(original.port, first), /停用/);
  await other.close();
  await manager.start(other.port, second);
  await reserve(original.port);
  assert.ok(await pageKey(other.port));
  assert.equal(manager.stop(), manager.stop());
  await manager.stop();
  await reserve(other.port);
  await assert.rejects(manager.start(original.port, second), /停用/);
});

test("new host replaces an older listener without exiting its host or accepting old sessions", async context => {
  const { root, reserve, host, controller } = await fixture(context);
  const first = await reserve();
  const second = await reserve();
  await first.close();
  const old = await host(first.port);
  const key = await pageKey(first.port);
  const current = await host(first.port);
  assert.equal(old.child.exitCode, null);
  assert.equal(await status(first.port, key), 401);
  assert.equal(await old.start(first.port), "ready");
  const nextKey = await pageKey(first.port);
  assert.equal(await status(first.port, nextKey), 200);
  const failedUpdate = controller({ parent: process.pid, retryMs: 200 });
  await assert.rejects(failedUpdate.start(second.port), /接管/);
  assert.equal(await status(first.port, nextKey), 200);
  await second.close();
  const latest = await host(second.port);
  const released = await startGuiServer({ port: first.port, root, retryMs: 2500 });
  await released.close();
  assert.equal(current.child.exitCode, null);
  assert.equal(await status(second.port, await pageKey(second.port)), 200);
  await latest.close();
  await reserve(second.port);
  assert.deepEqual(await readdir(join(root, ".manager-hosts")), []);
});

test("a blocked GUI leaves the provider registered and the previous listener and sessions intact", async context => {
  const { reserve, host } = await fixture(context);
  const first = await reserve();
  const busy = await reserve();
  await first.close();
  const original = await host(first.port);
  const key = await pageKey(first.port);
  await host(busy.port);
  assert.equal(await status(first.port, key), 200);
  assert.equal(await original.start(first.port), "ready");
  await busy.close();
  await delay(550);
  await reserve(busy.port);
});

test("startup clears only superseded markers in the same scope", async context => {
  const { root, reserve, controller } = await fixture(context);
  const directory = join(root, ".manager-hosts");
  const previous = "1000000000000000-0000000123-37991.active";
  const unrelated = [`${process.pid + 1}-${previous}`, "custom.txt"];
  await mkdir(directory);
  for (const name of [...unrelated, `${process.pid}-${previous}`]) await writeFile(join(directory, name), "");
  const manager = controller({ parent: process.pid });
  const first = await reserve();
  await first.close();
  await manager.start(first.port);
  await manager.stop();
  assert.deepEqual((await readdir(directory)).sort(), unrelated.sort());
});

test("a separate host scope and a standalone server never participate in takeover", async context => {
  const { root, reserve, controller } = await fixture(context);
  const first = await reserve();
  const standalone = await startGuiServer({ port: 0, root });
  context.after(() => standalone.close());
  const manager = controller();
  await first.close();
  await manager.start(first.port);
  const key = await pageKey(first.port);
  const separate = controller({ parent: process.ppid + 1, retryMs: 750 });
  await assert.rejects(separate.start(first.port), { code: "EADDRINUSE" });
  await assert.rejects(manager.start(standalone.port), { code: "EADDRINUSE" });
  assert.equal(await status(first.port, key), 200);
  assert.ok(await pageKey(standalone.port));
});

test("incomplete requests cannot hold shutdown open indefinitely", { timeout: 4000 }, async context => {
  const { root, reserve } = await fixture(context);
  const service = await startGuiServer({ port: 0, root });
  const socket = connect(service.port, "127.0.0.1");
  context.after(() => { socket.destroy(); return service.close(); });
  await once(socket, "connect");
  socket.write("GET /ui HTTP/1.1\r\n");
  await delay(50);
  await service.close();
  await reserve(service.port);
});
