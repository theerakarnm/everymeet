import { after, test } from "node:test";
import assert from "node:assert/strict";
import { containerName, DockerApiError, dockerEngine, launchRunner, RECORDING_LABEL, type RunnerSettings } from "./docker-engine.js";
import { fakeDockerDaemon } from "./fakes.js";
import { parseRecordingId } from "./recording-id.js";

const daemon = await fakeDockerDaemon();
after(() => daemon.close());
const engine = dockerEngine(daemon.socketPath);
const SETTINGS: RunnerSettings = { image: "everymeet-meet-runner:local", network: "meet-runners", callbackOrigin: "http://meet-recorder:8789" };
const TOKEN = "t".repeat(43);
const id = (raw: string) => parseRecordingId(raw)!;

test("a runner container gets no privileges, no host paths, resource caps, the recording label, and only the callback URL and token", async () => {
  await launchRunner(engine, SETTINGS, id("rec1"), TOKEN);
  const c = daemon.containers.get("everymeet-recording-rec1")!;
  assert.equal(c.state, "running");
  assert.equal(c.config.Image, "everymeet-meet-runner:local");
  assert.deepEqual(c.config.Env, ["CALLBACK_BASE_URL=http://meet-recorder:8789/callback/rec1", `CALLBACK_TOKEN=${TOKEN}`]);
  assert.deepEqual(c.config.Labels, { [RECORDING_LABEL]: "rec1" });
  const host = c.config.HostConfig;
  assert.equal(host.NetworkMode, "meet-runners");
  assert.equal(host.Privileged, false);
  assert.deepEqual(host.CapDrop, ["ALL"]);
  assert.equal(host.CapAdd, undefined);
  assert.equal(host.Binds, undefined);
  assert.equal(host.Mounts, undefined);
  assert.equal(host.AutoRemove, false);
  assert.ok(host.Memory > 0 && host.PidsLimit > 0 && host.ShmSize > 0);
  assert.deepEqual(host.SecurityOpt, ["no-new-privileges"]);
  assert.deepEqual(daemon.calls.slice(-3), [
    "POST /containers/create",
    "POST /containers/everymeet-recording-rec1/wait",
    "POST /containers/everymeet-recording-rec1/start",
  ]);
});

test("a container that exits right after its start still reports its exit code", async () => {
  daemon.control.exitOnStart = 3;
  try {
    const { exited } = await launchRunner(engine, SETTINGS, id("rec2"), TOKEN);
    assert.equal(await exited, 3);
  } finally {
    daemon.control.exitOnStart = undefined;
  }
});

test("a running container reports its exit code when the runner ends", async () => {
  const { exited } = await launchRunner(engine, SETTINGS, id("rec3"), TOKEN);
  daemon.exit(containerName(id("rec3")), 0);
  assert.equal(await exited, 0);
});

test("a failed start reaches the caller with the daemon's message", async () => {
  daemon.control.failStart = true;
  try {
    await assert.rejects(launchRunner(engine, SETTINGS, id("rec4"), TOKEN), (err) => err instanceof DockerApiError && err.status === 500 && /failed to start/.test(err.message));
  } finally {
    daemon.control.failStart = false;
  }
  await engine.removeContainer(containerName(id("rec4")));
});

test("the recording containers are listed with their state, and removing one twice is fine", async () => {
  await launchRunner(engine, SETTINGS, id("rec5"), TOKEN);
  daemon.containers.set("unrelated", { name: "unrelated", config: { Labels: {} }, state: "running" });
  daemon.exit(containerName(id("rec3")), 0);
  const listed = await engine.listRecordingContainers();
  assert.deepEqual(listed.filter((c) => ["rec3", "rec5"].includes(c.recordingId)).sort((a, b) => a.recordingId.localeCompare(b.recordingId)), [
    { containerId: "id-everymeet-recording-rec3", recordingId: "rec3", running: false },
    { containerId: "id-everymeet-recording-rec5", recordingId: "rec5", running: true },
  ]);
  assert.ok(!listed.some((c) => c.recordingId === "unrelated"));
  await engine.removeContainer(containerName(id("rec5")));
  await engine.removeContainer(containerName(id("rec5")));
  assert.equal(daemon.containers.has(containerName(id("rec5"))), false);
});
