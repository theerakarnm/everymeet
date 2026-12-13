# everymeet engine HTTP API (v1)

The HTTP API lets another program record Google Meet calls and Discord voice channels with this engine and get the minutes back.
Its base path is `/api/v1` on the engine's public HTTPS origin, for example `https://meet.example.com/api/v1`.
Requests and responses are JSON, and every message in them is English.
Times are ISO 8601 in UTC, for example `2026-11-21T03:00:00.000Z`.
The API exists only when `API_KEYS` is set; without it every `/api/v1` path answers 404 like any unknown path.
Next to `/api/v1` the engine serves only `/healthz`; it has no web pages.
[`openapi.yaml`](openapi.yaml) describes the same API in OpenAPI 3.1 for client generators; a test fails when its routes and the engine's differ.

## Authentication

Every request except `GET /source` sends `Authorization: Bearer <key>`.
`API_KEYS` lists the keys as `name:key` pairs, comma separated, for example `service:<key-1>,ops:<key-2>`.
A name is 1 to 32 of `a-z`, `0-9`, and `-`; a key is at least 32 of `A-Z a-z 0-9 _ -`, and each key may appear only once.
To rotate a key without downtime, list the same name twice with the old and the new key, move the caller to the new key, then remove the old one.
The name is the client, and the client is the tenant boundary: a client sees and stops only the recordings it started.
A recording of another client, a Discord recording started with `/record`, or a recording that an older build started on its `/meet` page or from a calendar invitation answers 404 `not_found`, never 403.
A missing or unknown key answers 401 `unauthorized` with a `WWW-Authenticate: Bearer realm="everymeet"` header.
After 30 requests without a valid key from one IP address in a minute, the next ones answer 429 `rate_limited` with `Retry-After: 60`.

## Rate limits

Each client may send `API_RATE_LIMIT_PER_MIN` requests per minute (default 120).
The window is fixed: it starts with the first request and lasts one minute.
A request over the limit answers 429 `rate_limited` with `Retry-After: 60`.
A request body larger than 16 KB answers 413 `body_too_large`.

## Errors

Every error has this shape:

```json
{ "error": { "code": "invalid_meet_url", "message": "meetUrl is not a Google Meet link like https://meet.google.com/abc-defg-hij." } }
```

