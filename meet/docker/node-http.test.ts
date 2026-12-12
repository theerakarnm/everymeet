import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { httpListener } from "./node-http.js";

async function listen(handler: (r: Request) => Promise<Response>, max: number) {
  const logs: Record<string, unknown>[] = [];
  const server = httpListener(handler, max, (e) => void logs.push(e));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { logs, origin: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("a handler sees the method, path, headers and body, and its answer goes back unchanged", async () => {
  const s = await listen(async (r) => Response.json({ path: new URL(r.url).pathname, auth: r.headers.get("authorization"), body: await r.text() }, { status: 202 }), 100);
  try {
    const res = await fetch(`${s.origin}/callback/rec1/event`, { method: "POST", headers: { authorization: "Bearer x" }, body: "hi" });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { path: "/callback/rec1/event", auth: "Bearer x", body: "hi" });
  } finally {
    await s.close();
  }
});

test("a body over the limit is refused before the handler, and a failing handler answers 500 and logs only its message", async () => {
  let calls = 0;
  const s = await listen(async () => {
    calls++;
    throw new Error("bucket unavailable");
  }, 10);
  try {
    assert.equal((await fetch(`${s.origin}/x`, { method: "PUT", body: "x".repeat(11) })).status, 413);
    assert.equal(calls, 0);
    assert.equal((await fetch(`${s.origin}/callback/rec1/segments/0`, { method: "PUT", headers: { authorization: "Bearer secret-token" }, body: "x" })).status, 500);
    assert.deepEqual(s.logs, [{ event: "request failed", method: "PUT", error: "bucket unavailable" }]);
  } finally {
    await s.close();
  }
});
