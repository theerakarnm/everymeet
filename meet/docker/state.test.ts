import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordingRecord } from "../worker/core.js";
import { parseRecordingId } from "./recording-id.js";
import { FileStateStore, type StoredRecording } from "./state.js";

const id = (raw: string) => parseRecordingId(raw)!;
const HASH = "a".repeat(64);
const record = (rid: string, state: RecordingRecord["state"] = "starting"): RecordingRecord => ({
  id: rid, state, segments: [], stopRequested: false, lastEventAt: 1, hardDeadline: 2,
});
const stored = (rid: string, state?: RecordingRecord["state"]): StoredRecording => ({ record: record(rid, state), tokenHash: HASH, alarmAt: 5 });
const freshDir = () => mkdtempSync(join(tmpdir(), "meet-state-"));

test("recording ids that could leave the state folder or a container name are refused", () => {
  assert.equal(parseRecordingId("q3Vx8mZ0aB1cD2eF"), "q3Vx8mZ0aB1cD2eF");
  for (const bad of ["../x", "a/b", "..", "", "x".repeat(65), "a b", "a.json"]) assert.equal(parseRecordingId(bad), undefined, bad);
});

test("a recording's state survives a restart, and its file holds only the record, the token hash and the alarm", async () => {
  const dir = freshDir();
  const store = await FileStateStore.open(dir);
  await store.put(id("rec1"), stored("rec1"));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "rec1.json"), "utf8"))).sort(), ["alarmAt", "record", "tokenHash"]);
  const reopened = await FileStateStore.open(dir);
  assert.deepEqual(reopened.get(id("rec1")), stored("rec1"));
  assert.deepEqual(reopened.all().map((e) => e.id), ["rec1"]);
});

test("changes are readable at once and reach the disk in order, and a delete removes the file", async () => {
  const dir = freshDir();
  const store = await FileStateStore.open(dir);
  const writes = [store.put(id("rec1"), stored("rec1")), store.put(id("rec1"), stored("rec1", "recording")), store.put(id("rec2"), stored("rec2"))];
  assert.equal(store.get(id("rec1"))!.record.state, "recording", "no wait for the disk");
  await Promise.all(writes);
  assert.equal((await FileStateStore.open(dir)).get(id("rec1"))!.record.state, "recording");
  await Promise.all([store.put(id("rec2"), stored("rec2", "ended")), store.delete(id("rec2"))]);
  assert.deepEqual(readdirSync(dir), ["rec1.json"]);
});

test("a value read from the store is a copy, so changing it changes nothing stored", async () => {
  const store = await FileStateStore.open(freshDir());
  await store.put(id("rec1"), stored("rec1"));
  store.get(id("rec1"))!.record.state = "ended";
  assert.equal(store.get(id("rec1"))!.record.state, "starting");
});

test("a leftover temporary file is ignored, and a file of another recording stops the boot", async () => {
  const dir = freshDir();
  writeFileSync(join(dir, "rec1.json.tmp"), "{");
  assert.deepEqual((await FileStateStore.open(dir)).all(), []);
  writeFileSync(join(dir, "rec1.json"), JSON.stringify(stored("rec2")));
  await assert.rejects(FileStateStore.open(dir), /state file rec1.json is not a recording of this recorder/);
});