Programs act on `code`; `message` is for people and may change.

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid_request` | 400 | The body or a query parameter does not match this document; the message names the fields. |
| `invalid_meet_url` | 400 | `meetUrl` is not a Google Meet link. |
| `platform_unavailable` | 400 | This engine does not record that platform (no `MEET_RECORDER_URL`, or no `DISCORD_TOKEN`). |
| `not_voice_channel` | 400 | `channelId` is not a voice channel. |
| `missing_permissions` | 400 | The bot may not view or connect to the voice channel. |
| `webhook_url_not_allowed` | 400 | `webhookUrl` is not https (http only on localhost) or not on an allowed origin. |
| `unauthorized` | 401 | The API key is missing or unknown. |
| `not_found` | 404 | No such recording for this API key, or no such endpoint. |
| `guild_not_found` | 404 | The bot is not in the Discord server `guildId`; invite it first. |
| `channel_not_found` | 404 | The Discord server has no channel `channelId` that the bot can see. |
| `already_recording` | 409 | This Meet call or Discord server is already being recorded; `error.recordingId` is set only for the client that runs it. |
| `in_progress` | 409 | A start with the same `Idempotency-Key` is still running; ask again in a moment. |
| `not_recording` | 409 | Stop was asked for a recording that has already ended. |
| `not_ready` | 409 | The artifacts were asked before the minutes are ready. |
| `recording_active` | 409 | Delete was asked for a recording that is still running or processing. |
| `body_too_large` | 413 | The request body is larger than 16 KB. |
| `idempotency_key_reused` | 422 | This `Idempotency-Key` was used with a different body in the last 24 hours. |
| `window_too_large` | 422 | `GET /usage` found more than 5000 recordings of the owner in or near the window; ask for a shorter window. |
| `rate_limited` | 429 | Too many requests; see `Retry-After`. |
| `internal_error` | 500 | Something went wrong in the engine; try again. |
| `busy` | 503 | The engine already runs its maximum of Google Meet recordings (`MAX_CONCURRENT_RECORDINGS`), or the recorder host has no free slot; `Retry-After: 60`. |
| `storage_unavailable` | 503 | The storage could not be reached, so no recording was started; try again. |
| `recorder_unavailable` | 503 | The recorder could not be started or reached, or the Discord bot could not join or is not connected yet; `Retry-After: 60`; try again. |

The 409 `already_recording` tells any client that the Meet code or Discord server is being recorded by someone.
This is inherent in the rule of one recording per Meet code and per Discord server; only the client that runs the recording learns its id.

## The Recording object

Every answer about a recording and every webhook body carries the same Recording object.
Fields without a value are left out.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | The recording id, 16 characters of `A-Z a-z 0-9 _ -`. |
| `client` | string | The API client name that started it. |
| `ownerId` | string | The owner given at the start. |
| `metadata` | object | The string pairs given at the start, returned unchanged. |
| `state` | string | Where the recording is; see below. |
| `stopping` | boolean | True once someone asked the recorder to stop and it has not reported the end yet. |
| `platform` | string | `meet` or `discord`. |
| `meetCode` | string | Google Meet only: the Meet code, for example `abc-defg-hij`. |
| `guildId` | string | Discord only: the server id. |
| `channelId` | string | Discord only: the voice channel id. |
| `title` | string | The title given at the start; else `Google Meet <code>`, or the voice channel name for Discord. |
| `startedAt` | string | When the start was asked; once audio capture began, when capture started. |
| `endedAt` | string | When the recording ended. |
| `endCode` | string | Why it ended, for programs; see below. |
| `endReason` | string | Why it ended, as Thai text for people. |
| `durationSeconds` | number | Length of the recorded audio, once it ended with audio. |
| `summaryShort` | string | The short summary in Markdown, in the recording's `language`, in `GET /recordings/{id}` and `minutes.ready` once `done`. |
| `error` | string | What went wrong, once `state` is `failed`. |
| `usage` | object or null | What the recording used; see The usage object. Always present; `null` on recordings made before usage was metered. |

`state` moves forward in this order: `starting`, `joining`, `waiting`, `recording`, `processing`, then `done` or `failed`.
`starting` means the recorder is starting, `joining` that the bot is joining the call, `waiting` that it waits to be let in or for someone to join, and `recording` that audio is being captured.
`processing` means the call ended and the transcript and summary are being made.
A recording can go to `failed` from any state, for example when the bot was never let in.

`endCode` is one of `stopped`, `alone`, `removed`, `meeting_ended`, `max_duration`, `not_admitted`, `denied`, `auth_expired`, `join_failed`, `container_lost`, `crashed` (the recorder's end reasons in `src/meet/protocol.ts`), or `recorder_lost` when the engine lost track of the recorder.
A Discord recording ends with `stopped`, `alone` (the voice channel was empty for `EMPTY_CHANNEL_TIMEOUT_MIN`), `removed` (the bot was disconnected), `max_duration`, `not_continued` (nobody answered the continue prompt in time), `shutdown` (the engine stopped), or `recorder_lost` (the engine restarted mid-meeting).
`stopped` covers a stop over the API.
`endReason` is free text for people: Thai for Google Meet, English for Discord.

A Recording never includes the transcript, the full summary, or links to the audio.
Recordings of older builds also stored a PIN hash and email addresses; no answer and no webhook returns them.
The transcript, the full summary, and audio links come only from `GET /recordings/{id}/artifacts`.

## The usage object

`usage` tells what one recording used, for billing and cost accounting.
A `null` field means the value is not known, either not yet or not at all.
While a recording is processing, `GET /recordings/{id}` and the list show the counters so far.

| Field | Type | Meaning |
| --- | --- | --- |
| `recordedSeconds` | number or null | Length of the recorded audio in seconds; `null` until the recorder reported the end with audio. |
| `speechSeconds` | number or null | Seconds in which anyone spoke (overlapping speech counts once); `null` until processing found them. |
| `participants` | number or null | Google Meet: the most people in the call at once besides the recorder bot; `null` until the recorder reported the end, and when it could not count them. Discord: the distinct people whose voice was recorded (other bots are never recorded), known from the end. |
| `recorderSeconds` | number | Seconds from the start request until the recorder reported the end; left out until then. |
| `storageBytes` | number or null | Bytes stored for the recording when processing ended, or failed; `null` until then, when nothing was recorded, and when the storage could not be listed. It leaves out the last rewrites of the recording's own state file, so it can be off by a few KB. |
| `transcription.calls` | number | Transcription answers received, fallback model answers included; refused requests do not count. |
| `transcription.audioSeconds` | number | Seconds of audio sent in those calls. |
| `transcription.costUsd` | number or null | Their cost in USD. |
| `summary.calls` | number | Summary answers received, fallback model answers and empty answers included. |
| `summary.inputTokens` | number or null | Input tokens of those calls, as the provider reported them; `null` when any counted answer came without a count. |
| `summary.outputTokens` | number or null | Output tokens of those calls, as the provider reported them; `null` when any counted answer came without a count. |
| `summary.costUsd` | number or null | Their cost in USD. |
| `totalCostUsd` | number or null | `transcription.costUsd` plus `summary.costUsd`; `null` when either is `null`. |

Costs come only from the cost that OpenRouter returns with each answer; the engine has no price table.
A cost is `null` when any counted answer came without a cost, so a bill never rests on a silent zero.
No calls cost `0`, not `null`.
When processing is retried, the spend of the attempt before is replaced, so the cost of a discarded failed attempt is not counted.
A call that was billed but returned no usable answer (an error, a timeout, or empty text) is not counted either, so cost can be under-counted; only answers that were received are metered.
Seconds have at most 3 decimals and costs at most 6.

When processing is retried (after an engine restart, or a new run of a failed recording), the counters of the last attempt replace those of the earlier one.
The spend of the earlier, unfinished attempt is dropped, so model cost can be under-counted for such a recording.
`recorderSeconds` is kept across retries.

## POST /recordings

Starts a recording: the bot joins the Meet call or the Discord voice channel and records it until it ends or is stopped.

| Field | Required | Meaning |
| --- | --- | --- |
| `platform` | no | `meet` (default) or `discord`. |
| `meetUrl` | for `meet` | The Google Meet link, for example `https://meet.google.com/abc-defg-hij`. |
| `guildId` | for `discord` | The Discord server id (17 to 20 digits); the bot must already be in that server. |
| `channelId` | for `discord` | The voice channel id (17 to 20 digits); the bot needs View Channel and Connect there. |
| `title` | no | 1 to 200 characters; default `Google Meet <code>`, or the voice channel name. |
| `ownerId` | yes | Who the recording belongs to in the calling program: 1 to 128 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. |
| `metadata` | no | Up to 20 string pairs, keys up to 40 and values up to 500 characters; returned unchanged in every Recording. Do not put personal data in it. |
| `webhookUrl` | no | Where this recording's webhooks go. |
| `language` | no | The language of the minutes and the transcription hint, as a BCP-47 tag; default `th`. One of `th`, `en`, `ja`, `ko`, `zh` (Simplified Chinese), `zh-Hant` (Traditional Chinese), `vi`, `id`, `ms`, `lo`, `km`, `my`, `hi`, `de`, `fr`, `es`, `pt`, `it`, `nl`, written exactly so. |
| `summaryLevel` | no | `detailed` (default): the full summary has every section. `basic`: a shorter full summary with only the overview, the decisions, and the action items. The short summary and the full transcript are the same at both levels. |
| `summaryInstructions` | no | Up to 2000 characters of wishes for the minutes, for example what to focus on. Control characters other than tab and line breaks are removed. They cannot change the engine's rules (use only what was said) or the output format. The engine never returns them in an answer or a webhook and never logs them. |
| `consentMessage` | no | Up to 500 characters that the bot posts in the Meet chat as an additional line after its default Thai/English recording notice, which is never replaced. On Discord the fixed notice and the source link always stay, and this text is added as a third line. Line breaks and other control characters become spaces and spaces at both ends are removed before the 500-character limit is checked. Text with nothing visible left (only spaces or zero-width characters) answers 400 `invalid_request`. If the bot cannot post it, `recording.notice_failed` is sent as for the default notice. |
| `maxDurationMin` | no | The recording ends after this many minutes: an integer from 1 to `MEET_MAX_DURATION_MIN` (default 240), which is also the default. |

