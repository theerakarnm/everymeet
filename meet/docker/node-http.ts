import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Log } from "./service.js";

/** The body, or "too large" once it passes `max` bytes (by its declared length or while reading). */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | "too large"> {
  if (Number(req.headers["content-length"] ?? 0) > max) return "too large";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Leaving the loop destroys the request: a sender that hid the size gets a reset, not an answer.
    if (size > max) return "too large";
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, body: Buffer): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = req.method ?? "GET";
  // A fixed origin: handlers read only the path, never the Host header.
  return new Request(`http://localhost${req.url ?? "/"}`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : new Uint8Array(body) });
}

async function respond(req: IncomingMessage, res: ServerResponse, handler: (r: Request) => Promise<Response>, max: number): Promise<void> {
  const body = await readBody(req, max);
  if (body === "too large") {
    // Node reads and drops the rest of the body, so the client gets this answer instead of a reset connection.
    res.writeHead(413).end("too large");
    return;
  }
  const response = await handler(toRequest(req, body));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/**
 * A node:http server for a fetch-style handler, with every body capped at `maxBodyBytes`. A failure answers 500,
 * so a runner retries, and is logged by its message only: never the URL, the headers or the body.
 */
export function httpListener(handler: (r: Request) => Promise<Response>, maxBodyBytes: number, log: Log): Server {
  return createServer((req, res) => {
    respond(req, res, handler, maxBodyBytes).catch((err: unknown) => {
      log({ event: "request failed", method: req.method, error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) res.writeHead(500).end("internal error");
      else res.destroy();
    });
  });
}
