# Media pipeline

RecTronic writes an MPEG transport stream (`.ts`) while a stage is live,
then packages the tracks into an MP4 after capture. Cuts write new files,
so the full recording stays available for another edit.

## Capture and recovery

Streamlink writes media to standard output. The recorder opens `<id>.ts` in
append mode and redirects standard error to `<id>.log`. Systemd and Docker
pass the same [Streamlink arguments](../src/reconciler/streamlink-command.ts).
Because the controller owns the file handles, a replacement process appends
without truncating earlier footage.

| Event | Response |
| --- | --- |
| Slow or unavailable segment | Streamlink retries up to eight times with a 20-second segment timeout and a 120-second stream timeout. |
| Process exits before stop time | The reconciler records the first exit and retries for up to 180 seconds by default. A running process clears that marker. If the window expires while down, the first detected exit becomes the end time. |
| Host or container restarts | A new boot or instance ID tells the reconciler to relaunch interrupted recordings still inside their window with the original stop time. |

A running process can still be waiting for data, so check that `.ts` grows.
Reconnects can drop segments or append footage twice. RecTronic neither
deduplicates overlaps nor reconstructs missing frames. Once the stop time
passes, a nonempty file can be marked `recorded` even with missing footage.

## Publish a playable file

When a recording reaches `recorded`, the API starts a background remux. The
file URL stays the same.

1. FFmpeg writes `<id>.mp4.tmp` with
   [stream copy](https://ffmpeg.org/ffmpeg.html#Streamcopy) (`-c copy`) to
   reuse the encoded tracks, plus
   [faststart](https://ffmpeg.org/ffmpeg-formats.html#MOV_002fMPEG_002d4_002fISOMBFF-muxers)
   to put playback metadata at the start of the file.
2. FFprobe checks that duration is within one second of the TS and that
   distinct stream indices yield one video and one audio stream. A probe
   can report an index more than once across a discontinuity.
3. The [remux job](../src/api/remux.ts) renames `<id>.mp4.tmp` to
   `<id>.mp4`, and the API updates the database path. The TS stays on disk,
   so budget for both files.
4. On verification failure, the service logs the error and keeps serving
   the TS. Both the browser player and VLC use the same HTTP endpoint with
   byte ranges for seeking. That endpoint rejects in-progress recordings.

### Why the timestamps matter

Presentation timestamps tell the player when each frame or audio sample
plays. If video stops at 20 seconds and resumes at 60 seconds while audio
continues, removing that 40-second gap puts resumed video at the wrong part
of the music, even when every packet survives.

Remux and cut jobs pass [`-copyts`](https://ffmpeg.org/ffmpeg.html#Advanced-options)
to preserve spacing across gaps. Cuts also shift timestamps back toward
zero with `-start_at_zero` and `-output_ts_offset`. A video freeze stays
visible, and audio and video return to sync after it.

The [cut regression test](../test/unit/cut-extract.test.ts) puts this
40-second gap into a 90-second clip and compares both track durations. The
[remux tests](../test/unit/remux.test.ts) also cover a timestamp reset
between concatenated segments. Duration checks alone do not prove sync at
every point, so check playback before and after a known stall.

## Preview, adjust and keep

The [cutter](../src/api/cut-extract.ts) asks FFprobe for keyframes in the
15 seconds before the requested start. It subtracts the source's start
timestamp to match player elapsed time. When possible, it starts at the
closest preceding keyframe and keeps the requested end; otherwise it uses
the requested start.

This trades frame accuracy for stream copy. A piece can start early, and
adjacent pieces can overlap. The preview serves that exact extracted MP4,
extra footage included.

- **Adjust** regenerates the draft. Extraction writes temporary files first,
  so an FFmpeg failure leaves previous previews intact.
- **Keep** moves selected files into the archive under new IDs linked to
  their source. Dates default to source start plus requested offsets,
  though keyframe alignment can make the file longer than that interval.
- **Restore** returns the full recording from Trash with the
  `(original recording)` suffix. Kept pieces stay independent.

The API cleans up on startup and daily. Preview drafts untouched for more
than 24 hours can be removed, and Trash older than 30 days can be purged.
Purging a source removes its row, tries to delete both media files and
clears the source link on surviving pieces. Restore the original before it
is purged to keep it.

## Check an existing archive

Set `file` to a recording or piece path and inspect its tracks with
FFprobe.

```sh
ffprobe -v error -show_entries format=start_time,duration:stream=index,codec_type,start_time,duration \
  -of json "$file"
```

To check the archive, run the read-only scanner from a checkout with Node
24, `npm ci` dependencies and access to the database and stored media
paths. By default, it flags cut pieces whose track durations differ by more
than two seconds.

```sh
node scripts/scan-cut-piece-av-sync.mjs /var/lib/rec-live-tronic/rec-live-tronic.sqlite
```

- **The recording still points to TS.** Fix the conversion error, check
  free space and call [the MP4 backfill endpoint](api.md#play-download-and-manage-the-archive).
  It converts all eligible rows, including Trash, and skips existing MP4s.
- **An existing MP4 has wrong timing.** Check whether the original source
  is still on disk. The [bulk repair script](../scripts/reprocess-mp4-after-gap-fix.mjs)
  defaults to a dry run. Review its full candidate list and back up the
  database and files first; applying it can delete existing MP4s and
  derived rows. Pieces without their own TS must be cut again from a
  surviving parent. The script cannot recover purged originals.

For packet-level analysis, see [capture gap diagnostics](capture-gap-diagnostics.md).
