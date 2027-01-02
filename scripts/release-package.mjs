import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { latestReleaseNotes, validateRelease } from "./check-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifestPath = new URL("../package.json", import.meta.url);
const changelogPath = new URL("../CHANGELOG.md", import.meta.url);
const npmCommand = process.env.npm_execpath ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";

function argumentsFrom(values) {
  const options = {};
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index];
    if (key === "--cross-platform") {
      options["cross-platform"] = true;
      continue;
    }
    if (!key.startsWith("--") || index + 1 === values.length || values[index + 1].startsWith("--")) {
      throw new Error(`Expected an option followed by a value: ${key}`);
    }
    options[key.slice(2)] = values[index + 1];
    index += 1;
  }
  return options;
}

function runGit(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function validateArchiveName(name, version, archiveName) {
  if (archiveName !== `${name}-${version}.tgz`) throw new Error("Archive filename does not match the package name and version.");
  if (archiveName.includes("/") || archiveName.includes("\\")) throw new Error("Archive filename must not include a path.");
}

export function validateTrackedPackageFiles(files, trackedFiles, archiveEntries) {
  const tracked = new Set(trackedFiles);
  const untracked = files.map(file => file.path).filter(path => !tracked.has(path));
  if (untracked.length) throw new Error(`Package includes files absent from the source commit: ${untracked.join(", ")}.`);
  if (archiveEntries) {
    for (const { path } of files) {
      const actual = archiveEntries.get(`package/${path}`);
      if (!actual) throw new Error(`Package source file ${path} is missing from the archive.`);
      const actualBlob = execFileSync("git", ["hash-object", "--path", path, "--stdin"], { cwd: root, input: actual, encoding: "utf8" }).trim();
      const expectedBlob = runGit(["rev-parse", `HEAD:${path}`]);
      if (actualBlob !== expectedBlob) throw new Error(`Package source file ${path} differs from the source commit.`);
    }
  }
}

function fileHash(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function packagedFiles(contents) {
  const tar = gunzipSync(contents);
  const files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid tar entry size for ${name || "unnamed file"}.`);
    const contentStart = offset + 512;
    const contentEnd = contentStart + size;
    if (contentEnd > tar.length) throw new Error(`Truncated tar entry: ${name}.`);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const type = header[156];
    if (type !== 120 && type !== 103 && type !== 76 && type !== 75) {
      files.set(fullName, tar.subarray(contentStart, contentEnd));
    }
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

export async function validatePackageContents(contents, manifest) {
  const required = new Set(["package.json", "CHANGELOG.md", "docs/releases.md", "scripts/release-package.mjs", "scripts/check-release.mjs"]);
  for (const value of [manifest.main, manifest.exports, manifest.magpie?.page?.file, manifest.magpie?.page?.icon]) {
    if (typeof value === "string" && !value.startsWith("#")) required.add(value.replace(/^\.\//, ""));
  }
  const tracked = runGit(["ls-files", "-z", "index.mjs", "lib", "gui", "python"]).split("\0").filter(Boolean);
  for (const path of tracked) required.add(path);
  for (const path of required) {
    const actual = contents.get(`package/${path}`);
    if (!actual) throw new Error(`Package is missing required source file ${path}.`);
    const expected = await readFile(join(root, path));
    if (!actual.equals(expected)) throw new Error(`Package source file ${path} differs from the source checkout.`);
  }
}

async function releaseMetadata(directory, expectedCommit, allowDirtySource) {
  if (!allowDirtySource && runGit(["status", "--porcelain", "--untracked-files=no"])) throw new Error("Commit or restore tracked changes before building a source-identified release package.");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const changelog = await readFile(changelogPath, "utf8");
  const sourceCommit = expectedCommit ?? runGit(["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error("Source commit must be a full lowercase Git SHA-1.");
  if (expectedCommit) {
    const checkedOutCommit = runGit(["rev-parse", "HEAD"]);
    if (checkedOutCommit !== expectedCommit) throw new Error("Checked-out source does not match the requested release commit.");
  }
  validateRelease({ version: manifest.version, changelog, tag: process.env.RELEASE_TAG || undefined });
  const directoryEntries = await readdir(directory);
  if (directoryEntries.length !== 0) throw new Error("Release output directory must be empty before building.");
  return { manifest, changelog, sourceCommit, archiveName: `${manifest.name}-${manifest.version}.tgz` };
}

export async function buildReleasePackage(directory, expectedCommit, { allowDirtySource = false } = {}) {
  const output = resolve(directory);
  await mkdir(output, { recursive: true });
  const { manifest, sourceCommit, archiveName } = await releaseMetadata(output, expectedCommit, allowDirtySource);
  const npmArguments = ["pack", "--ignore-scripts", "--pack-destination", output, "--json"];
  const packed = execFileSync(npmCommand, process.env.npm_execpath ? [process.env.npm_execpath, ...npmArguments] : npmArguments, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, npm_config_ignore_scripts: "true" },
    maxBuffer: 2 * 1024 * 1024,
    shell: process.platform === "win32" && !process.env.npm_execpath,
  });
  const packageResult = JSON.parse(packed);
  const npmArchive = Array.isArray(packageResult) ? packageResult[0] : Object.values(packageResult)[0];
  if (!npmArchive) throw new Error("npm pack did not return package metadata.");
  validateArchiveName(manifest.name, manifest.version, npmArchive.filename);
  const bytes = await readFile(join(output, archiveName));
  validateTrackedPackageFiles(npmArchive.files, runGit(["ls-files", "-z"]).split("\0").filter(Boolean), allowDirtySource ? undefined : packagedFiles(bytes));
  const digest = fileHash(bytes);
  await writeFile(join(output, "SHA256SUMS"), `${digest}  ${archiveName}\n`, "utf8");
  await writeFile(join(output, "source-commit.txt"), `${sourceCommit}\n`, "utf8");
  await writeFile(join(output, "release-provenance.json"), `${JSON.stringify({ schemaVersion: 1, package: manifest.name, version: manifest.version, sourceCommit, archive: archiveName, sha256: digest }, null, 2)}\n`, "utf8");
  return { archiveName, sha256: digest, sourceCommit, version: manifest.version, entries: npmArchive.entryCount };
}

export async function verifyReleasePackage(directory, { expectedCommit, crossPlatform = false } = {}) {
  const input = resolve(directory);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const changelog = await readFile(changelogPath, "utf8");
  validateRelease({ version: manifest.version, changelog, tag: process.env.RELEASE_TAG || undefined });
  const archiveName = `${manifest.name}-${manifest.version}.tgz`;
  const directoryEntries = (await readdir(input)).sort();
  const directories = crossPlatform ? directoryEntries.filter(entry => entry.startsWith("release-package-")) : [""];
  if (crossPlatform && directories.length !== 2) throw new Error("Expected exactly two independently built OS release artifacts.");
  let sharedHash;
  let sharedProvenance;
  for (const entry of directories) {
    const label = entry || "release package";
    const path = entry ? join(input, entry) : input;
    const names = await readdir(path);
    for (const required of [archiveName, "SHA256SUMS", "source-commit.txt", "release-provenance.json"]) {
      if (!names.includes(required)) throw new Error(`${label} is missing ${required}.`);
    }
    const [archive, checksum, source, provenanceFile] = await Promise.all([
      readFile(join(path, archiveName)),
      readFile(join(path, "SHA256SUMS"), "utf8"),
      readFile(join(path, "source-commit.txt"), "utf8"),
      readFile(join(path, "release-provenance.json"), "utf8"),
    ]);
    const hash = fileHash(archive);
    if (checksum !== `${hash}  ${archiveName}\n`) throw new Error(`${label} SHA-256 manifest does not match the package bytes.`);
    const sourceCommit = source.trim();
    if (expectedCommit && sourceCommit !== expectedCommit) throw new Error(`${label} was built from a different source commit.`);
    const provenance = JSON.parse(provenanceFile);
    if (provenance.schemaVersion !== 1 || provenance.package !== manifest.name || provenance.version !== manifest.version || provenance.sourceCommit !== sourceCommit || provenance.archive !== archiveName || provenance.sha256 !== hash) {
      throw new Error(`${label} provenance manifest does not match the package bytes and version.`);
    }
    const contents = packagedFiles(archive);
    await validatePackageContents(contents, manifest);
    const packageManifest = contents.get("package/package.json");
    if (!packageManifest) throw new Error(`${label} does not contain package/package.json.`);
    const packaged = JSON.parse(packageManifest.toString("utf8"));
    if (packaged.name !== manifest.name || packaged.version !== manifest.version) throw new Error(`${label} embedded package identity does not match the source.`);
    for (const required of ["package/CHANGELOG.md", "package/docs/releases.md", "package/scripts/release-package.mjs"]) {
      if (!contents.has(required)) throw new Error(`${label} does not include ${required}.`);
    }
    if (contents.get("package/CHANGELOG.md").toString("utf8") !== changelog) throw new Error(`${label} embedded release notes differ from the source.`);
    if (sharedHash && sharedHash !== hash) throw new Error("Linux and Windows builds do not produce byte-identical release packages.");
    if (sharedProvenance && sharedProvenance.sourceCommit !== sourceCommit) throw new Error("Linux and Windows release builds refer to different source commits.");
    sharedHash = hash;
    sharedProvenance = provenance;
  }
  return { archiveName, sha256: sharedHash, sourceCommit: sharedProvenance.sourceCommit, version: manifest.version, builds: directories.length };
}

async function main() {
  const [command, ...values] = process.argv.slice(2);
  const options = argumentsFrom(values);
  const outputDirectory = options["output-dir"] ? resolve(root, options["output-dir"]) : join(root, "release-artifacts");
  if (command === "notes") {
    const { version, notes } = latestReleaseNotes(await readFile(changelogPath, "utf8"));
    const { version: packageVersion } = JSON.parse(await readFile(manifestPath, "utf8"));
    validateRelease({ version: packageVersion, changelog: notes });
    process.stdout.write(`${notes}\n`);
    return;
  }
  if (command === "build") {
    const result = await buildReleasePackage(outputDirectory, options["source-commit"]);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "verify") {
    const result = await verifyReleasePackage(options["artifacts-dir"] ? resolve(root, options["artifacts-dir"]) : outputDirectory, {
      expectedCommit: options["source-commit"],
      crossPlatform: Boolean(options["cross-platform"]),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error("Use release-package.mjs build|verify|notes.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
