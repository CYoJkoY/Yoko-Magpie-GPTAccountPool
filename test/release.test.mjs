import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { latestReleaseNotes, validateRelease } from "../scripts/check-release.mjs";
import { validatePackageContents, validateTrackedPackageFiles } from "../scripts/release-package.mjs";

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
  const historyBoundary = "e16f831d10f7ecf065e460160bc25d4891021086";
  const boundaryVersion = JSON.parse(execFileSync("git", ["show", `${historyBoundary}:package.json`], { encoding: "utf8" })).version;
  const revisions = execFileSync("git", ["log", historyBoundary, "--reverse", "--format=%H", "--", "package.json"], { encoding: "utf8" }).trim().split("\n");
  const firstCommitByVersion = new Map();
  for (const revision of revisions) {
    const historical = JSON.parse(execFileSync("git", ["show", `${revision}:package.json`], { encoding: "utf8" }));
    if (!firstCommitByVersion.has(historical.version)) firstCommitByVersion.set(historical.version, revision);
  }
  firstCommitByVersion.delete(boundaryVersion);
  for (const notes of [changelog, `## 1.15.1 — Future patch\n\nChanges.\n\n${changelog}`]) {
    const ledger = new Map([...notes.matchAll(/^\| (\d+\.\d+\.\d+) \| .*?\/commit\/([a-f0-9]{40})\)/gm)].map(match => [match[1], match[2]]));
    ledger.delete(boundaryVersion);
    assert.equal(firstCommitByVersion.size, ledger.size);
    for (const [version, revision] of firstCommitByVersion) {
      assert.equal(ledger.get(version), revision, `Wrong historical commit for ${version}`);
      assert.match(notes, new RegExp(`^## ${version.replaceAll(".", "\\.")}(?:\\s|$)`, "m"));
    }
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

test("runtime package metadata and shipped root assets require a version increase", () => {
  const previous = { name: "package", version: "1.15.0", scripts: { start: "node index.mjs" }, files: ["index.mjs"] };
  for (const [key, value] of [["scripts", { start: "node other.mjs" }], ["files", ["index.mjs", "gui"]]]) {
    assert.throws(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: ["package.json"], manifest: { ...previous, [key]: value }, baseManifest: previous }), /newer package version/);
  }
  assert.doesNotThrow(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: ["package.json"], manifest: { ...previous, scripts: { ...previous.scripts, "release:build": "node scripts/release-package.mjs build" } }, baseManifest: previous }));
  assert.throws(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: ["magpie.json"] }), /newer package version/);
  assert.doesNotThrow(() => validateRelease({ ...release, baseVersion: "1.15.0", changedFiles: ["scripts/release-package.mjs"] }));
});

test("Release notes contain only the newest version's changelog section", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const notes = latestReleaseNotes(changelog);
  assert.equal(notes.version, version);
  assert.ok(notes.notes.startsWith(`## ${version} —`));
  assert.equal((notes.notes.match(/^## /gm) || []).length, 1);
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

test("only release tooling metadata may change without a version bump", () => {
  const baseManifest = { version: release.version, dependencies: { dependency: "1.0.0" }, scripts: {}, files: ["lib"] };
  const manifest = { ...baseManifest, scripts: { "release:build": "node scripts/release-package.mjs build" }, files: ["lib", "scripts/release-package.mjs"] };
  const metadata = { ...release, baseVersion: release.version, changedFiles: ["package.json"], manifest, baseManifest };
  assert.doesNotThrow(() => validateRelease(metadata));
  assert.throws(() => validateRelease({ ...metadata, manifest: { ...manifest, dependencies: { dependency: "2.0.0" } } }), /newer package version/);
});

test("release package verifies its embedded version, source and SHA-256", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-release-test-"));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  try {
    const fixture = join(directory, "source");
    execFileSync("git", ["clone", "--quiet", "--no-hardlinks", process.cwd(), fixture], { encoding: "utf8" });
    const linuxBuild = join(directory, "release-package-ubuntu-latest");
    const windowsBuild = join(directory, "release-package-windows-latest");
    const build = output => execFileSync(process.execPath, [join(fixture, "scripts/release-package.mjs"), "build", "--source-commit", sourceCommit, "--output-dir", output], { cwd: fixture, encoding: "utf8" });
    const built = JSON.parse(build(linuxBuild));
    build(windowsBuild);
    const verified = JSON.parse(execFileSync(process.execPath, [join(fixture, "scripts/release-package.mjs"), "verify", "--source-commit", sourceCommit, "--artifacts-dir", directory, "--cross-platform"], { cwd: fixture, encoding: "utf8" }));
    const manifest = JSON.parse(await readFile(join(fixture, "package.json"), "utf8"));
    assert.equal(verified.archiveName, `${manifest.name}-${manifest.version}.tgz`);
    assert.equal(verified.sha256, built.sha256);
    assert.equal(verified.sourceCommit, sourceCommit);
    const checksumPath = join(linuxBuild, "SHA256SUMS");
    await writeFile(checksumPath, "invalid checksum\n");
    assert.throws(() => execFileSync(process.execPath, [join(fixture, "scripts/release-package.mjs"), "verify", "--source-commit", sourceCommit, "--artifacts-dir", directory, "--cross-platform"], { cwd: fixture, encoding: "utf8" }), /SHA-256 manifest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release packages reject missing runtime assets and altered release documentation", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const tracked = execFileSync("git", ["ls-files", "-z", "index.mjs", "lib", "gui", "python"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const paths = [...tracked, "package.json", "CHANGELOG.md", "docs/releases.md", "scripts/release-package.mjs", "scripts/check-release.mjs"];
  const contents = new Map(await Promise.all(paths.map(async path => [`package/${path}`, await readFile(new URL(`../${path}`, import.meta.url))])));
  await validatePackageContents(contents, manifest);
  for (const path of ["index.mjs", "lib/pool-provider.mjs", "gui/entry.html", "python/web_quota.py"]) {
    const incomplete = new Map(contents);
    incomplete.delete(`package/${path}`);
    await assert.rejects(validatePackageContents(incomplete, manifest), /missing required source file/);
  }
  contents.set("package/docs/releases.md", Buffer.from("stale release guide"));
  await assert.rejects(validatePackageContents(contents, manifest), /differs from the source checkout/);
});

test("release packages reject files not tracked by the source commit", () => {
  assert.doesNotThrow(() => validateTrackedPackageFiles([{ path: "index.mjs" }], ["index.mjs"]));
  assert.throws(() => validateTrackedPackageFiles([{ path: "gui/injected.js" }], ["index.mjs"]), /absent from the source commit/);
});
