import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

function versionParts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error("Release version must be a stable major.minor.patch value.");
  }
  return version.split(".").map(BigInt);
}

export function latestReleaseNotes(changelog) {
  const headings = [...changelog.matchAll(/^## (\d+\.\d+\.\d+) — .+$/gm)];
  if (headings.length === 0) throw new Error("CHANGELOG.md needs a versioned top release entry.");
  const start = headings[0].index;
  const end = headings[1]?.index ?? changelog.length;
  return { version: headings[0][1], notes: changelog.slice(start, end).trim() };
}

export function validateRelease({ version, changelog, tag, baseVersion, changedFiles = [], manifest, baseManifest }) {
  const current = versionParts(version);
  if (latestReleaseNotes(changelog).version !== version) throw new Error("The newest CHANGELOG.md entry must match package.json version.");
  if (tag !== undefined && tag !== `v${version}`) throw new Error("Release tag must match package.json version.");
  if (baseVersion !== undefined) {
    const previous = versionParts(baseVersion);
    const comparison = current.findIndex((part, index) => part !== previous[index]);
    const newer = comparison >= 0 && current[comparison] > previous[comparison];
    if (comparison >= 0 && !newer) throw new Error("Release version cannot move backwards.");
    const releaseScripts = new Set(["check:release", "test:release", "release:build", "release:verify", "release:notes", "release:preflight"]);
    const runtimeManifest = value => Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
      if (key === "scripts") return [[key, Object.fromEntries(Object.entries(entry).filter(([name]) => !releaseScripts.has(name)))]];
      if (key === "files") return [[key, entry.filter(path => !["scripts/check-release.mjs", "scripts/release-package.mjs"].includes(path))]];
      return [[key, entry]];
    }));
    const packageChanged = !manifest || !baseManifest || !isDeepStrictEqual(runtimeManifest(manifest), runtimeManifest(baseManifest));
    const runtimeChanged = changedFiles.some(path => !/\.md$/.test(path) && !/^\.github\/workflows\/.*\.ya?ml$/.test(path) && !/^test\//.test(path) && path !== "scripts/check-release.mjs" && path !== "scripts/release-package.mjs" && (path !== "package.json" || packageChanged));
    if (runtimeChanged && !newer) throw new Error("Runtime changes require a newer package version and release notes.");
  }
}

async function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  if (process.argv.includes("--print-notes")) {
    process.stdout.write(`${latestReleaseNotes(changelog).notes}\n`);
    return;
  }
  const base = process.env.RELEASE_BASE;
  const tag = process.env.RELEASE_TAG || undefined;
  const git = args => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const baseManifest = base ? JSON.parse(git(["show", `${base}:package.json`])) : undefined;
  const baseVersion = baseManifest?.version;
  const changedFiles = base ? git(["diff", "--name-only", "--no-renames", `${base}...HEAD`]).split(/\r?\n/) : [];
  validateRelease({ version: manifest.version, changelog, tag, baseVersion, changedFiles, manifest, baseManifest });
  if (process.argv.includes("--reject-existing-tag")) {
    if (!tag) throw new Error("Set RELEASE_TAG before checking whether a release tag already exists.");
    try {
      const references = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}*`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (references.split(/\r?\n/).some(line => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`].includes(line.split(/\s+/)[1]))) throw new Error(`Remote tag ${tag} already exists; release tags are immutable.`);
    } catch (error) {
      if (error.message.includes("already exists")) throw error;
      throw new Error("Could not verify remote tag availability via git ls-remote.");
    }
  }
  console.log(`Release metadata verified: v${manifest.version}${base ? " (including base comparison)" : ""}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
