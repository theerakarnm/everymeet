import { request } from "node:http";
import type { RecordingId } from "./recording-id.js";

/** Docker label that marks a runner container and names its recording. */
export const RECORDING_LABEL = "everymeet.recording";

/** Chromium plus a Meet call stay well under this; the cap keeps one call from starving the host. */
const RUNNER_MEMORY_BYTES = 4 * 1024 ** 3;
const RUNNER_PIDS_LIMIT = 1024;
/** Chromium runs with --disable-dev-shm-usage; Xvfb and PulseAudio still share memory through /dev/shm. */
const RUNNER_SHM_BYTES = 512 * 1024 ** 2;

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Docker API answered ${status}: ${message}`);
  }
}

export interface RecordingContainer {
  /** The container id; removeContainer takes it like a name. */
  containerId: string;
  /** The label value as found, not yet checked against the id rule. */
  recordingId: string;
  running: boolean;
}

/** The Docker Engine API calls the recorder makes. Containers are addressed by name, so nothing has to store their ids. */
export interface DockerEngine {
  createContainer(name: string, config: object): Promise<void>;
  /** Resolves once the daemon has registered the wait; `exited` then settles with the exit code. */
  waitContainer(name: string, condition: "next-exit" | "not-running"): Promise<{ exited: Promise<number> }>;
  startContainer(name: string): Promise<void>;
  /** Kills and removes the container (by name or id); one that is already gone counts as removed. */
  removeContainer(nameOrId: string): Promise<void>;
  listRecordingContainers(): Promise<RecordingContainer[]>;
}

interface Reply {
  status: number;
  /** The parsed JSON body, or undefined when there is none. */
  body: unknown;
}

const messageOf = (body: unknown): string =>
  typeof body === "object" && body !== null && "message" in body && typeof body.message === "string" ? body.message : "no message";

/** Docker Engine API over the daemon's unix socket with node:http (no client library). */
export function dockerEngine(socketPath: string): DockerEngine {
  /** Sends one request; `onHeaders` runs when the status line arrives, before the body. */
  const call = (method: string, path: string, body?: object, onHeaders?: () => void): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        { socketPath, method, path, headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
        (res) => {
          onHeaders?.();
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            try {
              resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  const expect = async (reply: Promise<Reply>, ok: readonly number[]): Promise<unknown> => {
    const { status, body } = await reply;
    if (!ok.includes(status)) throw new DockerApiError(status, messageOf(body));
    return body;
  };
  const name = (n: string) => encodeURIComponent(n);

  return {
    async createContainer(n, config) {
      await expect(call("POST", `/containers/create?name=${name(n)}`, config), [201]);
    },
    waitContainer(n, condition) {
      return new Promise((registered, reject) => {
        // The daemon answers the status line as soon as the wait is in place and the body when the container exits.
        const reply = call("POST", `/containers/${name(n)}/wait?condition=${condition}`, undefined, () => registered({ exited }));
        const exited = expect(reply, [200]).then((body) => {
          if (typeof body === "object" && body !== null && "StatusCode" in body && typeof body.StatusCode === "number") return body.StatusCode;
          throw new Error("Docker API wait answer has no StatusCode");
        });
        reply.catch((err: unknown) => {
          // Before the wait is in place nobody holds `exited`; the error reaches the caller here instead.
          exited.catch(() => undefined);
          reject(err);
        });
      });
    },
    async startContainer(n) {
      await expect(call("POST", `/containers/${name(n)}/start`), [204, 304]);
    },
    async removeContainer(n) {
      await expect(call("DELETE", `/containers/${name(n)}?force=true`), [204, 404]);
    },
    async listRecordingContainers() {
      const filters = encodeURIComponent(JSON.stringify({ label: [RECORDING_LABEL] }));
      const body = await expect(call("GET", `/containers/json?all=true&filters=${filters}`), [200]);
      if (!Array.isArray(body)) throw new Error("Docker API container list is not a list");
      return body.flatMap((c: unknown) => {
        if (typeof c !== "object" || c === null || !("Id" in c) || !("Labels" in c) || !("State" in c)) return [];
        const labels = c.Labels;
        const recordingId = typeof labels === "object" && labels !== null && RECORDING_LABEL in labels ? labels[RECORDING_LABEL] : undefined;
        return typeof recordingId === "string" && typeof c.Id === "string" ? [{ containerId: c.Id, recordingId, running: c.State === "running" }] : [];
      });
    },
  };
}

export const containerName = (id: RecordingId): string => `everymeet-recording-${id}`;

/** Where runner containers come from and how they reach the recorder; from the service environment, never a request. */
export interface RunnerSettings {
  image: string;
  network: string;
  /** Origin of the callback listener as runners see it, for example http://meet-recorder:8789. */
  callbackOrigin: string;
}

/**
 * The create request of a recording's runner: no privileges, no host paths, every capability dropped (Chromium runs
 * without its sandbox, as Playwright starts it by default), resource caps, and only the callback URL and token in env.
 */
export function runnerContainerConfig(settings: RunnerSettings, id: RecordingId, token: string): object {
  return {
    Image: settings.image,
    Env: [`CALLBACK_BASE_URL=${settings.callbackOrigin}/callback/${id}`, `CALLBACK_TOKEN=${token}`],
    Labels: { [RECORDING_LABEL]: id },
    HostConfig: {
      NetworkMode: settings.network,
      Privileged: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: RUNNER_MEMORY_BYTES,
      MemorySwap: RUNNER_MEMORY_BYTES,
      PidsLimit: RUNNER_PIDS_LIMIT,
      ShmSize: RUNNER_SHM_BYTES,
      // Removed by the recorder after the wait returns, so an exit right after start is never lost.
      AutoRemove: false,
    },
  };
}

/** Creates and starts a recording's runner; `exited` settles with its exit code. */
export async function launchRunner(
  engine: DockerEngine,
  settings: RunnerSettings,
  id: RecordingId,
  token: string,
): Promise<{ exited: Promise<number> }> {
  const n = containerName(id);
  await engine.createContainer(n, runnerContainerConfig(settings, id, token));
  // Registered before the start, so even a container that exits at once reports its code.
  const { exited } = await engine.waitContainer(n, "next-exit");
  try {
    await engine.startContainer(n);
  } catch (err) {
    // The start error is what the caller gets; the wait just ends when the container is removed.
    exited.catch(() => undefined);
    throw err;
  }
  return { exited };
}
