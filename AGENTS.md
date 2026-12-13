# AGENTS.md

Guidance for AI agents working in this repository.

## Project overview

Meeting Minutes Bot is an engine that records a Discord voice channel with one audio track per speaker, or a Google Meet call, uploads the audio to Cloudflare R2 (or any S3-compatible bucket), transcribes it through OpenRouter, and writes meeting minutes (Thai by default) that it reports by webhook.
It serves no web pages: one Hono server answers `/healthz` and the HTTP API under `/api/v1`, and every other path is 404.

Recording flow: an API start (`POST /api/v1/recordings` with `"platform": "discord"`) joins the voice channel and writes one 24 kHz mono PCM track per speaker; the bot has no slash commands.
Every 5 minutes a finished segment is uploaded to R2 as FLAC, so a crash loses at most 5 minutes.
A stop over the API (or an auto-end rule: 2 h "Continue recording?" prompt in the voice channel's chat, empty channel for 3 min, or the start's `maxDurationMin`) stops recording, skips silence, packs each speaker's speech into transcription requests of up to ~2 minutes, interleaves the transcripts by time, generates full and short summaries in the start's `language`, and reports `minutes.ready` by webhook.
If the bot dies mid-meeting, `recoverUnfinished()` closes the meeting at the last heartbeat on restart and processes what it has.

Google Meet calls are recorded without Discord, and only an API client starts one (`POST /api/v1/recordings`).
The recorder runs on Cloudflare Containers (`meet/`), uploads 5-minute FLAC segments to R2 through its Durable Object, and the bot polls it and feeds the same pipeline with one mixed pseudo-participant `meet`.
The self-hosted recorder (`meet/docker/`, compose profile `meet`, `RECORDER_BACKEND=docker`) serves the same recorder API from any Docker or Podman host, with one runner container per recording.
Meet recording is optional and stays off unless `MEET_RECORDER_URL` and `MEET_RECORDER_TOKEN` are set; it needs `API_KEYS`.
The repo is the open-source engine only; accounts, billing, quotas, customer-facing pages, and email belong to a separate hosted service that calls the engine's HTTP API.
That API under `/api/v1` (off unless `API_KEYS` is set) starts, reads, stops, lists, and deletes Meet and Discord recordings for an opaque `ownerId`, serves their artifacts and usage, and offers the source (`GET /api/v1/source`, no key); it reports only through Standard Webhooks signed events from a durable outbox (`docs/api.md`), and a start without a webhook URL is refused so a failed recording notice always reaches the caller.

## Hard constraint: Node 22, not Bun

- The runtime is Node >= 22.12.0 because `@discordjs/voice` needs it for audio receive and Discord's DAVE voice encryption.
- npm and `package-lock.json` are the source of truth (the Dockerfile runs `npm ci`); do not use `bun.lock`.
- Do not rewrite imports or scripts to Bun APIs.

## Build and test commands

```bash
npm install          # install dependencies
npm run dev          # tsx watch with .env, no build step needed
npm run build        # tsc -> dist/
npm start            # node dist/index.js (production)
npm run typecheck    # tsc over src including tests, no emit
npm test             # all suites with node:test, requires ffmpeg on PATH
npm run licenses     # check that every dependency license is AGPL-3.0 compatible (run when dependencies change)
cd meet && npm ci && npm run typecheck && npm test   # the meet-recorder package (Worker + container)
cd meet && npm run meet:login   # one-time bot Google account sign-in (podman)
cd meet && npm run build:bot && npm run build:service   # bundles for the runner image and the docker recorder image
```

- Run `npm run typecheck` and `npm test` (root) and, when `meet/` or `src/meet/protocol.ts` / `src/storage/keys.ts` changed, the same two in `meet/`.
- `meet/docker` tests create unix sockets under `os.tmpdir()`: a repo on an exFAT drive cannot hold sockets.
- There is no linter or CI configured, so these two commands are the quality gate.
- `npm test` needs ffmpeg installed locally; the full suite currently passes in about 3 seconds.

