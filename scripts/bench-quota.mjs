import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAccountMaintenance } from "../lib/account-maintenance.mjs";
import { createManager } from "../lib/manager.mjs";

const count = 20;
const latencyMs = 150;
const results = [];
for (const mode of ["serial-maintenance", "manual-quota"]) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-quota-bench-"));
  let worker, active = 0, peak = 0;
  try {
    const manager = createManager(root);
    await manager.apply({ action: "import", revision: (await manager.snapshot()).revision, group: "normal", emails:
      JSON.stringify(Array.from({ length: count }, (_, index) => ({ email: `quota-${index}@example.invalid`, credentials: { accessToken: "bench-access" } }))) });
    const client = { maintain: async () => {
      peak = Math.max(peak, ++active);
      await delay(latencyMs);
      active--;
      return { status: "healthy", imageQuota: 3 };
    } };
    worker = createAccountMaintenance(root, { client, quotaClient: client });
    await worker.saveSettings({ revision: (await worker.status()).revision, settings: { enabled: mode === "serial-maintenance", refreshTokens: false, invalidPolicy: "keep" } });
    const started = performance.now();
    if (mode === "manual-quota") await worker.checkQuota();
    else await worker.run(true);
    const elapsedMs = Math.round(performance.now() - started);
    const status = await worker.status();
    assert.equal(status.error, null);
    assert.equal(status.summary.quotaKnown, count);
    assert.equal(peak, mode === "manual-quota" ? 2 : 1);
    results.push({ mode, accounts: count, simulatedLatencyMs: latencyMs, elapsedMs, peakInFlight: peak });
  } finally {
    await worker?.close();
    await rm(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ simulated: true, results, speedup: Number((results[0].elapsedMs / results[1].elapsedMs).toFixed(2)) }, null, 2));
