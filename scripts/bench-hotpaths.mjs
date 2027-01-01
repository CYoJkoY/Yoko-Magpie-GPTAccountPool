import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const argument = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};
const workerIndex = process.argv.indexOf("--worker");

async function measure(repository, scenario, events) {
  const load = file => import(pathToFileURL(join(repository, "lib", file)));
  const { credentialExpiration } = await load("account-credentials.mjs");
  let operation, validate = async () => {}, root;
  let transactions;
  try {
    if (scenario.startsWith("expiry-")) {
      const credentials = scenario === "expiry-empty" ? [{}, { accessToken: "opaque" }] : [
        { accessToken: `header.${Buffer.from(JSON.stringify({ exp: 2e9 })).toString("base64url")}.signature` },
      ];
      const expected = scenario === "expiry-empty" ? Infinity : 2e12;
      for (let index = 0; index < 10000; index++) credentialExpiration(credentials[index % credentials.length]);
      operation = () => {
        let result;
        for (let index = 0; index < 100000; index++) result = credentialExpiration(credentials[index % credentials.length]);
        assert.equal(result, expected);
      };
    } else {
      const { changeVault, readVault } = await load("pool-vault.mjs");
      const { recordProviderUsage, readProviderStats, providerSlot } = await load("provider-stats.mjs");
      root = await mkdtemp(join(tmpdir(), "gptfree-hotpaths-"));
      const emails = Array.from({ length: scenario === "snapshot-build" ? 1000 : 100 }, (_, index) => `synthetic${index}@example.invalid`);
      const now = Date.parse("2027-01-01T00:00:00Z");
      await changeVault(root, (await readVault(root)).revision, rows => {
        rows.push(...emails.map(email => ({ email, group: "normal", addedAt: new Date(now).toISOString() })));
        return { changed: emails.length };
      });
      await recordProviderUsage(root, emails[0], true, now - 1);
      await rm(join(root, "provider-stats.json"));
      const count = scenario === "stats-serial" ? Math.min(events, 100) : events;
      if (scenario === "snapshot-build") {
        const { createManager } = await load("manager.mjs");
        await createManager(root).snapshot();
        operation = async () => {
          for (let index = 0; index < 10; index++) {
            const snapshot = await createManager(root).snapshot();
            assert.equal(snapshot.accounts.length, emails.length);
          }
        };
      } else {
        operation = async () => {
          if (scenario === "stats-serial") {
            for (let index = 0; index < count; index++) await recordProviderUsage(root, emails[index % emails.length], index % 2 === 0, now + index);
            transactions = count;
          } else {
            const operations = Array.from({ length: count }, (_, index) => recordProviderUsage(root, emails[index % emails.length], index % 2 === 0, now + index));
            transactions = new Set(operations).size;
            await Promise.all(operations);
          }
        };
        validate = async () => {
          const data = await readProviderStats(root);
          let total = 0;
          for (const [index, email] of emails.entries()) {
            const calls = index < count ? Math.floor((count - 1 - index) / emails.length) + 1 : 0;
            const actual = data.accounts[providerSlot(email)];
            if (!calls) { assert.equal(actual, undefined); continue; }
            assert.equal(actual.successCalls, index % 2 === 0 ? calls : 0);
            assert.equal(actual.failCalls, index % 2 === 0 ? 0 : calls);
            assert.equal(actual.lastUsedAt, new Date(now + index + (calls - 1) * emails.length).toISOString());
            total += actual.successCalls + actual.failCalls;
          }
          assert.equal(total, count);
        };
      }
    }
    global.gc();
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    await operation();
    const wallMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    global.gc();
    const memory = process.memoryUsage();
    const result = { wallMs, cpuMs: (cpu.user + cpu.system) / 1000,
      peakRssMiB: process.resourceUsage().maxRSS / 1024, retainedHeapMiB: memory.heapUsed / 1024 ** 2,
      transactions };
    await validate();
    return result;
  } finally {
    if (root) {
      assert.equal(dirname(root), resolve(tmpdir()));
      assert.ok(basename(root).startsWith("gptfree-hotpaths-"));
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (workerIndex >= 0) {
  const [repository, scenario, events] = process.argv.slice(workerIndex + 1);
  console.log(JSON.stringify(await measure(resolve(repository), scenario, Number(events))));
} else {
  const baseline = argument("--baseline");
  assert.ok(baseline, "Pass --baseline <unmodified-checkout> to compare equivalent workloads.");
  const events = Number(argument("--events", "1000"));
  const samples = Number(argument("--samples", "3"));
  assert.ok(Number.isSafeInteger(events) && events >= 1 && events <= 10000);
  assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 20);
  const sources = { baseline: resolve(baseline), optimized: resolve(".") };
  const scenarios = {};
  const median = values => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
  for (const scenario of ["expiry-empty", "expiry-jwt", "stats-burst", "stats-serial", "snapshot-build"]) {
    const trials = { baseline: [], optimized: [] };
    for (let sample = 0; sample < samples; sample++) {
      const order = sample % 2 ? ["optimized", "baseline"] : ["baseline", "optimized"];
      for (const label of order) {
        const child = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--worker", sources[label], scenario, String(events)],
          { encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024 });
        assert.equal(child.status, 0, child.stderr || child.error?.message);
        trials[label].push(JSON.parse(child.stdout));
      }
    }
    const metrics = ["wallMs", "cpuMs", "peakRssMiB", "retainedHeapMiB"];
    const summary = Object.fromEntries(Object.entries(trials).map(([label, entries]) => [label,
      Object.fromEntries(metrics.map(metric => [metric, median(entries.map(entry => entry[metric]))]))]));
    scenarios[scenario] = { ...summary, speedup: summary.baseline.wallMs / summary.optimized.wallMs, trials };
  }
  console.log(JSON.stringify({ node: process.version, platform: `${process.platform}/${process.arch}`, cpu: cpus()[0]?.model,
    events, samples, sources, scenarios }, null, 2));
}