## Architecture map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Entry point: Discord client, HTTP server, signal handling, recovery on boot |
| `src/config.ts` | Zod env schema (fails fast at boot) plus shared constants (24 kHz sample rate, 5-min segments) |
| `src/recorder/` | Discord voice session lifecycle and its API start (session.ts), per-speaker PCM track writer, 5-min FLAC segment uploader |
| `src/pipeline/` | Meeting processing: `plan.ts` (pure planning math), `assemble`, `transcribe`, `summarize`, `run` (orchestrator), `openrouter` (API client) |
| `src/storage/` | `manifest.json` state model, the R2 client, and which stored files are artifacts (artifacts.ts) |
| `src/storage/keys.ts` | R2 key builders, import-free so the Worker can bundle them |
| `src/meet/` | Google Meet side of the bot: MeetSession (poll, webhook notices, manifest, activeMeets), recorder client, VAD, link parsing, shared protocol.ts |
| `src/web/` | The Hono HTTP server (server.ts: security headers, `/healthz`, mounts `/api/v1`), client IP behind the proxy, rate limiter |
| `src/api/` | HTTP API under /api/v1: API keys (clients.ts), routes, Standard Webhooks signatures, durable webhook outbox (outbox.ts, the only webhook I/O is webhook-send.ts), event and Recording view for both platforms (events.ts), recording delete with its usage tombstone (delete.ts), per-recording options and the language list (options.ts), Idempotency-Key claims (idempotency.ts), owner list writes (owner-index.ts) |
| `src/util/` | ffmpeg wrappers, concurrency limiter, logger, meeting ids (pin.ts), time formatting, wav |
| `src/test/setup.ts` | Shared test setup: fake env, in-memory R2, scripted OpenRouter fetch, fake webhook sender (mockWebhooks, sentWebhooks), fake meet recorder |
| `docs/api.md` | The API contract; keep it in step with src/api/ |
| `docs/openapi.yaml` | The same contract in OpenAPI 3.1; `src/api/openapi.test.ts` fails when its routes and the engine's differ, so change it with every route or request field |
| `diag-commands.mts` | Debug script that lists the slash commands Discord still holds for the bot (the engine clears them at boot) |
| `meet/` | Separate npm package: Cloudflare Worker + Durable Object (worker/), the self-hosted docker recorder service sharing worker/core.ts and worker/http.ts (docker/), and the Playwright container runner (bot/) |

## Code style guidelines

- TypeScript strict mode, target ES2023, ESM with NodeNext module resolution.
- Every relative import ends in `.js` (it points at the compiled output); never drop the extension.
- Double quotes, semicolons, 2-space indent, trailing commas.
- No formatter or linter is configured, so match the surrounding code exactly.
- Prefer small hand-rolled utilities over new dependencies (`util/limit.ts` is a tiny p-limit, `util/log.ts` a tiny logger); adding a runtime dependency needs a good reason.
- All environment access goes through `src/config.ts`; add new variables to the zod schema and to `.env.example` in the same change.
- Log through the `logger(scope)` helper, not bare `console.log`.
- Keep pure logic (timeline math, chunk packing, formatting) in I/O-free modules like `pipeline/plan.ts` so it stays unit-testable.
- User-facing strings in Discord posts and the default (`th`) minutes are Thai; keep that consistent and do not switch times to UTC (`util/time.ts` formats Bangkok time on purpose).

## Testing instructions

- Tests use the built-in `node:test` runner with `node:assert/strict`; test files sit next to the code as `*.test.ts`.
- Nothing in the tests talks to real Discord, Cloudflare, or OpenRouter.
- `src/test/setup.ts` provides fake env, an in-memory R2 bucket (`mockR2()`, `r2`, `r2Text`), a scripted OpenRouter (`mockOpenRouter()`, `chatReply`), a fake webhook sender (`mockWebhooks()`, `sentWebhooks`), and a scripted meet-recorder Worker (`fakeMeetRecorder()`).
- Mocking uses `mock.module` from `node:test`, which requires the `--experimental-test-module-mocks` flag already present in the `test` script.
- Call `mockR2()` before dynamically importing (`await import(...)`) any module under test that binds R2 functions at load time; see `pipeline/run.test.ts` for the pattern.
- Call `mockWebhooks()` before dynamically importing any module that delivers webhooks; no test may post a real webhook.
- `pipeline/run.test.ts` is the end-to-end suite: generated tone audio through real ffmpeg, everything else faked.
- New pure helpers get plain unit tests in the `pipeline.test.ts` style; do not mock what can be real.

## Security considerations

