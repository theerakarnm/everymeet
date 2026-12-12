/** Fakes for the docker recorder tests; production code never imports this file. */
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "./alarms.js";

export type FakeClock = Clock & { advance(ms: number): void };

/** A clock that moves only when a test calls advance(); due timers run in time order. */
export function fakeClock(start: number): FakeClock {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    after(ms, fn) {
      const id = seq++;
      timers.set(id, { at: now + ms, fn });
      return () => void timers.delete(id);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const [next] = [...timers].filter(([, t]) => t.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b);
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

/** One container of the fake Docker daemon. */
export interface FakeContainer {
  name: string;
  config: Record<string, any>;
  state: "created" | "running" | "exited";
  exitCode?: number;
}

/**
 * A Docker Engine API on a unix socket under the OS temp folder (the repo drive may not hold sockets), with the
 * calls the recorder makes. `exitOnStart` makes a started container exit at once with that code.
 */
export async function fakeDockerDaemon() {
  const containers = new Map<string, FakeContainer>();
  const waiters = new Map<string, ((code: number) => void)[]>();
  const calls: string[] = [];
  const control = { exitOnStart: undefined as number | undefined, failStart: false };
  const exit = (name: string, code: number) => {
    const c = containers.get(name);
    if (!c || c.state === "exited") return;
    c.state = "exited";
    c.exitCode = code;
    for (const w of waiters.get(name) ?? []) w(code);
    waiters.delete(name);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://docker");
    calls.push(`${req.method} ${url.pathname}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const json = (status: number, body?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const [, root, name, action] = url.pathname.split("/").map(decodeURIComponent);
    if (req.method === "POST" && url.pathname === "/containers/create") {
      const n = url.searchParams.get("name")!;
      if (containers.has(n)) return json(409, { message: `Conflict. The container name "/${n}" is already in use` });
      containers.set(n, { name: n, config: JSON.parse(Buffer.concat(chunks).toString()), state: "created" });
      return json(201, { Id: `id-${n}`, Warnings: [] });
    }
    if (req.method === "GET" && url.pathname === "/containers/json") {
      const label = JSON.parse(url.searchParams.get("filters")!).label[0];
      const list = [...containers.values()].filter((c) => label in (c.config.Labels ?? {}));
      return json(200, list.map((c) => ({ Id: `id-${c.name}`, Names: [`/${c.name}`], Labels: c.config.Labels, State: c.state })));
    }
    const c = root === "containers" && name ? (containers.get(name) ?? containers.get(name.replace(/^id-/, ""))) : undefined;
    if (!c) return json(404, { message: `No such container: ${name}` });
    if (req.method === "POST" && action === "start") {
      if (control.failStart) return json(500, { message: "failed to start" });
      if (c.state === "running") return json(304);
      c.state = "running";
      json(204);
      if (control.exitOnStart !== undefined) exit(c.name, control.exitOnStart);
      return;
    }
    if (req.method === "POST" && action === "wait") {
      const condition = url.searchParams.get("condition");
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
      if (condition === "not-running" && c.state !== "running") return res.end(JSON.stringify({ StatusCode: c.exitCode ?? 0 }));
      const list = waiters.get(c.name) ?? [];
      list.push((code) => res.end(JSON.stringify({ StatusCode: code })));
      return void waiters.set(c.name, list);
    }
    if (req.method === "DELETE" && action === undefined) {
      exit(c.name, 137);
      containers.delete(c.name);
      return json(204);
    }
    json(404, { message: "page not found" });
  });
  const socketPath = join(mkdtempSync(join(tmpdir(), "fake-docker-")), "docker.sock");
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    containers,
    calls,
    control,
    /** Ends a running container's process with `code`, as if the runner exited. */
    exit,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Waits stay open until their container exits; the test is over, so they go too.
        server.closeAllConnections();
      }),
  };
}
