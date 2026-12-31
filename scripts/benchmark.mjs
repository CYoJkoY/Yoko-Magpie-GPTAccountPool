import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const baselineIndex = process.argv.indexOf("--baseline");
const directories = baselineIndex < 0 ? [resolve(".")] : [resolve(process.argv[baselineIndex + 1]), resolve(".")];
const iterations = Number(process.env.BENCH_ITERATIONS || 200);
if (!Number.isSafeInteger(iterations) || iterations < 20 || iterations > 10000) throw new Error("BENCH_ITERATIONS must be 20–10000");
const root = await mkdtemp(join(tmpdir(), "gptfree-benchmark-"));
const quotaCheckedAt = new Date().toISOString();

async function fixture(size, variant) {
  const directory = join(root, `${size}-${variant}`);
  await mkdir(directory);
  const rows = Array.from({ length: size }, (_, index) => ({
    email: `account${index}@example.invalid`, group: index % 2 ? "normal" : "burner",
    addedAt: "2026-01-01T00:00:00.000Z", meta: { tags: ["测试", `组${index % 12}`], note: "仅用于合成性能测试" },
  }));
  const accounts = Object.fromEntries(rows.map((row, index) => [
    "s" + createHash("sha256").update(row.email).digest("hex").slice(0, 10),
    { imageQuota: index % 10, successCalls: index % 100, failCalls: index % 5, quotaCheckedAt },
  ]));
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()]);
  await writeFile(join(directory, "manager.key"), key);
  await writeFile(join(directory, "manager.enc.json"), JSON.stringify({ version: 1, iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") }));
  await writeFile(join(directory, "pool-stats.json"), JSON.stringify({ version: 1, accounts }));
  return directory;
}

async function measure(operation, samples = iterations) {
  for (let index = 0; index < 10; index++) await operation();
  const times = [];
  for (let index = 0; index < samples; index++) {
    const start = performance.now();
    await operation();
    times.push(performance.now() - start);
  }
  times.sort((first, second) => first - second);
  return { p50: times[Math.floor(samples * 0.5)], p95: times[Math.floor(samples * 0.95)] };
}

const report = { node: process.version, platform: process.platform, cpu: cpus()[0]?.model, iterations, results: [] };
try {
  for (const size of [100, 1000]) {
    let expected;
    for (const repository of directories) {
      const directory = await fixture(size, directories.indexOf(repository));
      const { createManager } = await import(pathToFileURL(join(repository, "lib/manager.mjs")));
      const { startGuiServer } = await import(pathToFileURL(join(repository, "lib/gui-service.mjs")));
      const manager = createManager(directory);
      const start = performance.now();
      const snapshot = await manager.snapshot();
      const coldMs = performance.now() - start;
      const comparable = snapshot.accounts.map(({ id, quotaState, textSuccessCalls, textFailCalls, textLastUsedAt, restoreAt, limitedUntil, cooldownUntil, ...row }) => row);
      if (expected) assert.deepEqual(comparable, expected);
      else expected = comparable;
      assert.equal(snapshot.accounts.length, size);
      const result = { size, repository, coldMs, snapshot: await measure(() => manager.snapshot()) };
      const service = await startGuiServer({ root: directory, port: 0 });
      try {
        const base = `http://127.0.0.1:${service.port}`;
        const page = await (await fetch(base + "/ui")).text();
        const headers = { "X-GPTFree-Session": page.match(/name="page-key" content="([a-f0-9]{64})"/)[1] };
        result.http = await measure(async () => {
          const response = await fetch(base + "/api/accounts", { headers });
          assert.equal(response.status, 200);
          assert.equal((await response.json()).accounts.length, size);
        }, Math.min(iterations, 100));
        const { snapshotId } = await (await fetch(base + "/api/accounts", { headers })).json();
        if (snapshotId) {
          result.unchangedHttp = await measure(async () => {
            const response = await fetch(`${base}/api/accounts?since=${snapshotId}`, { headers });
            assert.equal(response.status, 204);
            assert.equal(await response.text(), "");
          }, Math.min(iterations, 100));
        }
      } finally {
        await service.close();
      }
      const mutationTimes = [];
      for (let index = 0; index < 20; index++) {
        const current = await manager.snapshot();
        const ids = current.accounts.slice(0, Math.min(size, 500)).map(row => row.id);
        const start = performance.now();
        await manager.apply({ action: "group", revision: current.revision, ids, group: index % 2 ? "normal" : "burner" });
        mutationTimes.push(performance.now() - start);
      }
      mutationTimes.sort((first, second) => first - second);
      result.mutation = { p50: mutationTimes[10], p95: mutationTimes[19] };
      report.results.push(result);
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
