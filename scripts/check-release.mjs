import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

function versionParts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error("Release version must be a stable major.minor.patch value.");
  }
  return version.split(".").map(BigInt);
}

export function validateRelease({ version, changelog, tag, baseVersion, changedFiles = [] }) {
  const current = versionParts(version);
  const heading = changelog.match(/^## (\d+\.\d+\.\d+) — .+$/m);
  if (heading?.[1] !== version) throw new Error("The newest CHANGELOG.md entry must match package.json version.");
  if (tag !== undefined && tag !== `v${version}`) throw new Error("Release tag must match package.json version.");
  if (baseVersion !== undefined) {
    const previous = versionParts(baseVersion);
    const comparison = current.findIndex((part, index) => part !== previous[index]);
    const newer = comparison >= 0 && current[comparison] > previous[comparison];
    if (comparison >= 0 && !newer) throw new Error("Release version cannot move backwards.");
    const runtimeChanged = changedFiles.some(path => /^(?:index\.mjs$|package\.json$|(?:lib|gui|python)\/)/.test(path));
    if (runtimeChanged && !newer) throw new Error("Runtime changes require a newer package version and release notes.");
  }
}

async function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const base = process.env.RELEASE_BASE;
  const git = args => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const baseVersion = base ? JSON.parse(git(["show", `${base}:package.json`])).version : undefined;
  const changedFiles = base ? git(["diff", "--name-only", "--no-renames", `${base}...HEAD`]).split(/\r?\n/) : [];
  validateRelease({ version: manifest.version, changelog, tag: process.env.RELEASE_TAG, baseVersion, changedFiles });
  console.log(`Release metadata verified: v${manifest.version}${base ? " (including base comparison)" : ""}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
