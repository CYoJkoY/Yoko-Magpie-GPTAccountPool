import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changeWithRetry } from "../lib/account-lease.mjs";
import { changeVault, readVault, updateVault } from "../lib/pool-vault.mjs";

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-transaction-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await changeVault(root, "", rows => {
    rows.push({ email: "synthetic@example.invalid", group: "normal", meta: { note: "" } });
    return { changed: 1 };
  });
  return root;
}

test("internal transactions read under the same writer lock and preserve intervening changes", async context => {
  const root = await fixture(context);
  const original = await readVault(root);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const first = updateVault(root, async rows => {
    entered.resolve();
    await gate.promise;
    rows[0].meta.note += "first";
    return { changed: 1 };
  });
  await entered.promise;
  let calls = 0;
  const contending = await updateVault(root, () => { calls++; return { changed: 1 }; });
  assert.equal(contending, null);
  assert.equal(calls, 0);
  const second = changeWithRetry(root, rows => {
    calls++;
    assert.equal(rows[0].meta.note, "first");
    rows[0].meta.note += "+second";
    return { changed: 1 };
  });
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal((await readVault(root)).rows[0].meta.note, "first+second");
  assert.equal(await changeVault(root, original.revision, () => { throw new Error("Stale writer must not run"); }), null);
});

test("transaction exceptions and read-only callbacks release the lock without changing the vault", async context => {
  const root = await fixture(context);
  const original = await readVault(root);
  await assert.rejects(updateVault(root, rows => {
    rows[0].meta.note = "not saved";
    throw new Error("synthetic failure");
  }), /synthetic failure/);
  assert.deepEqual(await readVault(root), original);
  await updateVault(root, rows => {
    rows[0].meta.note = "also not saved";
    return { changed: 0 };
  });
  assert.deepEqual(await readVault(root), original);
  const result = await changeVault(root, original.revision, rows => {
    rows[0].meta.note = "saved";
    return { changed: 1 };
  });
  assert.equal(result.changed, 1);
  assert.equal((await readVault(root)).rows[0].meta.note, "saved");
});

test("cancelled internal changes do not invoke a callback or mutate storage", async context => {
  const root = await fixture(context);
  const original = await readVault(root);
  await assert.rejects(changeWithRetry(root, () => { throw new Error("Must not run"); }, AbortSignal.abort()));
  assert.deepEqual(await readVault(root), original);
});
