# Meeting Minutes Bot

Meeting minutes engine that records a Discord voice channel per speaker or a Google Meet call, uploads the audio to Cloudflare R2 (or any S3-compatible bucket), transcribes it with OpenRouter, and writes meeting minutes (Thai by default).
A program starts every recording over its HTTP API and gets the minutes back by webhook and API reads.
This repo is the open-source engine (AGPL-3.0) that anyone can self-host.
It serves no web pages: accounts, billing, playback pages and email belong to a hosted service that uses the HTTP API.

## How it works

```
POST /api/v1/recordings ──► bot joins voice ──► per-speaker 24 kHz tracks on one shared timeline (silence kept)
                             │                  └─ every 5 min: finished segment ─► FLAC ─► R2   (crash safety)
                             │
   auto-end rules: 2h "Continue recording?" button (5 min to click) · channel empty 3 min · maxDurationMin
                             ▼
POST .../stop ──► per-speaker .ogg + mixed .mp3 ─► R2
              ──► transcription per speaker (MAI-Transcribe 2, fallback Gemini 3.5 Transcribe)
              ──► transcript interleaved by time: [00:12:03] Name: ...
              ──► full summary + short summary (<1500 chars) (Sonnet 5.5, fallback GPT-6.1 Sol Pro)
              ──► webhook minutes.ready; GET .../artifacts serves the files
```

**Why per-speaker transcription works well:** Discord gives one audio stream per user, so names come for free and nobody's speech is mixed with another's. Each speaker's speech is packed into requests of up to ~2 minutes (silence skipped, original timestamps remembered), so a 1-hour meeting with 4 people needs roughly 30-40 transcription calls rather than hundreds.

**Finished minutes:** every recording reports by webhook, and the API caller reads the summaries, the transcript and short-lived audio links from `GET /api/v1/recordings/{id}/artifacts`.
The bucket stays private.

**Crash recovery:** if the bot dies mid-meeting, on restart it closes the meeting at the last heartbeat (every 15 s), processes what it has, and marks it with the end code `recorder_lost`. Meetings that were mid-processing are retried.

## Self-hosting

Anyone can run the engine on their own server.
It is one Node process (Docker image) plus an R2 bucket.
For Google Meet it also needs a recorder: the one in `meet/` on Cloudflare, or the self-hosted recorder that runs next to the engine on any host with Docker or Podman.
Turn on only the surfaces you need.

### What each surface needs

| Surface | Needs |
|---|---|
| Every surface | An R2 bucket and an OpenRouter key |
| Discord over the HTTP API | A Discord bot and `API_KEYS`; for webhooks `WEBHOOK_SECRET` and `WEBHOOK_URL` (or a `webhookUrl` per start) |
| Google Meet over the HTTP API | A recorder (the `meet/` Worker on Cloudflare Containers, or the self-hosted recorder of the compose profile `meet`) and `API_KEYS`; for webhooks `WEBHOOK_SECRET` and `WEBHOOK_URL` (or a `webhookUrl` per start) |

Discord is optional: a Meet-only engine leaves `DISCORD_TOKEN` empty, and a Discord-only engine leaves `MEET_RECORDER_URL` empty.

### Minimal `.env` per surface

Start from `.env.example`; every value below is a placeholder.
All surfaces:

```bash
STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
STORAGE_BUCKET=meeting-recordings
STORAGE_ACCESS_KEY_ID=<r2-access-key-id>
STORAGE_SECRET_ACCESS_KEY=<r2-secret-access-key>
OPENROUTER_API_KEY=<openrouter-key>
```

Discord over the HTTP API (with `API_KEYS`, `WEBHOOK_SECRET` and `WEBHOOK_URL` as below):

```bash
DISCORD_TOKEN=<bot-token>
```

Google Meet over the HTTP API (with the self-hosted recorder, set `RECORDER_BACKEND=docker` instead of `MEET_RECORDER_URL`):

```bash
MEET_RECORDER_URL=https://everymeet-meet-recorder.<subdomain>.workers.dev
MEET_RECORDER_TOKEN=<openssl rand -base64 48>
MEET_AUTH_STATE_FILE=/run/secrets/meet/meet-auth.json
API_KEYS=service:<openssl rand -base64 36 | tr '+/' '-_' | tr -d '='>
WEBHOOK_SECRET=<echo "whsec_$(openssl rand -base64 32)">
WEBHOOK_URL=https://service.example.com/webhooks/everymeet
```

