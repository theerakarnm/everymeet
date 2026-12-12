/**
 * docs/openapi.yaml and the routes of /api/v1 must agree in both directions, so a generated client never misses a
 * route and never calls one that does not exist; the start request's newer fields must be in the schema too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import "../test/setup.js";

const { createApp } = await import("../web/server.js");
const { LANGUAGE_TAGS, SUMMARY_LEVELS } = await import("./options.js");

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];
const spec = parse(readFileSync(new URL("../../docs/openapi.yaml", import.meta.url), "utf8"));
const app = createApp({ startMeet: async () => { throw new Error("not used"); } });

/** "METHOD /path" of every endpoint the engine serves under /api/v1, in OpenAPI path syntax; middleware and the 404 catch-all are left out. */
const served = new Set(
  app.routes
    .filter((r) => r.method !== "ALL" && r.path.startsWith("/api/v1/"))
    .map((r) => `${r.method} ${r.path.slice("/api/v1".length).replace(/:(\w+)/g, "{$1}")}`),
);
const documented = new Set(
  Object.entries(spec.paths as Record<string, Record<string, unknown>>).flatMap(([path, item]) =>
    Object.keys(item).filter((k) => METHODS.includes(k)).map((method) => `${method.toUpperCase()} ${path}`),
  ),
);

test("docs/openapi.yaml is OpenAPI 3.1", () => {
  assert.match(spec.openapi, /^3\.1\./);
});

test("every route the engine serves is in docs/openapi.yaml", () => {
  assert.ok(served.size >= 8, `found the routes: ${[...served].join(", ")}`);
  assert.deepEqual([...served].filter((r) => !documented.has(r)), []);
});

test("every route in docs/openapi.yaml is served by the engine", () => {
  assert.deepEqual([...documented].filter((r) => !served.has(r)), []);
});

test("the start request schema lists every per-recording field, with the engine's own language and level lists", () => {
  const fields = spec.components.schemas.StartFields.properties;
  for (const name of ["language", "summaryLevel", "summaryInstructions", "consentMessage", "maxDurationMin", "webhookUrl", "metadata"]) {
    assert.ok(fields[name], name);
  }
  assert.deepEqual(fields.language.enum, [...LANGUAGE_TAGS]);
  assert.deepEqual(fields.summaryLevel.enum, [...SUMMARY_LEVELS]);
  const discord = spec.components.schemas.StartDiscord.allOf[1].properties;
  assert.ok(discord.guildId && discord.channelId && discord.platform);
  const start = spec.paths["/recordings"].post;
  assert.ok(start.parameters.some((p: { name: string; in: string }) => p.name === "Idempotency-Key" && p.in === "header"));
});