- The R2 bucket stays private; audio leaves it only through short-lived presigned URLs from `GET /api/v1/recordings/{id}/artifacts`, which are never logged or put in a webhook.
- Keep the security headers and `Cache-Control: no-store` applied to every response in `web/server.ts`.
- Manifests of older builds still hold a PIN hash, starter and recipient addresses: build every API answer and webhook body field by field (`api/events.ts`), never by spreading a manifest.
- The container publishes the web port on `127.0.0.1` only; Nginx terminates HTTPS, and `TRUST_PROXY=true` is set only behind that trusted proxy.
- Meeting ids are 12 random bytes (base64url); validate them against `SESSION_ID_RE` before use.
- Never commit `.env`, never log tokens or secrets.
- Consent / PDPA: a Discord recording is announced in the voice channel's chat with the fixed Thai/English notice and the source link (a start's `consentMessage` is only an extra line, sent without pings); if that post fails, `recording.notice_failed` goes out. A Meet recording always gets the default notice in the Meet chat first, then the start's `consentMessage` as an extra line, never instead of it. Keep that behavior in any change.
- Recommend an R2 lifecycle rule deleting `meetings/*/segments/` and `meetings/*/debug/` after ~30 days; segments are only crash backups, and Meet failure screenshots in `debug/` can show people.
- The bot-account session file (`MEET_AUTH_STATE_FILE`) is a full Google login credential: never commit it, never log it, never write it to R2, Durable Object storage, or the manifest.
- The docker recorder keeps the job (it holds that session) in memory only and hands it to the runner once over the callback; never put it in container env, args, state files, or logs, and keep runner containers unprivileged (no Privileged, no Binds, all capabilities dropped).
- A Google Meet recording needs only the notice in the Meet chat (Thai/English), not a Discord announcement; if the notice fails, the `recording.notice_failed` webhook is the only fallback and the API caller must tell the participants. Keep both.
- Keep the `MAX_CONCURRENT_RECORDINGS` cap (default 2) and the one-per-Meet-code rule.
- Every real address lives only in `.env`; the repo is public, so code, tests, and docs use placeholders.
- API keys (`API_KEYS`) and `WEBHOOK_SECRET` are secrets: never log them; API keys are compared in constant time and a client sees only its own recordings.
- Webhooks never carry the transcript, the full summary, audio links, or what older manifests hold (PIN hash, addresses).
- Boot warns once for each removed setting still set (`REMOVED` in `config.ts`), naming it and never its value.

## Deployment steps

- Production runs via `docker compose up -d --build` (node:22-slim + ffmpeg, non-root user, healthcheck on `/healthz`).
- The `meeting-data` volume keeps in-progress recordings across restarts; `stop_grace_period: 60s` gives shutdown time to flush the last segment.
- Debug registration with `npx tsx diag-commands.mts`.
- The Meet recorder (`meet/`) deploys separately to Cloudflare from podman; see `## Google Meet recording` in README.md.
- The self-hosted recorder instead: build the bundles in `meet/`, then `docker compose --profile meet build` and `docker compose --profile meet up -d`; see "Self-hosted Meet recorder" in README.md.
- The bot Google account session is mounted read-only from `./secrets` to `/run/secrets/meet` (`MEET_AUTH_STATE_FILE=/run/secrets/meet/meet-auth.json`).

## Gotchas

- Discord does not officially document receiving audio; `@discordjs/voice` supports it, but a Discord change could break it, so pin dependency versions and test voice receive after upgrades.
- The OpenRouter price unit for MAI-Transcribe 2 is unclear; if billing turns out to be per request, raise `maxChunk` in `pipeline/plan.ts` to reduce the call count.
- Local temp audio can reach ~170 MB per speaker-hour; `CLEANUP_LOCAL=true` removes it after posting.
- Every fallback model pair (transcribe, summary) should keep working; do not remove the fallback path.
- Meet DOM texts and selectors live only in `meet/bot/meet-page.ts`; when joins or end detection break after a Meet UI change, start from `failure.png` in R2 and the `wrangler tail` events.
- `src/meet/protocol.ts` and `src/storage/keys.ts` are bundled into the Worker and the container: keep them free of imports.
- A stop over the API returns at once, but the minutes arrive only after the recorder reports the end (up to about a minute later).
- Discord: one recording per server at a time; do not remove that invariant without redesigning storage keys.
- Google Meet: one recording per Meet code, at most `MAX_CONCURRENT_RECORDINGS` Meet recordings in total (default 2; keep it equal to the Worker's `max_instances`); a start right after a recording ended can still fail for up to 30 s while the old container shuts down.
- A recording covers whatever happens in its Meet room until it ends.

## Commits and pull requests

- Use Conventional Commits with short imperative lowercase subjects under 50 characters, for example `fix(recorder): drop on late speaker join`.
- Keep commits scoped to one subsystem (recorder, pipeline, api, web, storage) where practical.
- Commits from outside contributors carry a DCO sign-off (`git commit -s`); maintainers check it before merging.