The engine checks these rules at boot and names every missing setting.

### Cost

At most `MAX_CONCURRENT_RECORDINGS` Google Meet recordings run at once (default 2), so the recorder bill has a fixed ceiling.
Keep it equal to `max_instances` in `meet/wrangler.jsonc`, the recorder's own cap.
A Meet recording costs about $0.08 per recording hour for the container (standard-2), plus transcription and summary on OpenRouter for every recording, Discord included.
The self-hosted recorder has no container bill; each recording runs Chromium in a container of up to 4 GB of memory on your host.
R2 holds about 29 MB of mixed audio per meeting hour, plus the per-speaker tracks and the 5-minute segments.

### Consent and PDPA

Whoever runs the engine is the one recording people, and is responsible for their consent and for how long the recordings are kept.
The engine announces every recording (Discord: a Thai/English message in the voice channel's chat; Google Meet: a Thai/English message in the Meet chat, then the start's `consentMessage` as an extra line), and keeping that notice is your duty.
Decide a retention period and set an R2 lifecycle rule for it (see Cloudflare R2 below).

### Upgrading from older builds

Builds before 2026-11-21 used `users.json` and `SEED_ADMIN_EMAIL`; delete `DATA_DIR/users.json`.

The engine no longer has the playback page with its PIN, the `/meet` page with its email login, calendar starts, or email.
Remove these settings from `.env`: `PUBLIC_BASE_URL`, `SESSION_SECRET`, `ALLOWED_EMAILS`, `MEET_LOGIN_MAIL_DAILY_CAP`, `MEET_BOT_EMAIL`, `CALENDAR_ICAL_URL`, `RESEND_API_KEY`, `EMAIL_FROM`.
An old `.env` still boots, and the log names each of them that is still set.
Google Meet recording now needs `API_KEYS`.

The Discord slash commands `/record` and `/end` and the minutes post in `#meeting-of-minutes` are gone: a Discord recording now starts only over the API (`"platform": "discord"`) and reports by webhook, so a Discord engine needs `API_KEYS`.
Remove `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`, `MINUTES_CHANNEL_NAME` and `FALLBACK_CHANNEL_NAME` from `.env`; the log names each of them that is still set.
At boot the engine removes the old slash commands from Discord, globally and in every server the bot is in; `npx tsx diag-commands.mts` lists what Discord still holds.
A Discord client that still shows an old command gets a short private reply that it was removed.
Finish every `/record` recording, and wait until its minutes are posted, before you upgrade: the new build processes it but posts nothing and sends no webhook for it.
The calendar's `DATA_DIR/calendar-handled.json` is no longer read and may be deleted; login links lived only in memory, and no R2 prefix belonged only to the removed features.
Manifests of older recordings keep their PIN hash, starter and recipient addresses; nothing reads them and the API never returns them.
A Google Meet recording that an older build started from its `/meet` page or a calendar invitation, and that still runs during the upgrade, finishes with nobody told: it has no API owner, so no webhook goes out, no email is sent, and the API never shows it.
Finish those recordings before you upgrade.

### 1. Discord application
1. Discord Developer Portal → New Application → **Bot** → copy the token (`DISCORD_TOKEN`).
2. No privileged intents are needed.
3. Invite URL (OAuth2 → URL Generator): scope `bot`; permissions **View Channels, Send Messages, Connect**.
4. A start names the server (`guildId`) and the voice channel (`channelId`): turn on Developer Mode in Discord, then right-click the server or the channel → **Copy ID**.

