# RecTronic HTTP API

The web app and API share a listener with no login. Anyone with access can
schedule recordings, use saved cookies and permanently delete media. Keep
it on a trusted network. The reconciler uses a separate private Unix socket.

Examples use `curl` in a shell; replace placeholder IDs and dates. JSON
requests require `Content-Type: application/json` and have a 32 KiB limit.
Request times use RFC 3339 with a UTC offset; responses use UTC.

## Schedule and inspect a recording

```sh
base=http://127.0.0.1:8787
curl -sS "$base/health"
curl -sS "$base/recordings" -H 'Content-Type: application/json' -d '{
  "url": "https://www.youtube.com/watch?v=VIDEO_ID",
  "event": "Festival",
  "stage": "Main stage",
  "start_at": "2030-07-20T18:00:00+02:00",
  "stop_at": "2030-07-20T22:00:00+02:00",
  "quality": "best"
}'
```

`POST /recordings` returns 201 with a `recording` object. Initial status is
`scheduled`, even when `start_at` is now; the reconciler starts capture on
its next pass if the window is open.

| Input | Rules |
| --- | --- |
| `url` | Required HTTPS URL on `youtube.com`, `www.youtube.com`, `m.youtube.com` or `youtu.be`, without credentials. |
| `start_at`, `stop_at` | Required; start must precede stop. |
| `title` | Up to 500 characters, or omit if sending at least one metadata field. An omitted title joins those fields in the order below. |
| `artist`, `venue`, `event`, `stage` | Optional, up to 200 characters each. A missing `stage` may come from a three-part title's middle part or the YouTube channel name. |
| `quality` | `best` (default), `1080p`, `720p`, `480p`, `360p` or `worst`. |
| `cookie_id` | Optional ID from [Cookies](#cookies). |

Use the returned `recording.id` in later requests.

```sh
id=rec-REPLACE_ME
curl -sS "$base/recordings/$id"
curl -sS "$base/recordings?status=scheduled"
```

`GET /recordings/:id` returns `{"recording": ...}`, including trashed items.
Response fields use camelCase even when requests use snake_case: `id`,
`url`, `title`, the four metadata fields, `quality`, `cookieId`, `startAt`,
`stopAt`, `status`, `stallDetectedAt`, `cutFromId`, `trashedAt`, `version`,
`createdAt` and `updatedAt`.

`GET /recordings` lists non-trashed items, newest first. It returns
`recordings`, `is_recording` and, when available, `disk` with free
`actual_bytes` and `projected_bytes` after active captures finish. The
projection estimates remaining writes from each capture's average rate.

Use one filter at a time; if combined, the first row below wins.

| Query | Selection |
| --- | --- |
| `?trashed=true` | Trash only, newest trashed first. Adds nullable `fileSizeBytes`. |
| `?cut_from=rec-...` | Non-trashed kept pieces of that source. |
| `?status=recording` | Any of `scheduled`, `recording`, `recorded`, `cancelled`, `missed` or `failed`. |

## Change the schedule or stop a recording

```sh
curl -sS -X PATCH "$base/recordings/$id" -H 'Content-Type: application/json' \
  -d '{"stop_at":"2030-07-20T22:30:00+02:00"}'
```

`PATCH /recordings/:id` returns 200 with the updated `recording`. Send only
changed fields, or `null` to clear `artist`, `venue`, `event` or `stage`.

| Current state | Editable fields |
| --- | --- |
| Future `scheduled` | Title, metadata, start, stop and quality |
| `recording` | Title, metadata and stop |
| `recorded` | Title, metadata, start and stop. Changing dates does not trim the file. |

To stop early and keep the capture, set `stop_at` to the current time after
`start_at`. The API requests a stop and the reconciler finalizes the row. A new future
`stop_at` on a live recording stops and relaunches it in append mode with
the new deadline. Check `stop.attempted`, `stop.confirmed` and, for a
future deadline, `relaunched`.

`DELETE /recordings/:id` cancels a scheduled or running recording. The API
saves `cancelled` before trying to stop a running recorder and returns 200
with `recording` and `stop`. The archive player serves only `recorded`
items.

## Play, download and manage the archive

| Method and path | Result |
| --- | --- |
| `GET /recordings/:id/file` | Inline media, including trashed `recorded` items. Supports HTTP byte ranges. Other statuses return 409. |
| `GET /recordings/:id/file/:filename` | Same bytes at a friendly URL. The ID selects the file. Add `?download=1` to either route for an attachment. |
| `DELETE /recordings/:id/file` | 204. Moves a finished recording to Trash. Repeating it keeps the original purge date. |
| `POST /recordings/:id/restore` | 200 with `recording`. Restores a trashed item. |
| `DELETE /recordings/:id/trash` | 204. Permanently deletes a trashed recording and its media. |
| `POST /recordings/backfill-mp4` | 200 with `remuxed` and `skipped` counts and `failed` IDs. Converts eligible TS files in the archive and Trash. Can take a long time. |

A recording may serve as `video/mp2t` during conversion or after a failure.
Once verified, the MP4 replaces it at the same URL as `video/mp4`. See
[media storage and recovery](media-pipeline.md).

## Preview and keep cuts

Start with a finished recording outside Trash. This example splits a
recording longer than an hour and keeps the middle piece.

```sh
curl -sS "$base/recordings/$id/cut" -H 'Content-Type: application/json' \
  -d '{"mode":"split","cuts":["0:05:00","1:00:00"]}'
```

`POST /recordings/:id/cut` returns 200 with `draft.id`, `draft.mode`,
`draft.status` (`previewing`) and `draft.pieces`. Each piece has a
zero-based `index`, `start`, `end`, `duration` and relative `file_url`.
Posting again regenerates the draft and replaces its previews.

- Split offsets must strictly increase inside the recording window.
- For a trim, send `{"mode":"trim","start":"5:00","duration":"55:00"}`.
  Use `end` instead of `duration`, or omit both to use the remaining time.
- Offsets use seconds, `MM:SS` or `H:MM:SS`, with optional fractional
  seconds. The window is the span between the row's start and stop dates.

```sh
draft=cut-REPLACE_ME
curl -fsS "$base/recordings/$id/cut/$draft/pieces/1/file" -o preview.mp4
curl -sS "$base/recordings/$id/cut/$draft/keep" -H 'Content-Type: application/json' \
  -d '{"keep":[1],"overrides":{"1":{"title":"Main stage set"}}}'
```

`GET /recordings/:id/cut/:draftId/pieces/:index/file` serves a preview.
`POST /recordings/:id/cut/:draftId/keep` returns 200 with `recordings` in
piece order. An empty JSON object keeps all pieces; otherwise `keep` needs
at least one valid index. Optional `overrides` by index accept title,
metadata, `start_at` and `stop_at`. Keep moves the source to Trash.

`DELETE /recordings/:id/cut/:draftId` deletes a preview draft and its files
and returns 204.

## Cookies

```sh
curl -sS -F 'name=primary' -F 'file=@cookies.txt' "$base/cookies"
curl -sS "$base/cookies"
```

`POST /cookies` accepts a multipart name and one nonempty file up to 5 MiB,
and returns 201 with `cookie`. `GET /cookies` returns `cookies` with `id`,
`name`, `createdAt` and `updatedAt` only. `DELETE /cookies/:id` returns
204, or 409 if a recording references it.

## Lookups and errors

- `GET /recordings/oembed?url=...` returns nullable `title` and
  `author_name`. URL-encode the full YouTube URL for both lookups.
- `GET /recordings/formats?url=...` returns `available`, `qualities` and
  `best_matches`. Failed probes return 200 with `false`, `[]` and `null`.
- `GET /health` returns 200 with `status: "ok"` or 503 with
  `status: "degraded"`. Its `checks` cover the process, SQLite, the
  recordings directory and the Streamlink executable.

Errors return a code and message, such as
`{"error":{"code":"NOT_FOUND","message":"Recording not found"}}`. Expect
400 for invalid input, 404 for missing resources, 409 for invalid states or
concurrent changes and 500 for internal errors. Unknown GET paths may
return the web app HTML.
