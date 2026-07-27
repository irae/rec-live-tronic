# Capture Reliability — Recommendations for This Repo

Concrete, prioritized suggestions derived from `docs/capture-gap-diagnostics.md`, mapped to this repo's actual architecture (`src/reconciler/streamlink-command.ts`, `src/reconciler/reconcile-once.ts`, `src/api/remux.ts`, `src/api/cut-extract.ts`, per-recording transient systemd units). Recommendations only — nothing here is implemented, and none of it is a commitment.

Context, briefly: the remux/extract pipeline already preserves capture gaps honestly (`-copyts` family), and the streamlink flags already shipped (`--stream-segmented-queue-deadline 12`, `--stream-timeout 120`) address the biggest past pain (premature "Stream ended" exits). What's left is reducing how often gaps exist at all, and how well we diagnose them when they do.

## Priority summary

| # | Recommendation | Effort | Reliability gained |
|---|----------------|--------|--------------------|
| 1 | Raise streamlink's per-segment retry budget | Trivial (2 argv entries) | Moderate — directly widens the only per-segment recovery window streamlink has |
| 2 | Ship the §1.3 gap-scan methodology as a dev script | Small | Diagnostic accuracy, not capture reliability |
| 3 | Reconsider "unit exited early = stream ended" in the reconciler | Small-medium | Recovers whole tail-of-recording losses |
| 4 | Retroactive same-rendition refetch (or a second archiver for critical recordings) | Medium-large | Highest ceiling — true gap repair |
| 5 | Automatic quality step-down mid-capture | Not recommended | Poor fit (see below) |
| 6 | Parallel dual-quality recording | Not recommended as redundancy; optional as viewer-facing fallback | Partial at best (correlated failures) |

## 1. Raise the per-segment retry budget (trivial, do first)

`buildStreamlinkArgs` tunes the *stream-level* patience knobs but leaves the *segment-level* ones at defaults: `--stream-segment-attempts 3`, `--stream-segment-timeout 10`. Those defaults are the actual gate on whether a transiently unfetchable segment becomes a permanent hole — after 3 attempts streamlink skips the segment with no filler, which is exactly the video-freezes-while-audio-flows artifact seen in production captures. With the queue deadline already at 12× targetduration, the process now survives long stalls, but the segments *inside* the stall still get only ~3×10 s of retry.

Suggest adding `--stream-segment-attempts` around 8–10 (and optionally `--stream-segment-timeout 20`) in `buildStreamlinkArgs`. Cost: none in the happy path; in the worst case it delays giving up on a truly lost segment by a couple of minutes, well inside what the raised deadline already tolerates. This is the best reliability-per-line change available.

Honest limit: it cannot recover segments the origin never produced, and streamlink's retry happens at the live edge — once its worker moves on, it never goes back (that structural fix is #4).

## 2. Ship the timestamp methodology as a small dev script (small)

The mis-anchored-baseline mistake that motivated this research is cheap to make and cheap to prevent. A `scripts/scan-gaps.sh` (or dev-script `.mjs`) that takes a `.ts`/`.mp4` path and prints, per stream: `format.start_time`, each PTS jump beyond a threshold with its position expressed as `pts − format.start_time` (formatted mm:ss), backward-jump warnings, and the frame-count-vs-PTS-span reconciliation from `docs/capture-gap-diagnostics.md` §1.3. Everything needed is already proven ffprobe one-liners; wrapping them removes the freedom to anchor wrongly. No server code touched.

## 3. Reconsider the "unit exited early ⇒ stream ended" branch (small-medium, needs a design decision)

`reconcile-once.ts` (final `else` branch): a recording unit that exits before `stop_at` on the same boot is completed as `recorded` with `corrected_stop_at = now` — the exit is read as "the live stream ended early." But per the research, streamlink also exits when the queue deadline or stream timeout trips during a *survivable* stall, or on a manifest rotation, while the stream is still live. Today that ends the recording permanently, losing everything from the stall to the scheduled stop — the most expensive single failure class left in this design.