Without `webhookUrl` the webhooks go to `WEBHOOK_URL`.
When neither is there the start answers 400 `invalid_request`: a failed recording notice reaches the caller only by webhook (see `recording.notice_failed`), so every start needs one.
Recordings started by an older build without a webhook URL keep running and can still be polled.
A `webhookUrl` must be https (plain http only on `localhost`, `127.0.0.1`, or `[::1]`) and its origin must be the origin of `WEBHOOK_URL` or one listed in `WEBHOOK_ALLOWED_ORIGINS`.
Unknown fields are refused with `invalid_request`.

Request:

```http
POST /api/v1/recordings
Authorization: Bearer <key>
Content-Type: application/json

{
  "meetUrl": "https://meet.google.com/abc-defg-hij",
  "title": "Weekly sync",
  "ownerId": "team-1",
  "metadata": { "plan": "pro" }
}
```

Response `201 Created` with `Location: /api/v1/recordings/q3Vx8mZ0aB1cD2eF`:

```json
{
  "id": "q3Vx8mZ0aB1cD2eF",
  "client": "service",
  "ownerId": "team-1",
  "metadata": { "plan": "pro" },
  "state": "starting",
  "stopping": false,
  "meetCode": "abc-defg-hij",
  "title": "Weekly sync",
  "startedAt": "2026-11-21T03:00:00.000Z"
}
```

