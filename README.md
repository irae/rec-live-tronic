# RecTronic

Some sets at Tomorrowland and Ultra go out live on YouTube and never get an
official replay. I built RecTronic so I could record a whole stage from my
home lab, split the recording into individual sets and watch them later in
a browser or VLC over the LAN or Tailscale.

## Features

- Schedule multiple stages at once or start recording now.
- Pick a quality, extend a live recording or stop early and keep it.
- See projected free disk space after active captures finish.
- Sort the archive by artist, event, venue, title or date.
- Watch in the browser, download a set or copy its stream URL for VLC.
- Trim or split a recording, preview each piece and keep what you want.
- Restore the original from Trash within 30 days to recut it.

## Architecture

SQLite stores each recording's ID, time window and file path, so a capture
process can restart without losing the schedule or recorded footage.

- **Web client.** The Vue 3 app schedules recordings, plays archived sets
  and previews edits. Once the API accepts a schedule, you can close the
  browser.
- **[API](docs/api.md).** Express on Node.js serves the web client and
  writes to SQLite. Each update checks expected status and version so stale
  requests can't overwrite newer edits.
- **[Reconciler](src/reconciler/reconcile-once.ts).** Every 10 seconds by
  default, it compares SQLite with running captures, starts or stops
  recorders and sends status changes to the API over a Unix socket.
- **Recorder.** Each capture runs Streamlink in its own systemd user unit
  or Docker process group. It appends media to a per-recording MPEG
  transport stream (`.ts`) and logs diagnostics separately.
- **Media processing.** FFmpeg stream-copies the tracks into a seekable
  MP4. FFprobe verifies track count and duration before the API switches
  playback to MP4. The original TS stays on disk.

### Recovery during a live set

After a reboot, the reconciler relaunches recorders for recordings still
inside their time window. Streamlink appends to the same file and keeps
the original stop time. Reconnects can leave a gap or duplicate footage.

An early exit on the same boot can mean a stall or an ended stream. The
reconciler retries for three minutes by default, up to the scheduled stop.
If retries time out first, it sets the end time to the first detected
failure.

### Editing without overwriting the source

FFprobe finds the last video keyframe at or before the requested cut, so a
piece can start a few seconds early. The preview plays the exact file that
Keep moves to the archive. Kept pieces link to the original, which moves to
Trash and can be restored independently. See the
[media pipeline](docs/media-pipeline.md) for timing, verification and
repair.

## Installation

- **[Bare metal or VM with systemd](docs/install-and-operations.md#bare-metal-or-vm-with-systemd).**
  You can update the API and reconciler while Streamlink keeps recording.
- **[Docker](docs/install-and-operations.md#docker).** One image bundles
  the app and its dependencies. Replacing the container interrupts capture
  and triggers recovery. [Issue #1](https://github.com/irae/rec-live-tronic/issues/1)
  tracks independent deployments.

## Lessons learned and architectural decisions

**Live recordings must outlast deployments.** I wanted to ship fixes during
a festival without waiting for the last set to end. Running each capture in
its own systemd user unit lets me restart the web app without stopping
Streamlink. Putting both in one Docker container kept reboot recovery, but
replacing the container stops active captures.

**Capture and playback need different formats.** I switched to Streamlink
after expiring tokens caused HTTP 403 errors with
`yt-dlp --downloader ffmpeg`. I kept TS because restarts append to the same
file. Since the player only opens finished recordings, MP4 packaging waits
until capture ends.

**Copying every frame can still break audio sync.** One cut had 160 seconds
more audio than video after the video froze several times while the music
continued. FFmpeg removed those gaps from the video timestamps, so video
jumped ahead after each freeze.

For a concert, I'd rather freeze the video for a few seconds than skip a
beat. With `-copyts`, the gaps matched the original TS and audio sync held.
The [regression test](test/unit/cut-extract.test.ts) drops 40 seconds of
video from a 90-second clip and checks that both tracks still match in
duration.
