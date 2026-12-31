import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManager } from "../lib/manager.mjs";
import { startGuiServer } from "../lib/gui-service.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = await mkdtemp(join(tmpdir(), "gptfree-ui-bench-"));
let browser, service;
try {
  const manager = createManager(root);
  for (const domain of ["first", "second"]) {
    const emails = Array.from({ length: 500 }, (_, index) => `user${index}@${domain}.example.org`).join("\n");
    await manager.apply({ revision: (await manager.snapshot()).revision, action: "import", group: "normal", emails });
  }
  service = await startGuiServer({ port: 0, root });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${service.port}/ui`);
  await page.locator("#list article").first().waitFor();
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
  console.log({ browser: browser.version(), samples: results.length, searchLayoutMs: { p50: results[90], p95: results[171] } });
} finally {
  await browser?.close();
  await service?.close();
  await rm(root, { recursive: true, force: true });
}
