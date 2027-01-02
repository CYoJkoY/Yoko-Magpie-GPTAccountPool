import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFileSignin } from "../lib/provider-signin.mjs";
import { pickAccountFile } from "../lib/native-file-dialog.mjs";
import { readVault } from "../lib/pool-vault.mjs";
import { createManager } from "../lib/manager.mjs";
import { poolMarker } from "../lib/provider-config.mjs";

async function fixture(context, text, filename = "accounts.json") {
  const root = await mkdtemp(join(tmpdir(), "gptfree-signin-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, filename);
  await writeFile(path, text);
  return { root, path };
}

test("native file import registers accounts in the existing encrypted vault and callback is idempotent", async context => {
  const text = JSON.stringify([{ email: "new@example.org", accessToken: "synthetic-import-token" }]);
  const { root, path } = await fixture(context, text);
  const signin = createFileSignin(root, { picker: async () => path });
  const flow = await signin.authorize();
  assert.equal(flow.method, "auto");
  assert.match(flow.instructions, /不代表已登录/);
  assert.equal((await readVault(root)).rows.length, 0);
  const [first, second] = await Promise.all([flow.callback(), flow.callback()]);
  assert.deepEqual(first, { type: "success", key: poolMarker });
  assert.deepEqual(second, first);
  const vault = await readVault(root);
  assert.equal(vault.rows.length, 1);
  assert.equal(vault.rows[0].credentials.accessToken, "synthetic-import-token");
  assert.deepEqual(await flow.callback(), first);
  assert.equal((await readVault(root)).revision, vault.revision);
});

test("duplicate file import preserves existing credentials and missing credentials stay pending", async context => {
  const { root, path } = await fixture(context, JSON.stringify([
    { email: "known@example.org", accessToken: "replacement-not-authorized" }, { email: "pending@example.org" },
  ]));
  const manager = createManager(root);
  await manager.apply({ action: "import", revision: (await manager.snapshot()).revision,
    emails: JSON.stringify([{ email: "known@example.org", accessToken: "existing-token" }]), group: "normal" });
  const flow = await createFileSignin(root, { picker: async () => path }).authorize();
  assert.equal((await flow.callback()).type, "success");
  const { rows } = await readVault(root);
  assert.equal(rows[0].credentials.accessToken, "existing-token");
  assert.equal(rows[1].credentials, undefined);
});

test("invalid mixed batches, oversized files and wrong file types never partially import", async context => {
  for (const [filename, text] of [
    ["mixed.txt", "valid@example.org\nnot-an-email"], ["large.txt", "x".repeat(256 * 1024 + 1)],
    ["secrets.exe", "valid@example.org"], ["null.json", "null"], ["empty.json", "[]"],
  ]) {
    const { root, path } = await fixture(context, text, filename);
    const flow = await createFileSignin(root, { picker: async () => path }).authorize();
    const result = await flow.callback();
    assert.equal(result.type, "failed");
    assert.equal(JSON.stringify(result).includes(path), false);
    assert.equal((await readVault(root)).rows.length, 0);
  }
});

test("native import cancels old attempts and respects authorization and callback cancellation", async context => {
  const { root, path } = await fixture(context, "one@example.org", "accounts.txt");
  const signin = createFileSignin(root, { picker: async () => path });
  const old = await signin.authorize();
  const current = await signin.authorize();
  assert.equal((await old.callback()).type, "failed");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await current.callback(undefined, { signal: controller.signal })).type, "failed");
  const canceled = await signin.authorize();
  canceled.cancel();
  assert.equal((await canceled.callback()).type, "failed");
  assert.equal((await readVault(root)).rows.length, 0);
  assert.equal((await signin.authorize(undefined, { signal: controller.signal })).type, "failed");
});

test("native picker uses a fixed executable without a shell or a user-provided command", async context => {
  const { path } = await fixture(context, "[]");
  for (const platform of ["win32", "darwin", "linux"]) {
    let call;
    const selected = await pickAccountFile({ platform, runner: async (...args) => {
      call = args;
      return { stdout: path + "\n" };
    } });
    assert.equal(selected, path);
    assert.equal(call[2].shell, false);
    assert.equal(call[2].windowsHide, true);
    assert.equal(call[1].some(value => value.includes(path)), false);
  }
  assert.equal(await pickAccountFile({ platform: "linux", runner: async () => { throw { code: 1 }; } }), "");
  await assert.rejects(pickAccountFile({ platform: "other" }), /picker_unavailable/);
  await assert.rejects(pickAccountFile({ platform: "linux", runner: async () => ({ stdout: "relative.json" }) }), /invalid_file/);
});

test("UTF-16 account files use the same decoding and vault import rules as the dashboard", async context => {
  const text = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("unicode@example.org", "utf16le")]);
  const { root, path } = await fixture(context, text, "accounts.txt");
  const flow = await createFileSignin(root, { picker: async () => path }).authorize();
  assert.equal((await flow.callback()).type, "success");
  assert.equal((await readVault(root)).rows[0].email, "unicode@example.org");
});

test("picker failure is sanitized and does not create accounts", async context => {
  const { root } = await fixture(context, "[]");
  const signin = createFileSignin(root, { picker: async () => { throw new Error("private-local-path-with-token"); } });
  const result = await signin.authorize();
  assert.equal(result.type, "failed");
  assert.equal(JSON.stringify(result).includes("private-local-path"), false);
  assert.equal((await readVault(root)).rows.length, 0);
});
