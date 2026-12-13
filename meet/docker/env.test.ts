import { test } from "node:test";
import assert from "node:assert/strict";
import { parseServiceEnv } from "./env.js";

const TOKEN = "r".repeat(40);
const STORAGE = {
  STORAGE_ENDPOINT: "https://storage.example.com",
  STORAGE_BUCKET: "meeting-recordings",
  STORAGE_ACCESS_KEY_ID: "mock-key-id",
  STORAGE_SECRET_ACCESS_KEY: "mock-secret-value",
};
const errorOf = (env: Record<string, string>) => {
  try {
    parseServiceEnv(env);
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};

test("the service runs with the engine's token and storage settings and defaults for the rest", () => {
  assert.deepEqual(parseServiceEnv({ MEET_RECORDER_TOKEN: TOKEN, ...STORAGE }), {
    apiToken: TOKEN,
    apiPort: 8788,
    callbackPort: 8789,
    maxConcurrent: 2,
    stateDir: "./state",
    dockerSocket: "/var/run/docker.sock",
    runnerImage: "everymeet-meet-runner:local",
    runnerNetwork: "meet-runners",
    callbackOrigin: "http://meet-recorder:8789",
    storage: {
      endpoint: "https://storage.example.com",
      region: "auto",
      bucket: "meeting-recordings",
      accessKeyId: "mock-key-id",
      secretAccessKey: "mock-secret-value",
      forcePathStyle: false,
    },
  });
  assert.equal(parseServiceEnv({ MEET_RECORDER_TOKEN: TOKEN, ...STORAGE, MAX_CONCURRENT_RECORDINGS: "4" }).maxConcurrent, 4);
});

test("a missing or bad setting stops the boot, naming every variable and no value", () => {
  const missing = errorOf({});
  for (const name of ["MEET_RECORDER_TOKEN", "STORAGE_ENDPOINT", "STORAGE_BUCKET", "STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY"]) {
    assert.match(missing, new RegExp(`${name}: required`));
  }
  const bad = errorOf({
    ...STORAGE,
    MEET_RECORDER_TOKEN: "short-mock-token",
    STORAGE_ENDPOINT: "minio:9000/mock-endpoint",
    MAX_CONCURRENT_RECORDINGS: "0",
    CALLBACK_ORIGIN: "file:///mock-path",
    RUNNER_IMAGE: "--privileged",
    RUNNER_NETWORK: "host network",
    STORAGE_FORCE_PATH_STYLE: "yes",
  });
  for (const name of ["MEET_RECORDER_TOKEN", "STORAGE_ENDPOINT", "MAX_CONCURRENT_RECORDINGS", "CALLBACK_ORIGIN", "RUNNER_IMAGE", "RUNNER_NETWORK", "STORAGE_FORCE_PATH_STYLE"]) {
    assert.match(bad, new RegExp(`  ${name}: `), name);
  }
  assert.ok(!/mock|privileged|host network/.test(bad), "no value is echoed");
});
