/** The docker recorder service's settings, parsed once at boot. */
export interface ServiceConfig {
  /** The engine's MEET_RECORDER_TOKEN; a secret. */
  apiToken: string;
  apiPort: number;
  callbackPort: number;
  maxConcurrent: number;
  stateDir: string;
  dockerSocket: string;
  runnerImage: string;
  runnerNetwork: string;
  /** Origin of the callback listener as runner containers reach it. */
  callbackOrigin: string;
  storage: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
}

type Env = Record<string, string | undefined>;

/**
 * Reads the service environment, with the engine's names where they mean the same thing (MEET_RECORDER_TOKEN,
 * STORAGE_*, MAX_CONCURRENT_RECORDINGS), so one .env serves both. Throws naming every bad variable, never a value.
 */
export function parseServiceEnv(env: Env): ServiceConfig {
  const problems: string[] = [];
  /** Empty means unset, as in the engine. */
  const read = (name: string, fallback?: string): string => {
    const value = env[name] || fallback;
    if (value === undefined) problems.push(`${name}: required`);
    return value ?? "";
  };
  const check = (name: string, value: string, ok: boolean, rule: string) => {
    if (!ok) problems.push(`${name}: ${rule}`);
    return value;
  };
  const httpUrl = (name: string, fallback?: string) => {
    const value = read(name, fallback);
    const ok = value === "" || (URL.canParse(value) && /^https?:$/.test(new URL(value).protocol));
    return check(name, value.replace(/\/+$/, ""), ok, "must be an http(s) URL");
  };
  const count = (name: string, fallback: string, min: number, max: number) => {
    const value = read(name, fallback);
    const n = Number(value);
    check(name, value, /^\d+$/.test(value) && n >= min && n <= max, `must be a whole number from ${min} to ${max}`);
    return n;
  };
  const matches = (name: string, fallback: string, rule: RegExp, what: string) => {
    const value = read(name, fallback);
    return check(name, value, rule.test(value), `must be ${what}`);
  };
  const token = read("MEET_RECORDER_TOKEN");
  const pathStyle = read("STORAGE_FORCE_PATH_STYLE", "false");
  const config: ServiceConfig = {
    apiToken: check("MEET_RECORDER_TOKEN", token, token === "" || token.length >= 32, "must be at least 32 characters"),
    apiPort: count("API_PORT", "8788", 1, 65_535),
    callbackPort: count("CALLBACK_PORT", "8789", 1, 65_535),
    maxConcurrent: count("MAX_CONCURRENT_RECORDINGS", "2", 1, 1_000),
    stateDir: read("STATE_DIR", "./state"),
    dockerSocket: read("DOCKER_SOCKET", "/var/run/docker.sock"),
    runnerImage: matches("RUNNER_IMAGE", "everymeet-meet-runner:local", /^\w[\w.\-/:@]*$/, "an image reference"),
    runnerNetwork: matches("RUNNER_NETWORK", "meet-runners", /^\w[\w.-]*$/, "a network name"),
    callbackOrigin: httpUrl("CALLBACK_ORIGIN", "http://meet-recorder:8789"),
    storage: {
      endpoint: httpUrl("STORAGE_ENDPOINT"),
      region: read("STORAGE_REGION", "auto"),
      bucket: read("STORAGE_BUCKET"),
      accessKeyId: read("STORAGE_ACCESS_KEY_ID"),
      secretAccessKey: read("STORAGE_SECRET_ACCESS_KEY"),
      forcePathStyle: check("STORAGE_FORCE_PATH_STYLE", pathStyle, pathStyle === "true" || pathStyle === "false", 'must be "true" or "false"') === "true",
    },
  };
  if (problems.length > 0) throw new Error(`Invalid environment configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return config;
}
