import { readFileSync } from "node:fs";
import { CALLBACK_HOST, type EventReply, type RunnerEvent } from "../../src/meet/protocol.js";
import { sleep } from "./human.js";

/** Where the runner reports and the headers that prove which recording it is. */
export interface CallbackTarget {
  /** The job comes from this URL (docker recorder) instead of stdin (Cloudflare). */
  jobOverHttp: boolean;
  origin: string;
  headers: Record<string, string>;
}

/**
 * On Cloudflare, plain http to CALLBACK_HOST reaches this recording's Durable Object (interceptOutboundHttp).
 * The docker recorder sets CALLBACK_BASE_URL and a per-recording CALLBACK_TOKEN instead.
 */
export function callbackTarget(env: NodeJS.ProcessEnv): CallbackTarget {
  const base = env.CALLBACK_BASE_URL;
  if (!base) return { jobOverHttp: false, origin: `http://${CALLBACK_HOST}`, headers: {} };
  if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) throw new Error("CALLBACK_BASE_URL must be an http(s) URL");
  if (!env.CALLBACK_TOKEN) throw new Error("CALLBACK_TOKEN must be set with CALLBACK_BASE_URL");
  return { jobOverHttp: true, origin: base.replace(/\/+$/, ""), headers: { authorization: `Bearer ${env.CALLBACK_TOKEN}` } };
}

async function send(path: string, init: RequestInit, attempts: number): Promise<Response> {
  const target = callbackTarget(process.env);
  const headers = { ...init.headers, ...target.headers };
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${target.origin}${path}`, { ...init, headers, signal: AbortSignal.timeout(60_000) });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status} for ${path}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      last = err;
    }
    if (i < attempts - 1) await sleep(1_000 * 2 ** i);
  }
  throw last;
}

/** The job as JSON text; the docker recorder hands it out once and keeps it out of the container's env and args. */
export async function fetchJob(): Promise<string> {
  return (await send("/job", { method: "GET" }, 3)).text();
}

export async function sendEvent(e: RunnerEvent): Promise<EventReply> {
  const res = await send(
    "/event",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e) },
    e.type === "ended" ? 5 : 2,
  );
  return (await res.json()) as EventReply;
}

export async function uploadSegment(index: number, samples: number, flacPath: string): Promise<void> {
  await send(
    `/segments/${index}`,
    { method: "PUT", headers: { "content-type": "audio/flac", "x-samples": String(samples) }, body: readFileSync(flacPath) },
    5,
  );
}

export async function uploadDebug(name: string, png: Buffer): Promise<void> {
  await send(`/debug/${name}`, { method: "PUT", headers: { "content-type": "image/png" }, body: new Uint8Array(png) }, 1);
}