The engine records one call per Meet code and at most `MAX_CONCURRENT_RECORDINGS` Meet calls at once (default 2).
A second start for the same code answers 409 `already_recording`; a start over the limit answers 503 `busy`.

A Discord start records one voice channel per Discord server: a second start in the same server answers 409 `already_recording`.
`MAX_CONCURRENT_RECORDINGS` counts Google Meet recordings only; Discord recordings are limited by the one per server rule.
When the bot joins, it posts a recording notice in the voice channel's own chat: a fixed Thai/English line, a line with `SOURCE_CODE_URL` (the source offer of the AGPL), and the start's `consentMessage`, if any, as a third line; it cannot ping anyone.
If it cannot post the notice, `recording.notice_failed` is sent.
After `CONTINUE_PROMPT_AFTER_MIN` (default 120) the bot asks in the same chat whether to go on; with no click within `CONTINUE_PROMPT_TIMEOUT_MIN` (default 5), or when the prompt cannot be posted, the recording ends with `not_continued`.
`maxDurationMin` ends it in any case, whatever anyone clicked.
The recording also ends when the voice channel has been empty for `EMPTY_CHANNEL_TIMEOUT_MIN`, or when the bot is disconnected; when it ends, the bot posts a short stop line in the chat.

### Idempotency-Key

Send an `Idempotency-Key` header with a start to retry it safely: 1 to 255 printable ASCII characters of your choice, for example a job id.
Another key answers 400 `invalid_request`.
Within 24 hours of the first start with a key, a start with the same key and the same body answers `200 OK` with the current Recording of the first start, an `Idempotent-Replayed: true` header, and its `Location`; no second bot is started.
The body counts as the same when its fields and values are the same after defaults are filled in, in any key order.
The same key with another body answers 422 `idempotency_key_reused`.
While the first start is still running, the same request answers 409 `in_progress`; ask again.
If the first start failed (any error answer), the key is free again and the next start with it starts a recording.
If the engine stopped during the first start, the same request answers 409 `in_progress` for up to 5 minutes after the first start; after that it starts the recording, and the key then belongs to that start.
If the recording of the first start was deleted, the key answers 404 `not_found` until the 24 hours are over.
Keys belong to the client: two clients may use the same key.
The engine stores only the SHA-256 of the key with the body's hash, the recording id, and the time, under `idempotency/<client>/` in the storage; a storage lifecycle rule may delete these after a day.
A start whose key could not be stored answers 503 `storage_unavailable`.
So does a replay when the storage cannot be read to find the first start's recording; the `Retry-After` header says 60 seconds, and nothing is started.
A recording that was deleted before it had `endedAt` leaves no trace that tells it from a start that never ran.
A replay of its key therefore cannot answer 404, and after 5 minutes it can start a new recording.
The in-progress answer and taking over the key of a start that never ran rely on the engine's own memory, so they hold for one engine process (the engine does not run as several instances).
The claim is a conditional write (`PutObject` with `If-None-Match: *`), so the storage must support it: Cloudflare R2 does, and bucket providers without it are not supported for API starts.

