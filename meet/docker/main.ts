/**
 * The docker recorder service: the meet-recorder Worker's HTTP contract on any host with Docker or Podman.
 * API listener for the engine, callback listener for runner containers; see README "Self-hosted Meet recorder".
 */
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { MAX_SEGMENT_BYTES, type Store } from "../worker/http.js";
import { systemClock } from "./alarms.js";
import { dockerEngine } from "./docker-engine.js";
import { parseServiceEnv, type ServiceConfig } from "./env.js";
import { httpListener } from "./node-http.js";
import { logJson, recorderService } from "./service.js";
import { FileStateStore } from "./state.js";

/** A job is a few KB plus the bot account session (Playwright storageState), far below this. */
const MAX_API_BODY_BYTES = 1024 * 1024;

function s3Store(s: ServiceConfig["storage"]): Store {
  const client = new S3Client({
    region: s.region,
    endpoint: s.endpoint,
    forcePathStyle: s.forcePathStyle,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
  });
  return async (key, body, contentType) => {
    await client.send(new PutObjectCommand({ Bucket: s.bucket, Key: key, Body: new Uint8Array(body), ContentType: contentType }));
  };
}

async function main(): Promise<void> {
  let config: ServiceConfig;
  try {
    config = parseServiceEnv(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const service = recorderService({
    store: await FileStateStore.open(config.stateDir),
    engine: dockerEngine(config.dockerSocket),
    runner: { image: config.runnerImage, network: config.runnerNetwork, callbackOrigin: config.callbackOrigin },
    putObject: s3Store(config.storage),
    clock: systemClock,
    apiToken: config.apiToken,
    maxConcurrent: config.maxConcurrent,
    log: logJson,
  });
  await service.boot();
  const servers = [
    httpListener(service.api, MAX_API_BODY_BYTES, logJson).listen(config.apiPort),
    httpListener(service.callback, MAX_SEGMENT_BYTES, logJson).listen(config.callbackPort),
  ];
  logJson({ event: "listening", apiPort: config.apiPort, callbackPort: config.callbackPort });
  // Recordings go on in their containers; the next boot re-attaches to them.
  process.once("SIGTERM", () => {
    for (const s of servers) s.close();
    process.exit(0);
  });
}

await main();
