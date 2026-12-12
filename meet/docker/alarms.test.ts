import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlarmTimers, armStoredAlarms } from "./alarms.js";
import { fakeClock } from "./fakes.js";
import { parseRecordingId } from "./recording-id.js";
import { FileStateStore } from "./state.js";

const T0 = 1_000_000;
const id = (raw: string) => parseRecordingId(raw)!;

test("setting a recording's alarm again replaces it, and a cancelled alarm never fires", () => {
  const clock = fakeClock(T0);
  const fired: string[] = [];
  const timers = new AlarmTimers(clock, (rid) => void fired.push(`${rid}@${clock.now()}`));
  timers.set(id("rec1"), T0 + 100);
  timers.set(id("rec1"), T0 + 300);
  timers.set(id("rec2"), T0 + 200);
  timers.set(id("rec3"), T0 + 50);
  timers.cancel(id("rec3"));
  clock.advance(1_000);
  assert.deepEqual(fired, [`rec2@${T0 + 200}`, `rec1@${T0 + 300}`]);
});

test("after a restart every stored alarm is set again, and one that came due while the service was down fires at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-alarms-"));
  const store = await FileStateStore.open(dir);
  const record = (rid: string) => ({ id: rid, state: "recording" as const, segments: [], stopRequested: false, lastEventAt: T0, hardDeadline: T0 });
  await store.put(id("due"), { record: record("due"), tokenHash: "b".repeat(64), alarmAt: T0 - 5 });
  await store.put(id("later"), { record: record("later"), tokenHash: "b".repeat(64), alarmAt: T0 + 60_000 });
  await store.put(id("none"), { record: record("none"), tokenHash: "b".repeat(64) });

  const clock = fakeClock(T0);
  const fired: string[] = [];
  armStoredAlarms(await FileStateStore.open(dir), new AlarmTimers(clock, (rid) => void fired.push(rid)));
  clock.advance(0);
  assert.deepEqual(fired, ["due"]);
  clock.advance(60_000);
  assert.deepEqual(fired, ["due", "later"]);
});
