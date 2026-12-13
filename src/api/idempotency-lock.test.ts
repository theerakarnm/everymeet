import { test } from "node:test";
import assert from "node:assert/strict";
import { claimIdempotencyKey, IDEMPOTENCY_TTL_MS, type ClaimStorage } from "./idempotency.js";

/** In-memory storage whose reads yield a tick and whose second delete lands late, so unserialized claims interleave. */
function fakeStore(initial: Record<string, string> = {}): ClaimStorage {
  const data = new Map(Object.entries(initial));
  const tick = () => new Promise((r) => setImmediate(r));
  let deletes = 0;
  return {
    async putText(k, b) { data.set(k, b); },
    async putTextIfAbsent(k, b) {
      await tick();
      if (data.has(k)) return false;
      data.set(k, b);
      return true;
    },
    async getText(k) { await tick(); return data.get(k); },
    async deleteObject(k) {
      // The later delete lands after the earlier claimer's write: the lost-update race.
      for (let i = deletes++ === 0 ? 1 : 6; i > 0; i--) await tick();
      data.delete(k);
    },
  };
}

const NOW = 10 * IDEMPOTENCY_TTL_MS;
const expired = JSON.stringify({ bodyHash: "h", recordingId: "old", createdAt: NOW - IDEMPOTENCY_TTL_MS });

test("two starts on the same expired claim: exactly one claims", async () => {
  const store = fakeStore({ k1: expired });
  const outcomes = await Promise.all([
    claimIdempotencyKey(store, "k1", "h", "rec-a", NOW),
    claimIdempotencyKey(store, "k1", "h", "rec-b", NOW),
  ]);
  assert.equal(outcomes.filter((o) => o.kind === "claimed").length, 1);
  assert.equal(outcomes.filter((o) => o.kind === "replay").length, 1);
});

test("claims on different keys do not wait for each other", async () => {
  const store = fakeStore();
  const slow = claimIdempotencyKey({ ...store, putTextIfAbsent: () => new Promise(() => {}) }, "a", "h", "r1", NOW);
  slow.catch(() => {});
  assert.deepEqual(await claimIdempotencyKey(store, "b", "h", "r2", NOW), { kind: "claimed" });
});

test("a failed claim does not block the next one on the key", async () => {
  const broken: ClaimStorage = { ...fakeStore(), putTextIfAbsent: async () => { throw new Error("down"); } };
  await assert.rejects(claimIdempotencyKey(broken, "k", "h", "r1", NOW));
  assert.deepEqual(await claimIdempotencyKey(fakeStore(), "k", "h", "r2", NOW), { kind: "claimed" });
});
