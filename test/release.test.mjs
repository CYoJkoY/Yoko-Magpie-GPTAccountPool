import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { latestReleaseNotes, validateRelease } from "../scripts/check-release.mjs";
import { buildReleasePackage, verifyReleasePackage } from "../scripts/release-package.mjs";

const release = { version: "1.15.0", changelog: "# Changelog\n\n## 1.15.0 — Provider improvements\n\nChanges.\n" };

test("current package and newest release notes agree", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  assert.doesNotThrow(() => validateRelease({ version, changelog }));
});

test("historical release ledger covers every source version and its first commit", {
  skip: execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() === "true",
}, async () => {
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const revisions = execFileSync("git", ["log", "--reverse", "--format=%H", "--", "package.json"], { encoding: "utf8" }).trim().split("\n");
  const firstCommitByVersion = new Map();
  for (const revision of revisions) {
    const historical = JSON.parse(execFileSync("git", ["show", `${revision}:package.json`], { encoding: "utf8" }));
    if (!firstCommitByVersion.has(historical.version)) firstCommitByVersion.set(historical.version, revision);
  }
  const ledger = new Map([...changelog.matchAll(/^\| (\d+\.\d+\.\d+) \| .*?\/commit\/([a-f0-9]{40})\)/gm)].map(match => [match[1], match[2]]));
  assert.deepEqual([...ledger.keys()].sort(), [...firstCommitByVersion.keys()].sort());
  for (const [version, revision] of firstCommitByVersion) {
    assert.equal(ledger.get(version), revision, `Wrong historical commit for ${version}`);
    assert.match(changelog, new RegExp(`^## ${version.replaceAll(".", "\\.")}(?:\\s|$)`, "m"));
  }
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

test("Release notes contain only the newest version's changelog section", async () => {
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const notes = latestReleaseNotes(changelog);
  assert.equal(notes.version, release.version);
  assert.ok(notes.notes.includes("## 1.15.0 —"));
  assert.ok(!notes.notes.includes("## 1.14.0 —"));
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

test("package scripts and file lists may change without modifying runtime metadata", () => {
  const baseManifest = { version: release.version, dependencies: { dependency: "1.0.0" }, scripts: {}, files: ["lib"] };
  const manifest = { ...baseManifest, scripts: { build: "node scripts/build.mjs" }, files: ["lib", "scripts/build.mjs"] };
  const metadata = { ...release, baseVersion: release.version, changedFiles: ["package.json"], manifest, baseManifest };
  assert.doesNotThrow(() => validateRelease(metadata));
  assert.throws(() => validateRelease({ ...metadata, manifest: { ...manifest, dependencies: { dependency: "2.0.0" } } }), /newer package version/);
});

test("release package verifies its embedded version, source and SHA-256", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-release-test-"));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  try {
    const linuxBuild = join(directory, "release-package-ubuntu-latest");
    const windowsBuild = join(directory, "release-package-windows-latest");
    const built = await buildReleasePackage(linuxBuild, sourceCommit);
    await buildReleasePackage(windowsBuild, sourceCommit);
    const verified = await verifyReleasePackage(directory, { expectedCommit: sourceCommit, crossPlatform: true });
    assert.equal(verified.archiveName, "magpie-gptfree-manager-1.15.0.tgz");
    assert.equal(verified.sha256, built.sha256);
    assert.equal(verified.sourceCommit, sourceCommit);
    const checksumPath = join(linuxBuild, "SHA256SUMS");
    await writeFile(checksumPath, "invalid checksum\n");
    await assert.rejects(verifyReleasePackage(directory, { expectedCommit: sourceCommit, crossPlatform: true }), /SHA-256 manifest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
