import { test } from "node:test";
import assert from "node:assert/strict";
import { apiEnabled, parseConfig } from "./config.js";
import { s3ClientSettings } from "./storage/r2.js";

const mockStorage = {
  STORAGE_ENDPOINT: "https://storage.example.com", STORAGE_BUCKET: "mock-bucket",
  STORAGE_ACCESS_KEY_ID: "mock-access-key-id", STORAGE_SECRET_ACCESS_KEY: "mock-secret-access-key",
};
const baseWithoutStorage = { OPENROUTER_API_KEY: "x" };
const base = { ...mockStorage, ...baseWithoutStorage };
const mockR2Aliases = {
  R2_ACCOUNT_ID: "mockaccount", R2_ACCESS_KEY_ID: "mock-r2-key-id", R2_SECRET_ACCESS_KEY: "mock-r2-secret", R2_BUCKET: "mock-r2-bucket",
};
const recorder = { MEET_RECORDER_URL: "https://meet-recorder.example.com", MEET_RECORDER_TOKEN: "m".repeat(40) };
const KEY = "k".repeat(40);
/** A Discord-only engine: the bot starts recordings over the API only. */
const discord = { DISCORD_TOKEN: "x", API_KEYS: `service:${KEY}` };
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const errorOf = (env: Record<string, string>) => {
  try {
    parseConfig(env);
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};

test("an engine with only the API needs no Discord app and no email sender, and Google Meet recording needs API_KEYS", () => {
  const apiOnly = parseConfig({ ...base, ...recorder, API_KEYS: `service:${KEY}` });
  assert.equal(apiEnabled(apiOnly), true);
  assert.match(errorOf({ ...base, ...recorder }), /API_KEYS: MEET_RECORDER_URL is set but API_KEYS is empty; set API_KEYS or unset MEET_RECORDER_URL/);
  assert.match(errorOf({ ...base, API_KEYS: `service:${KEY}` }), /API_KEYS: the API starts recordings: set MEET_RECORDER_URL and MEET_RECORDER_TOKEN, or DISCORD_TOKEN/);
  assert.match(errorOf(base), /nothing to run/);
  assert.equal(errorOf({ ...base, ...discord }), "", "a Discord-only engine is fine");
  assert.match(errorOf({ ...base, DISCORD_TOKEN: "x" }), /API_KEYS: DISCORD_TOKEN is set but API_KEYS is empty; Discord recordings start only over the API/);
});

test("bad API keys and webhook settings are refused, and the message never contains a key", () => {
  const msg = errorOf({ ...base, ...recorder, API_KEYS: `service:${KEY},oops:tooshort` });
  assert.match(msg, /API_KEYS: entry 2 is not <name>:<key>/);
  assert.ok(!msg.includes("tooshort") && !msg.includes(KEY));
  const withApi = { ...base, ...recorder, API_KEYS: `service:${KEY}` };
  assert.match(errorOf({ ...withApi, WEBHOOK_URL: "https://service.example.com/h" }), /WEBHOOK_SECRET: webhooks are signed/);
  assert.match(errorOf({ ...withApi, WEBHOOK_URL: "http://service.example.com/h", WEBHOOK_SECRET: SECRET }), /WEBHOOK_URL: must be https/);
  const typo = errorOf({ ...withApi, WEBHOOK_URL: "not a url/secret-token", WEBHOOK_SECRET: SECRET });
  assert.match(typo, /Invalid environment configuration[\s\S]*WEBHOOK_URL/, "a listed problem, not a crash");
  assert.ok(!typo.includes("secret-token"), "the value is never echoed");
  assert.equal(errorOf({ ...withApi, WEBHOOK_URL: "http://localhost:9999/h", WEBHOOK_SECRET: SECRET }), "");
});

test("the old R2_* names still configure Cloudflare R2, with a deprecation warning for each", () => {
  const c = parseConfig({ ...baseWithoutStorage, ...discord, ...mockR2Aliases });
  assert.deepEqual(s3ClientSettings(c), {
    region: "auto",
    endpoint: "https://mockaccount.r2.cloudflarestorage.com",
    forcePathStyle: false,
    credentials: { accessKeyId: "mock-r2-key-id", secretAccessKey: "mock-r2-secret" },
  });
  assert.equal(c.STORAGE_BUCKET, "mock-r2-bucket");
  assert.ok(c.deprecationWarnings.some((w) => w.includes("R2_ACCOUNT_ID") && w.includes("STORAGE_ENDPOINT")));
  assert.ok(c.deprecationWarnings.every((w) => !w.includes("mock")), "warnings never carry a value");
  assert.deepEqual(parseConfig({ ...base, ...discord }).deprecationWarnings, []);
});

test("an old .env that still sets removed settings boots, with one warning per set setting that names it but never its value", () => {
  const c = parseConfig({
    ...base,
    ...discord,
    RESEND_API_KEY: "re_mock-resend-value",
    ALLOWED_EMAILS: "@mock-domain.example.com",
    SESSION_SECRET: "",
    DISCORD_CLIENT_ID: "mock-app-id",
    MINUTES_CHANNEL_NAME: "mock-minutes",
  });
  assert.deepEqual(c.deprecationWarnings, [
    "ALLOWED_EMAILS is no longer used and is ignored",
    "RESEND_API_KEY is no longer used and is ignored",
    "DISCORD_CLIENT_ID is no longer used and is ignored",
    "MINUTES_CHANNEL_NAME is no longer used and is ignored",
  ]);
  assert.ok(c.deprecationWarnings.every((w) => !w.includes("mock")), "no value");
});

test("an explicit STORAGE_* setting wins over its R2_* alias", () => {
  const c = parseConfig({ ...base, ...discord, ...mockR2Aliases });
  assert.equal(c.STORAGE_ENDPOINT, "https://storage.example.com");
  assert.equal(c.STORAGE_BUCKET, "mock-bucket");
  assert.equal(c.STORAGE_SECRET_ACCESS_KEY, "mock-secret-access-key");
});

test("AWS S3 uses its regional endpoint and virtual-hosted addressing", () => {
  const c = parseConfig({
    ...base, ...discord, STORAGE_ENDPOINT: "https://s3.us-east-1.amazonaws.com", STORAGE_REGION: "us-east-1",
  });
  assert.deepEqual(s3ClientSettings(c), {
    region: "us-east-1",
    endpoint: "https://s3.us-east-1.amazonaws.com",
    forcePathStyle: false,
    credentials: { accessKeyId: "mock-access-key-id", secretAccessKey: "mock-secret-access-key" },
  });
});

test("MinIO on a plain http host gets path-style addressing only when asked with \"true\"", () => {
  const minio = { ...base, ...discord, STORAGE_ENDPOINT: "http://minio:9000" };
  const pathStyle = s3ClientSettings(parseConfig({ ...minio, STORAGE_FORCE_PATH_STYLE: "true" }));
  assert.equal(pathStyle.endpoint, "http://minio:9000");
  assert.equal(pathStyle.forcePathStyle, true);
  assert.equal(s3ClientSettings(parseConfig({ ...minio, STORAGE_FORCE_PATH_STYLE: "false" })).forcePathStyle, false);
  assert.match(errorOf({ ...minio, STORAGE_FORCE_PATH_STYLE: "yes" }), /STORAGE_FORCE_PATH_STYLE/);
});

test("a missing or wrong storage setting is named in the boot error", () => {
  assert.match(errorOf({ ...base, ...discord, STORAGE_SECRET_ACCESS_KEY: "" }), /Invalid environment configuration[\s\S]*STORAGE_SECRET_ACCESS_KEY/);
  assert.match(errorOf({ ...baseWithoutStorage, ...discord }), /STORAGE_ENDPOINT[\s\S]*STORAGE_BUCKET/);
  const wrong = errorOf({ ...base, ...discord, STORAGE_ENDPOINT: "not a url/mock-typo" });
  assert.match(wrong, /STORAGE_ENDPOINT/);
  assert.ok(!wrong.includes("mock-typo"), "the value is never echoed");
  for (const bad of ["minio:9000", "ftp://storage.example.com", "https://"]) {
    assert.match(errorOf({ ...base, ...discord, STORAGE_ENDPOINT: bad }), /STORAGE_ENDPOINT/, bad);
  }
});

test("artifact links last 900 s unless ARTIFACT_URL_TTL_SEC sets 60 s to 7 days, and anything else stops the boot", () => {
  const withApi = { ...base, ...recorder, API_KEYS: `service:${KEY}` };
  assert.equal(parseConfig(withApi).ARTIFACT_URL_TTL_SEC, 900);
  assert.equal(parseConfig({ ...withApi, ARTIFACT_URL_TTL_SEC: "" }).ARTIFACT_URL_TTL_SEC, 900);
  assert.equal(parseConfig({ ...withApi, ARTIFACT_URL_TTL_SEC: "60" }).ARTIFACT_URL_TTL_SEC, 60);
  assert.equal(parseConfig({ ...withApi, ARTIFACT_URL_TTL_SEC: "604800" }).ARTIFACT_URL_TTL_SEC, 604_800);
  for (const bad of ["59", "604801", "90.5", "soon"]) {
    assert.match(errorOf({ ...withApi, ARTIFACT_URL_TTL_SEC: bad }), /Invalid environment configuration[\s\S]*ARTIFACT_URL_TTL_SEC/, bad);
  }
});

test("at most 2 Google Meet recordings run at once unless MAX_CONCURRENT_RECORDINGS sets another count, and a bad count stops the boot", () => {
  const withApi = { ...base, ...recorder, API_KEYS: `service:${KEY}` };
  assert.equal(parseConfig(withApi).MAX_CONCURRENT_RECORDINGS, 2);
  assert.equal(parseConfig({ ...withApi, MAX_CONCURRENT_RECORDINGS: "" }).MAX_CONCURRENT_RECORDINGS, 2);
  assert.equal(parseConfig({ ...withApi, MAX_CONCURRENT_RECORDINGS: "5" }).MAX_CONCURRENT_RECORDINGS, 5);
  for (const bad of ["0", "1.5", "many"]) {
    assert.match(errorOf({ ...withApi, MAX_CONCURRENT_RECORDINGS: bad }), /Invalid environment configuration[\s\S]*MAX_CONCURRENT_RECORDINGS/, bad);
  }
});

test("RECORDER_BACKEND is cloudflare unless set to docker, which points MEET_RECORDER_URL at the compose recorder, and any other value stops the boot", () => {
  const meet = { ...base, MEET_RECORDER_TOKEN: "m".repeat(40), API_KEYS: `service:${KEY}` };
  const cloudflare = parseConfig({ ...base, ...discord });
  assert.equal(cloudflare.RECORDER_BACKEND, "cloudflare");
  assert.equal(cloudflare.MEET_RECORDER_URL, undefined, "Google Meet stays off");
  const docker = parseConfig({ ...meet, RECORDER_BACKEND: "docker" });
  assert.equal(docker.RECORDER_BACKEND, "docker");
  assert.equal(docker.MEET_RECORDER_URL, "http://meet-recorder:8788");
  assert.equal(parseConfig({ ...meet, RECORDER_BACKEND: "docker", MEET_RECORDER_URL: "http://recorder.internal:9000" }).MEET_RECORDER_URL, "http://recorder.internal:9000");
  assert.match(errorOf({ ...meet, RECORDER_BACKEND: "docker", MEET_RECORDER_TOKEN: "" }), /MEET_RECORDER_TOKEN: set MEET_RECORDER_URL and MEET_RECORDER_TOKEN together/);
  const bad = errorOf({ ...base, ...discord, RECORDER_BACKEND: "kubernetes-mock" });
  assert.match(bad, /Invalid environment configuration[\s\S]*RECORDER_BACKEND/);
  assert.ok(!bad.includes("kubernetes-mock"), "the value is never echoed");
});