### 2. Cloudflare R2
1. Create a bucket (keep public access **off**).
2. R2 → Manage API tokens → **Object Read & Write** for that bucket → fill `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, and `STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`.
3. Recommended: a lifecycle rule to delete `meetings/*/segments/` and `meetings/*/debug/` after 30 days (crash backups and Meet failure screenshots).

An S3-compatible bucket other than R2 must support conditional PUT (`If-None-Match: *`) for the API's Idempotency-Key; providers without it are not supported for API starts.

### 3. Deploy on the VPS
```bash
cp .env.example .env        # fill in values
docker compose up -d --build
```

Nginx in front (HTTPS for the HTTP API):
```nginx
server {
  server_name meet.example.com;
  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
  # listen 443 ssl; ... (certbot)
}
```
Voice traffic is outbound UDP from the bot; no inbound ports needed besides the HTTP API.

### Local development
```bash
npm install
npm test            # unit + audio pipeline tests (needs ffmpeg)
npm run dev
```

## Discord recording

A program starts a Discord recording with `POST /api/v1/recordings` and `"platform": "discord"`, a `guildId` and a voice `channelId` (see [docs/api.md](docs/api.md)); the bot must already be in that server.
The bot has no slash commands.
When it joins, it posts a Thai/English recording notice and the source link (`SOURCE_CODE_URL`) in the voice channel's chat, plus the start's `consentMessage` as an extra line.
After 2 hours it asks in the same chat whether to go on, and ends when nobody clicks within 5 minutes, when the channel stays empty for 3 minutes, or at `maxDurationMin`.
One recording per server at a time; `MAX_CONCURRENT_RECORDINGS` counts Google Meet recordings only.

## Files in R2
```
meetings/<id>/manifest.json         state (older builds also kept a PIN hash, never the PIN)
meetings/<id>/segments/<user>/*.flac  5-min crash backups
meetings/<id>/segments/meet/*.flac  5-min Google Meet segments
meetings/<id>/debug/failure.png      screenshot when a Meet join fails
meetings/<id>/tracks/<user>.ogg      per-speaker audio (Opus 32 kbps)
meetings/<id>/meeting.mp3            mixed audio (64 kbps, ~29 MB/hour)
meetings/<id>/transcript.txt
meetings/<id>/transcript.json        transcript lines as data, for the API
meetings/<id>/summary-full.md, summary-short.md
usage-tombstones/<client>/<owner>/*.json  usage numbers of recordings deleted over the API
idempotency/<client>/*.json          Idempotency-Key claims of API starts (a key hash, never the key; safe to expire after 1 day)
```

## Google Meet recording

Meet recording is optional.
It stays off unless `MEET_RECORDER_URL`, `MEET_RECORDER_TOKEN` and `API_KEYS` are all set.
It does not use Discord at all.

A program starts a recording with `POST /api/v1/recordings` (see [docs/api.md](docs/api.md)); there is no page or calendar trigger in the engine.
Accounts, billing, and per-customer limits belong to the hosted service that uses the engine's API, not to the engine.
The engine reports by signed webhooks (`recording.started`, `recording.notice_failed`, `recording.ended`, `minutes.ready`, `recording.failed`, `recording.deleted`); every start needs a webhook URL (`webhookUrl` or `WEBHOOK_URL`).
At most `MAX_CONCURRENT_RECORDINGS` Meet recordings run at once (default 2) and only one per Meet call; a further start is refused with `409` or `503`.
The recorder runs on Cloudflare Containers (`meet/`): a Worker, one Durable Object per recording, and a Playwright Chromium container (standard-2, about $0.08 per recording hour).
It can also run on your own host instead (see Self-hosted Meet recorder below).
The only recording notice is the message the bot posts in the Meet chat: the Thai/English default, followed by the start's `consentMessage` as an extra line when there is one.
If it cannot post it, the engine sends `recording.notice_failed`, and the API caller must tell the participants; that is why a start without a webhook URL is refused.
The audio is one mixed track, so the transcript has no speaker names and there are no per-speaker files.
The bot waits up to 15 minutes to be let in and then up to 15 minutes for someone else to join.
It ends when only the bot has been left for `EMPTY_CHANNEL_TIMEOUT_MIN` after someone else was there, when the bot is removed or the call ends, after `MEET_MAX_DURATION_MIN` or the shorter `maxDurationMin` of its start, or when the API caller stops it.
The minutes arrive a few minutes after the end.

The bot-account session file (`meet-auth.json`) is a full login credential for the bot Google account.
Never commit it and never log it.

### Setup

1. `cd meet && npm ci`.
2. `npm run meet:login`, open `http://localhost:6080/vnc.html`, sign in to the bot Google account, and close Chromium.
   The session is in `meet/auth/meet-auth.json`.
3. Deploy as in the next list.
4. `npx wrangler secret put RECORDER_TOKEN -c wrangler.deploy.jsonc` with the output of `openssl rand -base64 48`.
5. On the VPS set `MEET_RECORDER_URL`, `MEET_RECORDER_TOKEN` (same value), and `MEET_AUTH_STATE_FILE=/run/secrets/meet/meet-auth.json` in `.env`.
   Copy the session to `./secrets/meet-auth.json`, then run `chown 1000:1000` and `chmod 600` on it.
   Also set `API_KEYS` and the webhook settings (see HTTP API below).
   Run `docker compose up -d --build`.

### Deploy from podman

Run these in `meet/`:

1. `npm run build:bot`
2. `TAG=$(git rev-parse --short HEAD)`
3. `podman build --platform linux/amd64 -t everymeet-meet-recorder:$TAG .`
4. `WRANGLER_DOCKER_BIN=podman npx wrangler containers push everymeet-meet-recorder:$TAG`
   It prints `registry.cloudflare.com/<account-id>/everymeet-meet-recorder:<tag>`.
5. Write `wrangler.deploy.jsonc` as a copy of `wrangler.jsonc` whose `image` is that registry tag.
   The file is gitignored because it holds the account id.
6. `npx wrangler deploy -c wrangler.deploy.jsonc`

Why the registry tag: with podman, `wrangler deploy` on the Dockerfile fails on `--provenance=false`.
After a push, the rollout can also fail with `IMAGE_REGISTRY_DOESNT_CONTAIN_IMAGE` because wrangler reads the digest from podman's local store.
A new deploy needs about a minute before containers start ("no container instance available" until then).

### Operating it

- Logs: `npx wrangler tail everymeet-meet-recorder` shows one JSON line per recorder event.
  A failed join leaves `meetings/<id>/debug/failure.png` in R2.
- When the session expires, joins fail with end code `auth_expired` in `recording.failed`.
  Run setup step 2 again and replace the file on the VPS.
  No restart is needed, because the file is read on every start.
- `failure.png` can show participants' names, faces, and chat.
  The R2 lifecycle rule should delete `meetings/*/debug/` together with `meetings/*/segments/` (about 30 days, PDPA).

### Self-hosted Meet recorder (Docker or Podman)

The self-hosted recorder replaces the Cloudflare Worker on any host with Docker or Podman.
It speaks the same recorder HTTP API, so only the engine's `.env` changes.
It is the `meet-recorder` service of the compose profile `meet` (`meet/docker/`): it keeps one state file per recording in a volume and starts one runner container of the image in `meet/Dockerfile` per recording.
Runners upload their 5-minute segments to your bucket through the service, with the same `STORAGE_*` settings as the engine.

1. Build the bundles: `cd meet && npm ci && npm run build:bot && npm run build:service`.
2. In `.env` set `RECORDER_BACKEND=docker` and leave `MEET_RECORDER_URL` empty; the engine then uses `http://meet-recorder:8788`.
   Set `MEET_RECORDER_TOKEN`, `API_KEYS`, and the other Google Meet settings as above.
   The recorder reads the same `.env`: `MEET_RECORDER_TOKEN`, `STORAGE_*`, and `MAX_CONCURRENT_RECORDINGS`.
3. Run `docker compose --profile meet build`; it builds the service and the runner image `everymeet-meet-runner:local`.
4. Run `docker compose --profile meet up -d`.

The service caps its own recordings at `MAX_CONCURRENT_RECORDINGS` and answers `429` over it; the engine has the same cap.
Keep both equal, which one shared `.env` does.
No port is published to the host.
On SELinux hosts (Fedora, RHEL, Podman machines) the compose file turns off SELinux labels for the service, because SELinux otherwise refuses it the socket.
The engine reaches the service on the compose network, and the runners reach it on their own network `meet-runners`, which the engine is not on.
Runners can reach both ports of the service: the callback port 8789, and the API port 8788, which refuses every call without `MEET_RECORDER_TOKEN`.
Each runner proves itself with its own random token; the service stores only the token's hash, so callbacks still work after a restart.
The bot account session goes to a runner only over that callback, once, and is never stored, logged, or put in container settings.
Runners get no privileges, no host paths, no capabilities, a 4 GB memory cap, a process cap, and a 512 MB `/dev/shm`.

The service mounts the Docker socket, and access to that socket is root on the host.
Anyone who takes over the service can take over the host.

- A socket proxy that allows only the `/containers` endpoints (served on a unix socket; point `DOCKER_SOCKET` at it) narrows what the service can ask for, but it does not remove that risk: whoever can create containers can create one that mounts the host, so it is still root-equivalent.
- Rootless Podman is the real mitigation: enable the user's `podman.socket` and mount `$XDG_RUNTIME_DIR/podman/podman.sock` instead of `/var/run/docker.sock`, so the service and the runners never have root on the host.

Sign in the bot Google account on the same host through noVNC.
`npm run meet:login` in `meet/` uses podman; with Docker run `docker run --rm -it -p 127.0.0.1:6080:6080 -v "$PWD/auth:/out" everymeet-meet-runner:local login` in `meet/`.
On a remote host, open an SSH tunnel first (`ssh -L 6080:127.0.0.1:6080 <host>`), then open `http://localhost:6080/vnc.html` on your computer.
Copy `meet/auth/meet-auth.json` to `./secrets/` as in step 5 of Setup.

Operating it:

- `docker compose logs meet-recorder` shows one JSON line per recorder event.
- After a restart of the service, recordings whose runner still runs go on; a recording whose runner had not fetched its job yet fails, because the job lived only in memory.

## HTTP API

The engine has a versioned HTTP API under `/api/v1` that starts, reads, stops, lists, and deletes Google Meet recordings for another program, serves their minutes and audio links, reports usage, and sends signed webhooks.
It is off unless `API_KEYS` is set.
Next to it the engine serves only `/healthz`; every other path answers 404.
See [docs/api.md](docs/api.md) for the endpoints, the Recording object, errors, and webhook verification.

- `API_KEYS`: API clients as `name:key` pairs, comma separated; list one name twice with two keys to rotate a key without downtime.
- `API_RATE_LIMIT_PER_MIN`: requests per minute for each API client (default 120).
- `WEBHOOK_SECRET`: the Standard Webhooks signing secret, made with `echo "whsec_$(openssl rand -base64 32)"`.
- `WEBHOOK_URL`: the default webhook URL for API recordings, https (http only on localhost).
- `WEBHOOK_ALLOWED_ORIGINS`: more origins a start request may name in `webhookUrl`, comma separated.

## Things to know
- **Runtime is Node 22, not Bun.** `@discordjs/voice` requires Node ≥ 22.12 for receiving audio and for Discord's voice encryption (DAVE, via the bundled `@snazzah/davey`). Hono serves the HTTP API.
- **Discord doesn't officially document receiving audio.** `@discordjs/voice` supports it, but a Discord change could break it; pin versions and test after upgrades.
- **Check the MAI-Transcribe 2 price unit.** OpenRouter lists its price as `0.1` without a clear unit. Run one short meeting and check `usage.cost` in the OpenRouter dashboard. If it turns out to be per request, raise `maxChunk` in `src/pipeline/plan.ts`.
- **Consent / PDPA:** for Discord the bot announces recording in the voice channel's chat; for Google Meet it posts a notice in the Meet chat. Decide a retention period and set an R2 lifecycle rule accordingly.
- Disk: up to ~170 MB per speaker-hour of temporary raw audio (silence is stored sparsely); removed after posting when `CLEANUP_LOCAL=true`.

## License
Copyright (C) 2026 The everymeet authors.
This program is free software under the GNU Affero General Public License, version 3 only (`LICENSE`).
If you run a modified version for others over a network, section 13 asks you to offer them your modified source.
The engine has no web pages, so it makes that offer in its API: `GET /api/v1/source` answers without an API key with the license and `SOURCE_CODE_URL`.
`SOURCE_CODE_URL` defaults to the public upstream repository; if you change the code, point it at your own source.
People in a recorded Discord voice channel get the same offer in the bot's recording notice, which links `SOURCE_CODE_URL` in the channel's chat.
A Discord engine always has `API_KEYS` (Discord recordings start only over the API), so `GET /api/v1/source` is always there too.
The recorder Worker and container in `meet/` are part of the same program and the same license.
The Docker images include ffmpeg (Debian, GPL) and Chromium (in the Playwright base image) as separate programs under their own licenses.
Programs that only call the HTTP API (`docs/api.md`) are separate works; do not import engine modules into them.
Contributions are accepted under the same license with a DCO sign-off (CONTRIBUTING.md).