Options, in increasing effort:
- **Restart instead of complete** (bounded: e.g. re-start the unit and only complete if it exits again within N minutes). `--hls-live-restart` already means the restarted pull re-enters at the top of the DVR window, so much of the missed content is recovered — at the cost of overlapping/backward PTS in the appended `.ts` (`StandardOutput=append:` keeps the same file), which the remux already survives with `-copyts` but which players show as a repeated/jumbled section. Real production captures already exhibit exactly this artifact.
- **Restart into a segment-suffixed file** (`<id>.part2.ts`) and concatenate at remux time, avoiding in-file overlap; more moving parts (repository/remux changes).
- Leave as-is and accept the loss for streams that genuinely end early (the common case) — but then at minimum log the exit reason from the streamlink log tail so a stall-exit is distinguishable from a real stream end after the fact.

This deserves an explicit owner decision because the current behavior is *correct* for genuinely-ended streams and the restart variants trade artifact-free files for completeness.

## 4. Retroactive same-rendition segment refetch (medium-large, highest ceiling)

The strongest documented technique for gapless live capture is not more patience and not parallel pulls — it is refetching missed, numbered segments from the platform's DVR window after the transient clears (see diagnostics doc §4.1; this is ytarchive's and yt-dlp `--live-from-start`'s model). Two realistic shapes for this repo:

- **Low-integration**: for recordings flagged as critical, run a second capture with a purpose-built archiver (ytarchive) alongside or instead of streamlink, accepting a different output pipeline for those. Cheap to trial manually before building anything.
- **Integrated**: post-capture (or post-stall), detect gap windows via the #2 script, then refetch the corresponding sequence-number range at the same rendition while the stream is still within its DVR window, and splice same-codec segments into the `.ts`. This is real engineering (playlist bookkeeping, splice tooling, timing constraints — refetch must happen before eviction, so it can't wait for the scheduled stop of a very long recording) and only worth it if gap frequency stays annoying after #1/#3.

Recommendation: trial the low-integration variant first; build nothing until it proves the refetch actually recovers the gap classes we see.

## 5. Automatic quality step-down mid-capture — not recommended

There is no low-effort way to do this: streamlink has no rendition-switching machinery at all (one quality resolved at startup, for the process lifetime), and no mainstream archiver implements ABR-style capture — they all retry the same quality per fragment instead, deliberately, because a retryable segment is better retried than permanently degraded. A wrapper could approximate step-down by killing the unit and restarting at a lower quality on stall detection, but that buys a restart discontinuity plus a permanently mixed-quality archive to avoid a gap that #1/#4 can often repair at full quality. Also, cross-quality gap *splicing* into one `-c copy` file is not cleanly feasible (SPS/PPS mismatch; see diagnostics doc §4.3) — so lower-quality fallback footage couldn't even be merged into the main file without re-encoding. Skip.

## 6. Parallel dual-quality recording — not recommended as redundancy

Per the diagnostics doc §5: origin/ingest/transcoder hiccups gap **all** renditions together (single-ingest transcode ladder), so a second quality only helps when the failure is delivery-side — and even then its footage cannot be `-c copy`-spliced into the main file (codec-parameter mismatch), so the archive is not repaired, you just own a second, lower-quality file with the window intact. Meanwhile it doubles bandwidth, disk, unit bookkeeping (a second transient unit + `.ts` + remux per recording), and UI surface for pieces/cuts.

If parallel capture is ever pursued for reliability, do it as **same-rendition dual pull** (identical bytes → a sequence-number/PTS merge is a true repair, the SMPTE 2022-7 shape) — but note both pulls originate from the same host-selection machinery in streamlink, so path diversity is not guaranteed, and the retroactive-refetch approach (#4) achieves the same repair for transient stalls at a fraction of the standing cost. Dual-*quality* recording is only worth considering as a viewer-facing feature (a fallback quality to watch), which is a product decision, not a reliability one.
