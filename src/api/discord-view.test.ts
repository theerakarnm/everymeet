/**
 * A Discord recording started over the API goes through the same paths as a Meet one: the Recording view,
 * the owner list, artifacts, delete with its usage tombstone, and /usage, all inside the client's own tenant.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mockR2, mockWebhooks, r2 } from "../test/setup.js";

mockR2();
mockWebhooks();
process.env.TRUST_PROXY = "true";
const { createApp } = await import("../web/server.js");
const { keys } = await import("../storage/keys.js");
const { newSessionId } = await import("../util/pin.js");
const { pendingWebhooks } = await import("./outbox.js");

const app = createApp({ startMeet: async () => { throw new Error("not used"); } });
const SERVICE = `Bearer ${"k".repeat(40)}`;
const OPS = `Bearer ${"o".repeat(40)}`;
const api = (path: string, o: { method?: string; auth?: string } = {}) =>
  app.request(`/api/v1${path}`, { method: o.method ?? "GET", headers: { authorization: o.auth ?? SERVICE, "x-forwarded-for": "10.9.6.1" } });

const T = Date.UTC(2026, 11, 1, 3);
const GUILD = "112233445566778899";
const VOICE = "998877665544332211";

/** A finished Discord recording as the engine stores it, with its owner list entry and files. */
function seedDiscord(o: { api?: boolean } = { api: true }) {
  const id = newSessionId();
  const m = {
    id, requestedAt: T, startedAt: T, endedAt: T + 90_000, heartbeatAt: T + 90_000, status: "done",
    guildId: GUILD, guildName: "Planthia", voiceChannelId: VOICE, voiceChannelName: "daily-standup", title: "Daily standup",
    endReason: "everyone left", participants: { alice: { displayName: "Alice", utterances: [{ start: 0, end: 24_000 }], segments: [0], uploaded: [0] } },
    usage: { recordedSeconds: 90, transcription: { calls: 1, audioSeconds: 1, costUsd: 0.5 }, summary: { calls: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.25 } },
    ...(o.api ? { api: { client: "service", ownerId: "team-d", metadata: { plan: "free" }, webhookUrl: "https://service.example.com/hooks/everymeet" } } : {}),
  };
  r2.set(keys.manifest(id), Buffer.from(JSON.stringify(m)));
  r2.set(keys.ownerIndex("service", "team-d", T, id), Buffer.alloc(0));
  r2.set(keys.summaryShort(id), Buffer.from("สรุปสั้น"));
  r2.set(keys.mixed(id), Buffer.from("mp3"));
  r2.set(keys.track(id, "alice"), Buffer.from("ogg"));
  return id;
}

test("a Discord API recording shows as platform discord with its server and channel, in the owner list and with its artifacts", async () => {
  const id = seedDiscord();
  const one = await (await api(`/recordings/${id}`)).json();
  assert.equal(one.platform, "discord");
  assert.equal(one.guildId, GUILD);
  assert.equal(one.channelId, VOICE);
  assert.equal("meetCode" in one, false);
  assert.equal(one.title, "Daily standup");
  assert.equal(one.state, "done");
  assert.equal(one.durationSeconds, 90);
  assert.equal(one.summaryShort, "สรุปสั้น");
  const list = await (await api("/recordings?ownerId=team-d")).json();
  assert.ok(list.items.some((i: { id: string }) => i.id === id));
  const artifacts = await (await api(`/recordings/${id}/artifacts`)).json();
  assert.deepEqual(artifacts.audio.map((a: { name: string }) => a.name).sort(), ["meeting.mp3", "tracks/alice.ogg"]);
});

test("another client gets 404 for a Discord recording on read, artifacts and delete, and it stays", async () => {
  const id = seedDiscord();
  for (const [path, method] of [[`/recordings/${id}`, "GET"], [`/recordings/${id}/artifacts`, "GET"], [`/recordings/${id}`, "DELETE"], [`/recordings/${id}/stop`, "POST"]]) {
    assert.equal((await api(path!, { method: method!, auth: OPS })).status, 404, `${method} ${path}`);
  }
  assert.ok(r2.has(keys.manifest(id)));
  assert.deepEqual((await (await api("/recordings?ownerId=team-d", { auth: OPS })).json()).items, []);
});

test("a Discord recording started with /record, without an API owner, is never shown", async () => {
  const id = seedDiscord({ api: false });
  assert.equal((await api(`/recordings/${id}`)).status, 404);
});

test("deleting a Discord recording removes its files and owner entry, keeps its usage in /usage, and sends recording.deleted", async () => {
  const id = seedDiscord();
  assert.equal((await api(`/recordings/${id}`, { method: "DELETE" })).status, 204);
  assert.deepEqual([...r2.keys()].filter((k) => k.startsWith(keys.meetingPrefix(id)) || k.endsWith(id)), []);
  assert.equal((await api(`/recordings/${id}`)).status, 404);
  const usage = await (await api(`/usage?ownerId=team-d&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`)).json();
  assert.ok(usage.count >= 1);
  assert.ok(usage.knownCostUsd >= 0.75);
  assert.ok(pendingWebhooks().some((e) => e.type === "recording.deleted" && JSON.parse(e.body).data.id === id));
});
