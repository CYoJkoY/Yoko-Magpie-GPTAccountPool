import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { validateRelease } from "../scripts/check-release.mjs";

const release = { version: "1.15.0", changelog: "# Changelog\n\n## 1.15.0 — Provider improvements\n\nChanges.\n" };

test("current package and newest release notes agree", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  assert.doesNotThrow(() => validateRelease({ version, changelog }));
});

test("release metadata rejects missing or stale notes, prereleases and mismatched tags", () => {
  for (const overrides of [
    { changelog: "# Changelog" },
    { changelog: "## 1.14.0 — Old version" },
    { version: "1.15.0-beta.1" },
    { version: "01.15.0" },
    { tag: "v1.14.0" },
  ]) assert.throws(() => validateRelease({ ...release, ...overrides }));
  assert.doesNotThrow(() => validateRelease({ ...release, tag: "v1.15.0" }));
});

test("runtime changes require a version increase", () => {
  for (const path of ["index.mjs", "package.json", "lib/pool-provider.mjs", "gui/app.js", "python/transport.py"]) {
    assert.throws(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: [path] }), /newer package version/);
    assert.doesNotThrow(() => validateRelease({ ...release, baseVersion: "1.14.9", changedFiles: [path] }));
  }
});

test("documentation and test-only changes need no bump; numeric versions never go backwards", () => {
  assert.doesNotThrow(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: ["docs/releases.md", "test/release.test.mjs"] }));
  assert.doesNotThrow(() => validateRelease({ ...release, baseVersion: "1.9.99", changedFiles: ["lib/pool-provider.mjs"] }));
  assert.throws(() => validateRelease({ ...release, baseVersion: "2.0.0" }), /backwards/);
});
