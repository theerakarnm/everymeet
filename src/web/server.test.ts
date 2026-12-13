import { test } from "node:test";
import assert from "node:assert/strict";
import { mockR2, r2 } from "../test/setup.js";

mockR2();
const { createApp } = await import("./server.js");
const { newSessionId } = await import("../util/pin.js");
const { keys } = await import("../storage/keys.js");

const app = createApp({ startMeet: async () => { throw new Error("not used"); } });

/** A finished API recording as an older build stored it, with a PIN hash for the playback page. */
function storeFinished(): string {
  const id = newSessionId();
  const m = {
    id, startedAt: 0, endedAt: 60_000, heartbeatAt: 60_000, status: "done", pin: { salt: "mock-salt", hash: "mock-hash" }, outputs: {},
    participants: { meet: { displayName: "เสียงรวมจาก Google Meet", utterances: [], segments: [0], uploaded: [0] } },
    meet: { url: "https://meet.google.com/abc-defg-hij", code: "abc-defg-hij", title: "Weekly", trigger: "api", recipients: [], api: { client: "service", ownerId: "team-1", metadata: {}, delivery: "webhook" } },
  };
  r2.set(keys.manifest(id), Buffer.from(JSON.stringify(m)));
  return id;
}

test("the playback page, the PIN endpoint and the /meet page are gone, even for a finished recording that has a PIN", async () => {
  const id = storeFinished();
  assert.equal((await app.request(`/m/${id}`)).status, 404);
  assert.equal((await app.request(`/m/${id}`, { method: "POST", body: new URLSearchParams({ pin: "123456" }) })).status, 404);
  assert.equal((await app.request(`/m/${id}/file/audio`)).status, 404);
  const pin = await app.request(`/api/v1/recordings/${id}/pin`, { method: "POST", headers: { authorization: `Bearer ${"k".repeat(40)}` } });
  assert.equal(pin.status, 404);
  assert.equal((await app.request("/meet")).status, 404);
  const login = await app.request("/meet/login", { method: "POST", body: new URLSearchParams({ email: "someone@example.com" }) });
  assert.equal(login.status, 404);
});

test("health check and security headers", async () => {
  const res = await app.request("/healthz");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
});