## GET /recordings/{id}

Answers `200` with the Recording.
Once `state` is `done` it includes `summaryShort`.
Poll it for live state; `recording.started` tells when capture began, and there is no webhook for other progress.

## POST /recordings/{id}/stop

Asks the bot to leave the call and answers `202 Accepted` with the Recording, whose `stopping` is `true`.
Processing starts when the recorder reports the end, which can take up to about a minute.
A recording that already ended answers 409 `not_recording`.
If the recorder cannot be reached the answer is 503 `recorder_unavailable`; the recorder still stops by itself when the call empties or reaches its time limit.

## GET /recordings/{id}/artifacts

Answers `200` with the files of a recording whose `state` is `done`; before that it answers 409 `not_ready`.

```json
{
  "id": "q3Vx8mZ0aB1cD2eF",
  "summaryFull": "# สรุปการประชุม\n...",
  "summaryShort": "**ภาพรวม:** ...",
  "transcript": [{ "start": 1.1, "end": 3.8, "text": "สวัสดีครับ เริ่มประชุม" }],
  "audio": [
    {
      "name": "meeting.mp3",
      "contentType": "audio/mpeg",
      "bytes": 160749,
      "url": "https://<bucket host>/meetings/q3Vx8mZ0aB1cD2eF/meeting.mp3?X-Amz-...",
      "expiresAt": "2026-11-21T04:20:00.000Z"
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `summaryFull`, `summaryShort` | The full and the short summary in Markdown, in the recording's `language`. |
| `transcript` | The transcript lines in time order; `null` for a recording processed before the engine wrote the transcript as data. |
| `transcript[].start`, `transcript[].end` | Seconds from the start of audio capture, at most 3 decimals. |
| `transcript[].speaker` | The speaker's name; left out for Google Meet, whose one mixed track cannot tell speakers apart. |
| `transcript[].text` | What was said. |
| `audio` | The mixed audio `meeting.mp3`, and any per-speaker track as `tracks/<speaker id>.ogg`. |
| `audio[].url` | A presigned download link to the storage; anyone who has it can download the file until `expiresAt`. |
| `audio[].expiresAt` | When the link stops working: `ARTIFACT_URL_TTL_SEC` seconds after the answer (default 900). |

Ask again for fresh links; do not store them.
The engine never logs these links and never puts them in a webhook.

## DELETE /recordings/{id}

Deletes a recording whose `state` is `done` or `failed` and answers `204 No Content`.
A recording that is still running or processing answers 409 `recording_active`; stop it and wait for `minutes.ready` or `recording.failed`.
The engine deletes every stored file of the recording: audio, transcript, summaries, its state file, and its entry in the owner's list.
After that the recording answers 404 `not_found` everywhere, and a second delete answers 404 too.
Then the engine sends the `recording.deleted` webhook.

A deleted recording stays in the `GET /usage` totals, so a bill for a past period does not change.
For that the engine keeps one small record per deleted recording: its id, its final `state`, its `endedAt`, and its usage object (times, stored bytes as they were before the delete, calls, tokens, and costs).
It keeps no title, Meet code, metadata, or address.
A recording without `endedAt` never counted in `/usage`, so nothing is kept for it.

If a delete fails halfway, it answers 500 `internal_error` and the recording is still there; send the delete again.
`/usage` counts such a recording once.

Known gap: if the engine cannot queue `recording.deleted` after the files are gone, a retry answers 404 and the webhook is never sent.
Treat the 204 answer as the confirmation, not the webhook.

## GET /recordings?ownerId=&limit=&cursor=

Lists the recordings of one owner, newest first.
`ownerId` is required and follows the same pattern as in `POST /recordings`.
`limit` is 1 to 50 (default 50).
The answer is `{ "items": [Recording, ...], "nextCursor": "<cursor>" }`; pass `nextCursor` as `cursor` for the next page, and when it is missing there are no more pages.

## GET /usage?ownerId=&from=&to=

Sums the usage of one owner's recordings, for this client only.

| Parameter | Required | Meaning |
| --- | --- | --- |
| `ownerId` | yes | The owner, with the same pattern as in `POST /recordings`. |
| `from` | yes | Start of the window, an ISO 8601 instant with a time zone, for example `2026-12-01T00:00:00Z`; included. |
| `to` | yes | End of the window, in the same form; not included. |

`from` must be before `to`, and the window may be at most 366 days long.
A missing or invalid parameter, or a window that breaks these rules, answers 400 `invalid_request`.
A `+` in a time zone offset must be sent as `%2B` (`2026-12-02T07:00:00%2B07:00`); a raw `+` reads as a space and is refused.
One request reads at most 5000 of the owner's recordings that started in the window or up to 7 h 15 min before it, deleted recordings that ended in the window included; over that it answers 422 `window_too_large`, and a shorter window works.

A recording counts when its `state` is `done` or `failed` and its `endedAt` is in the window `[from, to)`: `from` is included, `to` is not.
A recording that is still recording or processing is not final yet and does not count; ask again after it ends.
A recording made before usage was metered counts in `count` and `unknownCostCount` and adds nothing else.
A deleted recording still counts, with the numbers it had when it was deleted (see `DELETE /recordings/{id}`).

Response `200`:

```json
{
  "ownerId": "team-1",
  "from": "2026-12-01T00:00:00.000Z",
  "to": "2027-01-01T00:00:00.000Z",
  "count": 3,
  "recordedSeconds": 2400,
  "minutes": 40,
  "hours": 0.6667,
  "speechSeconds": 1200.5,
  "storageBytes": 5000000,
  "knownCostUsd": 0.35,
  "unknownCostCount": 1,
  "transcriptionCostUsd": 0.3,
  "summaryCostUsd": 0.05
}
```

| Field | Meaning |
| --- | --- |
| `count` | Recordings that count. |
| `recordedSeconds`, `speechSeconds`, `storageBytes` | Sums of the recordings' `usage` fields; an unknown value adds 0. |
| `minutes`, `hours` | `recordedSeconds` in minutes and hours, at most 4 decimals. |
| `knownCostUsd` | Sum of `totalCostUsd` over the recordings whose total cost is known; not the full bill while `unknownCostCount` is above 0. |
| `unknownCostCount` | Recordings whose total cost is not known; they are not in `knownCostUsd`. |
| `transcriptionCostUsd`, `summaryCostUsd` | Sums of `transcription.costUsd` and `summary.costUsd` where known. |

## GET /source

Answers `200` without an API key: `{ "license": "AGPL-3.0-only", "sourceCodeUrl": "<SOURCE_CODE_URL>" }`.
This is the engine's offer of its source under section 13 of the AGPL; an operator who changes the code points `SOURCE_CODE_URL` at that changed source.
People in a recorded Discord voice channel get the same link in the bot's recording notice; a Discord engine always serves this route, because Discord recordings need `API_KEYS`.

## Webhooks

Recordings started over the API report what happened by webhook to the URL resolved at the start.

| Type | When |
| --- | --- |
| `recording.started` | Audio capture began: the bot is in the call. Sent once; not sent when the bot never got in. |
| `recording.notice_failed` | The bot could not post the recording notice in the Meet chat or in the Discord voice channel's chat. The caller MUST tell the participants that the call is recorded. |
| `recording.ended` | Audio capture ended and processing starts. |
| `recording.failed` | Nothing was recorded, or processing failed; `data.error` says why. |
| `minutes.ready` | The minutes are ready; `data.summaryShort` holds the short summary and `data.artifacts` lists the files. |
| `recording.deleted` | The recording was deleted over the API. |

The `usage` field of `data` depends on the type:

| Type | `usage` |
| --- | --- |
| `recording.started` | `null`. |
| `recording.notice_failed` | `null`. |
| `recording.ended` | Only `recordedSeconds`, `participants`, and `recorderSeconds`; the model spend and storage are not final yet. |
| `recording.failed` | The full usage object, with what was spent until the failure. |
| `minutes.ready` | The full usage object. |
| `recording.deleted` | Left out. |

`minutes.ready` adds `artifacts`, the files that `GET /recordings/{id}/artifacts` serves, as `{ "name", "contentType", "bytes" }` without links:

```json
"artifacts": [
  { "name": "meeting.mp3", "contentType": "audio/mpeg", "bytes": 160749 },
  { "name": "summary-full.md", "contentType": "text/markdown; charset=utf-8", "bytes": 1520 },
  { "name": "summary-short.md", "contentType": "text/markdown; charset=utf-8", "bytes": 410 },
  { "name": "transcript.json", "contentType": "application/json", "bytes": 2210 },
  { "name": "transcript.txt", "contentType": "text/plain; charset=utf-8", "bytes": 2650 }
]
```

`recording.deleted` carries only `{ "id", "ownerId", "deletedAt" }` in `data`, not the Recording.

Each delivery is a `POST` with this body:

```json
{ "type": "minutes.ready", "timestamp": "2026-11-21T04:05:00.000Z", "data": { "id": "q3Vx8mZ0aB1cD2eF", "state": "done" } }
```

`data` is the full Recording object (shortened above), except for `recording.deleted`.
Webhooks follow [Standard Webhooks](https://www.standardwebhooks.com/) and carry three headers:

- `webhook-id`: the message id, the same on every retry of one event.
- `webhook-timestamp`: the attempt's time in Unix seconds.
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>`, keyed with the base64-decoded part of `WEBHOOK_SECRET` after `whsec_`.

