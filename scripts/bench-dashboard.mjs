import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const sourceIndex = process.argv.indexOf("--source");
if (sourceIndex >= 0 && !process.argv[sourceIndex + 1]) throw new Error("--source requires a repository path");
const repository = resolve(sourceIndex < 0 ? join(dirname(fileURLToPath(import.meta.url)), "..") : process.argv[sourceIndex + 1]);
const { createManager } = await import(pathToFileURL(join(repository, "lib/manager.mjs")));
const { startGuiServer } = await import(pathToFileURL(join(repository, "lib/gui-service.mjs")));
for (const accounts of [100, 500, 1000]) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-ui-bench-"));
  let browser, service;
  try {
  const manager = createManager(root);
  for (const domain of ["first", "second"]) {
    const emails = Array.from({ length: accounts / 2 }, (_, index) => `user${index}@${domain}.example.org`).join("\n");
    await manager.apply({ revision: (await manager.snapshot()).revision, action: "import", group: "normal", emails });
  }
  service = await startGuiServer({ port: 0, root });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${service.port}/ui`);
  await page.locator("#list article").first().waitFor();
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");
  await session.send("HeapProfiler.collectGarbage");
  const before = Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map(metric => [metric.name, metric.value]));
  const results = await page.evaluate(() => {
    const search = document.querySelector("#search");
    const queries = ["e", "ex", "exa", "exam", "example", "second", "first", "missing", ""];
    const times = [];
    for (let cycle = 0; cycle < 24; cycle++) {
      for (const query of queries) {
        search.value = query;
        const start = performance.now();
        search.dispatchEvent(new Event("input"));
        const rows = document.querySelectorAll("#list article");
        if (rows.length !== (query === "missing" ? 0 : 25)) throw new Error("Unexpected result count");
        if (query && rows.length && !rows[0].innerText.includes(query)) throw new Error("Stale rows");
        document.body.getBoundingClientRect();
        if (cycle >= 4) times.push(performance.now() - start);
      }
    }
    return times.sort((first, second) => first - second);
  });
  assert.equal(results.length, 180);
  const measured = Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map(metric => [metric.name, metric.value]));
  await session.send("HeapProfiler.collectGarbage");
  const retained = Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map(metric => [metric.name, metric.value]));
  const renderedRows = await page.locator("#list article").count();
  assert.equal(renderedRows, 25);
  console.log(JSON.stringify({ browser: browser.version(), accounts, samples: results.length, renderedRows,
    searchLayoutMs: { p50: results[90], p95: results[171] }, browserTaskMs: (measured.TaskDuration - before.TaskDuration) * 1000,
    retainedJsHeapMiB: retained.JSHeapUsedSize / 1024 ** 2, domNodes: retained.Nodes }));
  } finally {
    await browser?.close();
    await service?.close();
    if (dirname(root) !== resolve(tmpdir()) || !root.startsWith(join(tmpdir(), "gptfree-ui-bench-"))) throw new Error("Unsafe benchmark cleanup path");
    await rm(root, { recursive: true, force: true });
  }
}
