import { watch } from "node:fs";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startGuiServer } from "./gui-service.mjs";

function hostMarkers(root, parent) {
  const directory = join(root, ".manager-hosts");
  const prefix = `${parent}-`;
  const generation = `${Math.trunc(performance.timeOrigin * 1000)}-${String(process.pid).padStart(10, "0")}`;
  const file = (port, state) => join(directory, `${prefix}${generation}-${port}.${state}`);

  async function discard(path) {
    try {
      await unlink(path);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("[GPTFree Manager] 无法清理服务标记。", error.code);
    }
  }

  async function inspect(port, obsolete) {
    const entries = await readdir(directory);
    let previous = false;
    for (const entry of entries) {
      if (!entry.startsWith(prefix)) continue;
      const match = /^(\d{16}-\d{10})-(\d{1,5})\.(active|waiting)$/.exec(entry.slice(prefix.length));
      if (!match || match[1] === generation) continue;
      const samePort = Number(match[2]) === port;
      if (match[1] > generation && (samePort || match[3] === "active")) return "superseded";
      if (match[1] < generation) {
        obsolete?.push(join(directory, entry));
        if (samePort && match[3] === "active") previous = true;
      }
    }
    return previous ? "previous" : "free";
  }

  return {
    prepare: () => mkdir(directory, { recursive: true, mode: 0o700 }),
    subscribe(notify) {
      const watcher = watch(directory, { persistent: false }, notify);
      watcher.once("error", () => {
        watcher.close();
        notify();
      });
      return watcher;
    },
    inspect,
    publish: (port, state) => writeFile(file(port, state), "", { flag: "wx", mode: 0o600 }),
    remove: (port, state) => discard(file(port, state)),
    discard,
  };
}

export function createLifecycle({ root, parent = process.ppid, retryMs = 5000 }) {
  const markers = parent > 1 ? hostMarkers(root, parent) : null;
  let active;
  let pending;
  let stopped;
  let timer;
  let watcher;
  const retired = new WeakSet();

  async function release(instance) {
    if (!instance) return;
    await instance.server.close();
    await markers?.remove(instance.server.port, "active");
  }

  function stop() {
    if (!stopped) {
      clearTimeout(timer);
      watcher?.close();
      pending?.controller.abort();
      stopped = Promise.all([pending?.task.catch(() => {}), release(active)]);
      active = undefined;
    }
    return stopped;
  }

  function schedule(wait) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(monitor, wait).unref();
  }

  async function monitor() {
    const instance = active;
    schedule(watcher ? 2000 : 500);
    try {
      if (instance && await markers.inspect(instance.server.port) === "superseded" && instance === active) return stop();
    } catch (error) {
      console.warn("[GPTFree Manager] 无法检查服务交接。", error.code);
      schedule(5000);
    }
  }

  async function replace(port, owner, launch, signal) {
    signal.throwIfAborted();
    if (active?.server.port === port && active.owner === owner) return;
    await markers?.prepare();
    const check = async obsolete => {
      const state = await markers?.inspect(port, obsolete);
      if (state === "superseded") throw new Error("已有更新的管理服务接管此宿主。");
      signal.throwIfAborted();
      return state;
    };
    await check();
    let waiting = false;
    let published = false;
    let server;
    try {
      server = await launch({ port, root, retryMs, signal, async onBusy() {
        const state = await check();
        if (active?.server.port === port) {
          const previous = active;
          retired.add(previous.owner);
          active = undefined;
          await release(previous);
        } else if (state === "previous" && !waiting) {
          await markers.publish(port, "waiting");
          waiting = true;
        }
      } });
      server.unref();
      await markers?.publish(port, "active");
      published = true;
      const obsolete = [];
      await check(obsolete);
      const previous = active;
      if (previous && previous.owner !== owner) retired.add(previous.owner);
      active = { server, owner };
      if (markers && !timer) {
        try {
          watcher = markers.subscribe(() => schedule(10));
        } catch {
          watcher = undefined;
        }
        schedule(0);
      }
      await release(previous);
      for (const path of obsolete) await markers.discard(path);
    } catch (error) {
      await server?.close();
      if (published) await markers?.remove(port, "active");
      throw error;
    } finally {
      if (waiting) await markers.remove(port, "waiting");
    }
  }

  function start(port, owner = start, launch = startGuiServer) {
    if (stopped || retired.has(owner)) return Promise.reject(new Error("此管理服务已停用，请重新加载插件。"));
    if (pending?.port === port && pending.owner === owner) return pending.task;
    pending?.controller.abort();
    const controller = new AbortController();
    const ready = pending?.task.catch(() => {}) ?? Promise.resolve();
    const task = ready.then(() => replace(port, owner, launch, controller.signal)).finally(() => {
      if (pending?.task === task) pending = undefined;
    });
    pending = { port, owner, controller, task };
    return task;
  }

  return { start, stop };
}