Verify the signature over the raw body before parsing it, and refuse a timestamp more than 5 minutes from your clock.
In Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyWebhook(secret, h, body, nowSec) {
  const ts = Number(h.timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const mac = createHmac("sha256", key).update(`${h.id}.${ts}.${body}`).digest("base64");
  const expected = Buffer.from(`v1,${mac}`);
  return h.signature.split(" ").some((s) => {
    const given = Buffer.from(s);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
// verifyWebhook(process.env.WEBHOOK_SECRET, { id: req.headers["webhook-id"], timestamp: req.headers["webhook-timestamp"],
//   signature: req.headers["webhook-signature"] }, rawBody, Math.floor(Date.now() / 1000))
```

Answer with any 2xx status within 10 seconds.
Any other status, a timeout, or a network error is retried after 30 s, 2 min, 10 min, 1 h, 3 h, 6 h, and 12 h.
After the last attempt the event moves to `DATA_DIR/webhooks/failed/` on the engine, where its operator can look at it.
Redirects are not followed.
Events go out within about 15 seconds.

Delivery is at least once and unordered: dedupe deliveries by `webhook-id`, and trust `data.state` over the order of arrival.
When processing is retried after an engine restart, `minutes.ready` can arrive again with a new `webhook-id`, so dedupe side effects such as customer emails on `data.id` plus `type`.

## Changes in this version

These breaking changes came with the removal of the engine's web pages and email; v1 had no outside users yet.

- `POST /recordings` no longer takes `delivery`; a body that still sends it answers 400 `invalid_request`.
  Webhooks are the only way the engine reports, and the calling program sends its own email.
- The Recording no longer has `delivery` or `playbackUrl`.
- `POST /recordings/{id}/pin` and the playback page are gone and answer 404.
- The error code `email_not_configured` is gone.
- A start without a webhook URL (no `webhookUrl` and no `WEBHOOK_URL`) answers 400 `invalid_request`.
- `GET /source` is new.
- `POST /recordings` takes `platform`; `discord` starts a Discord recording, which replaces the removed `/record` and `/end` slash commands. The Recording gains `platform`, `guildId`, and `channelId`, and `meetCode` is now left out for Discord.

## Using the API from another program

Talk to the engine over HTTP only.
Do not import engine modules or copy engine code into a closed program, so the AGPL does not extend to it (see "License" in the README).
