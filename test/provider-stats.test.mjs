import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changeVault, readVault } from "../lib/pool-vault.mjs";
import { flushProviderStats, providerSlot, readProviderStats, recordProviderUsage } from "../lib/provider-stats.mjs";

const now = Date.parse("2027-01-01T00:00:00Z");
const email = "synthetic@example.invalid";

async function fixture(context, size = 1) {
  const root = await mkdtemp(join(tmpdir(), "gptfree-usage-test-"));
  context.after(async () => {
    await flushProviderStats(root);
    await rm(root, { recursive: true, force: true });
  });
  const emails = Array.from({ length: size }, (_, index) => index ? `synthetic${index}@example.invalid` : email);
  await changeVault(root, (await readVault(root)).revision, rows => {
    rows.push(...emails.map(address => ({ email: address, group: "normal", addedAt: new Date(now).toISOString() })));
    return { changed: emails.length };
  });
  return { root, emails };
}

test("usage bursts share one transaction without losing counts or changing credentials", async context => {
  const { root, emails } = await fixture(context, 100);
  const before = await readVault(root);
  const operations = Array.from({ length: 1000 }, (_, index) => recordProviderUsage(root, emails[index % 100], index < 500, now + index));
  assert.equal(new Set(operations).size, 1);
  await Promise.all(operations);
  const data = await readProviderStats(root);
  assert.equal(Object.keys(data.accounts).length, 100);
  for (const [index, address] of emails.entries()) {
    assert.deepEqual(data.accounts[providerSlot(address)], { successCalls: 5, failCalls: 5, lastUsedAt: new Date(now + 900 + index).toISOString() });
  }
  assert.deepEqual(await readVault(root), before);
});

test("flush drains work added while an earlier transaction is running", async context => {
  const { root } = await fixture(context);
  const first = recordProviderUsage(root, email, true, now);
  await Promise.resolve();
  await Promise.resolve();
  const second = recordProviderUsage(root, email, false, now + 1);
  const third = recordProviderUsage(root, email, true, now + 2);
  assert.notEqual(first, second);
  assert.equal(second, third);
  const draining = flushProviderStats(root);
  queueMicrotask(() => recordProviderUsage(root, email, false, now + 3).catch(() => {}));
  await draining;
  assert.deepEqual((await readProviderStats(root)).accounts[providerSlot(email)], {
    successCalls: 2, failCalls: 2, lastUsedAt: new Date(now + 3).toISOString(),
  });
});

test("usage saturation, stale-account cleanup and submission order remain intact", async context => {
  const { root } = await fixture(context);
  await writeFile(join(root, "provider-stats.json"), JSON.stringify({ version: 1, accounts: {
    [providerSlot(email)]: { successCalls: Number.MAX_SAFE_INTEGER, failCalls: -1 },
    [providerSlot("removed@example.invalid")]: { successCalls: 3 },
  } }));
  await Promise.all([
    recordProviderUsage(root, email, true, now + 10),
    recordProviderUsage(root, email, false, now),
    recordProviderUsage(root, "removed@example.invalid", true, now),
  ]);
  assert.deepEqual((await readProviderStats(root)).accounts, { [providerSlot(email)]: {
    successCalls: Number.MAX_SAFE_INTEGER, failCalls: 1, lastUsedAt: new Date(now).toISOString(),
  } });
});

test("failed statistics writes reject the batch and later batches recover without replay", async context => {
  const { root } = await fixture(context);
  await writeFile(join(root, "provider-stats.json"), "invalid");
  const first = recordProviderUsage(root, email, true, now);
  const second = recordProviderUsage(root, email, false, now);
  assert.equal(first, second);
  await assert.rejects(first);
  await rm(join(root, "provider-stats.json"));
  await recordProviderUsage(root, email, false, now + 1);
  assert.deepEqual((await readProviderStats(root)).accounts[providerSlot(email)], {
    successCalls: 0, failCalls: 1, lastUsedAt: new Date(now + 1).toISOString(),
  });
});

test("usage queues isolate roots and reject invalid timestamps without poisoning other events", async context => {
  const first = await fixture(context);
  const second = await fixture(context);
  const operation = recordProviderUsage(first.root, email, true, now);
  await assert.rejects(recordProviderUsage(first.root, email, false, NaN));
  await recordProviderUsage(second.root, email, false, now);
  await operation;
  assert.equal((await readProviderStats(first.root)).accounts[providerSlot(email)].successCalls, 1);
  assert.equal((await readProviderStats(second.root)).accounts[providerSlot(email)].failCalls, 1);
});

test("usage aggregation bounds distinct accounts and ignores accounts absent from the vault", async context => {
  const { root } = await fixture(context);
  const first = recordProviderUsage(root, email, true, now);
  const ignored = Array.from({ length: 999 }, (_, index) => recordProviderUsage(root, `absent${index}@example.invalid`, true, now));
  assert.ok(ignored.every(operation => operation === first));
  const overflow = recordProviderUsage(root, "overflow@example.invalid", true, now);
  assert.notEqual(first, overflow);
  await Promise.all([first, overflow]);
  assert.deepEqual((await readProviderStats(root)).accounts, {
    [providerSlot(email)]: { successCalls: 1, failCalls: 0, lastUsedAt: new Date(now).toISOString() },
  });
});
