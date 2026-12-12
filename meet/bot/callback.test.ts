import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { callbackTarget, fetchJob, sendEvent } from "./callback.js";

const TOKEN = "c".repeat(43);

test("without a callback URL the runner reads its job from stdin and reports to the Cloudflare callback host", () => {
  assert.deepEqual(callbackTarget({}), { jobOverHttp: false, origin: "http://meet-recorder.internal", headers: {} });
});

test("with a callback URL the runner fetches its job there and proves itself with the recording's token", () => {
  assert.deepEqual(callbackTarget({ CALLBACK_BASE_URL: "http://meet-recorder:8789/callback/rec1/", CALLBACK_TOKEN: TOKEN }), {
    jobOverHttp: true,
    origin: "http://meet-recorder:8789/callback/rec1",
    headers: { authorization: `Bearer ${TOKEN}` },
  });
});

test("a callback URL without a token, or one that is not http(s), is refused without echoing a value", () => {
  assert.throws(() => callbackTarget({ CALLBACK_BASE_URL: "http://meet-recorder:8789/callback/rec1" }), /CALLBACK_TOKEN must be set/);
  for (const bad of ["meet-recorder:8789", "file:///etc/passwd"]) {
    assert.throws(
      () => callbackTarget({ CALLBACK_BASE_URL: bad, CALLBACK_TOKEN: TOKEN }),
      (err: Error) => /CALLBACK_BASE_URL must be an http\(s\) URL/.test(err.message) && !err.message.includes(TOKEN),
      bad,
    );
  }
});

test("the job fetch and every report go to the callback URL with the recording's token", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.setHeader("content-type", "application/json");
    res.end(req.url?.endsWith("/job") ? '{"meetUrl":"https://meet.google.com/abc-defg-hij"}' : '{"stop":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.CALLBACK_BASE_URL = `http://127.0.0.1:${port}/callback/rec1`;
  process.env.CALLBACK_TOKEN = TOKEN;
  try {
    assert.equal(await fetchJob(), '{"meetUrl":"https://meet.google.com/abc-defg-hij"}');
    assert.deepEqual(await sendEvent({ type: "joining" }), { stop: true });
    assert.deepEqual(seen, [`GET /callback/rec1/job Bearer ${TOKEN}`, `POST /callback/rec1/event Bearer ${TOKEN}`]);
  } finally {
    delete process.env.CALLBACK_BASE_URL;
    delete process.env.CALLBACK_TOKEN;
    server.close();
  }
});
