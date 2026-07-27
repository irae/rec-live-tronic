# Capture-Gap Diagnostics and Live-Stream Capture Reliability

A general-purpose reference for diagnosing internal stream gaps in HLS live captures (streamlink → MPEG-TS → ffmpeg `-c copy` remux) and for understanding what capture reliability can and cannot be engineered. Written for reuse in future incidents; no specific recording is discussed.

Context, briefly: this project captures a single fixed-quality HLS rendition of a live stream. Real captures were found to contain genuine internal stalls (one elementary stream freezes for seconds to tens of seconds while the other keeps flowing), visible in streamlink's log as `Encountered a stream discontinuity`. The remux/extract pipeline already preserves these gaps honestly (`-copyts` et al. — see `src/api/remux.ts`); this document is about *diagnosing* such gaps correctly and about whether they can be *prevented*.

## Summary

- **Timestamp anchoring (§1).** MPEG-TS captures of live streams do not start their clock at zero — the PTS clock is the origin's running transport clock, and real captures here start at arbitrary values (thousands of seconds). Elapsed-time-into-recording is `PTS − format.start_time` from the *same file's own* `ffprobe` output, never `PTS − <assumed or back-calculated baseline>`. A single-point secondhand baseline was verified to produce a ~45 s position error on a real capture; the file's own `start_time` reproduced the player-observed position exactly.
- **VBR/VFR is a red herring (§1.5).** PTS values are explicit per-packet timestamps; bitrate and frame-rate variability have zero effect on PTS-based timing. They only corrupt estimates *derived from counting* (frame count ÷ nominal fps), which is precisely the method to avoid.
- **The shipped streamlink flags reduce but cannot eliminate gaps (§2).** Longer deadlines/timeouts only buy patience against playlist stalls; they cannot recreate segments the origin never produced, and streamlink concatenates across discontinuities without correction by design (upstream: unsupported).
- **Official clients survive the same hiccups through ABR + deep buffers + host failover (§3)** — three mechanisms a fixed-quality single-connection capture deliberately forgoes.
- **The strongest practical reliability upgrades (§4)** are, in order: retroactive segment refetch within the DVR window (what dedicated YouTube archivers do), supervised restart with DVR-backfill, and parallel capture. Mid-capture quality step-down is not something streamlink supports.
- **Parallel dual-rendition capture protects only against delivery-path failures (§5).** All renditions are transcoded from one ingest; origin/encoder hiccups gap every rendition at once (correlated). Independent-failure benefit exists only for per-rendition delivery problems, so it is partial insurance, not redundancy.

---

## 1. Locating a gap in time: why naive PTS arithmetic goes wrong

### 1.1 The failure mode

A gap found by scanning packet timestamps is located at some absolute PTS value, e.g. "video PTS jumps +15.03 s at PTS 63821.3". To report that as "the stall is at 2:35 into the recording" you must subtract a zero-reference. The tempting shortcuts are all wrong:

- **Assuming PTS starts at 0.** It does not. Live-HLS MPEG-TS segments carry the origin's running 90 kHz transport clock. Real captures verified here started at `start_time` ≈ 2901 s and ≈ 63666 s.
- **Back-calculating a baseline from one secondhand reference point** ("an earlier analysis said the gap was at X relative to some window, so the baseline must be PTS − X"). If that reference's own zero point was misunderstood — e.g. it was relative to a trim window, not to recording start — every derived position inherits the error. This exact mistake produced a ~45 s position error on a real capture: a stall computed at ~3:15 elapsed was actually at 2:35.

### 1.2 The authoritative zero-reference

`ffprobe` reports the container's start time and each stream's start time directly:

```
ffprobe -v error -show_entries format=start_time,duration:stream=codec_type,start_time -of json input.ts
```

`format.start_time` is "the position of the first frame of the component", deduced from the per-stream values ([AVFormatContext.start_time](https://ffmpeg.org/doxygen/trunk/structAVFormatContext.html)) — in practice the earliest stream `start_time` in the file (verified below). This is the anchor. On a real capture:

- source `.ts`: `format.start_time = 63666.331` (audio), video stream `start_time = 63666.349` (+18 ms — see §1.4);
- the same file remuxed with `-copyts -avoid_negative_ts make_zero`: `format.start_time = 0.000`, audio at 0.000, video at 0.017 — i.e. the remux subtracted exactly `format.start_time` from every packet.

So for the delivered MP4, **player-displayed elapsed time equals `raw source PTS − source format.start_time`**, to the millisecond. Verified end-to-end: a `+15.03 s` video PTS jump at raw PTS 63821.316 → `63821.316 − 63666.349 = 154.97 s` ≈ 2:35 — matching where a human watching the remuxed file actually saw the freeze, and 40+ s away from the mis-anchored ~3:15 estimate.

### 1.3 Step-by-step methodology

To locate stalls/gaps in a raw capture and report positions a human can verify against a paused player:

1. **Read the file's own anchors first.**
   `ffprobe -v error -show_entries format=start_time,duration:stream=codec_type,start_time -of json input.ts`
   Record `format.start_time` and each stream's `start_time`. Never substitute a remembered, assumed, or back-calculated value.
2. **Scan each elementary stream separately.** Audio and video gap independently (that is the symptom being diagnosed), so a single merged packet list hides which stream stalled:
   `ffprobe -v error -select_streams v -show_entries packet=pts_time -of csv=p=0 input.ts`
   (repeat with `-select_streams a`). Compute successive deltas; flag anything above ~2× the nominal frame/packet interval. For 30 fps video a delta > 0.5 s is unambiguous; for AAC (~21–23 ms per frame) > 0.5 s likewise.
3. **Check monotonicity before trusting any subtraction.** If the scan shows *backward* PTS jumps (real captures here have shown −15 s/−20 s resets from overlapping re-downloads after a restart), then `PTS − start_time` is no longer "elapsed play time" past the first backward jump — the timeline overlaps itself, and positions after the reset must be reasoned about jump-by-jump. Report backward jumps explicitly instead of pretending a single linear timeline exists.
4. **Convert to elapsed time using the file's own anchor:** `elapsed = pts_time − format.start_time`. Prefer the per-stream `start_time` of the stream you are scanning when sub-100 ms precision matters (§1.4).
5. **Cross-validate against one independently known reference point** before publishing positions: play the delivered file, pause at (or near) one computed gap, and confirm the player clock agrees within a few seconds. One confirmed point validates the anchor for every other computed position; skipping this step is how a systematically shifted set of "confirmed" positions gets published.
6. **If the delivered file is a trimmed extraction rather than a whole-file remux**, its zero is the cut point, not the recording start. Positions in the piece = source elapsed − cut start (and here, cut starts may have been keyframe-snapped slightly earlier than requested — check the extraction's actual start against the source before comparing clocks).
7. **Sanity-check totals.** Sum of forward gaps ≈ (PTS span) − (frame count ÷ nominal fps) for constant-frame-rate video. On a real capture: 163 800 frames ÷ 30 fps = 5460 s vs a PTS span of 5645 s — difference 185 s, exactly the sum of the 15 detected gaps. If these don't reconcile, the scan missed something.

### 1.4 Small fixed offsets and player-clock semantics

- **Audio/video start skew is real but tiny.** Streams in one capture start within tens of milliseconds of each other (18 ms measured here; the remux clamps the residue with `-avoid_negative_ts make_zero`). This is the same order as one video frame and irrelevant to locating a multi-second stall — but it is why per-stream `start_time` differs from `format.start_time`, and which one is "zero" in the output depends on the earliest stream.
- **AAC priming samples**: AAC codes fixed 1024-sample frames, and standard encoders emit one to two frames of priming/encoder delay (~23–46 ms at 44.1 kHz; ISO/IEC 14496-3) that containers may or may not signal for trimming. Again: milliseconds, not seconds — never the explanation for a tens-of-seconds discrepancy.
- **Player elapsed time is presentation-timeline position, not wall-clock watched.** A player's clock shows the current frame's presentation timestamp on the (re-zeroed) container timeline. Across a preserved gap the clock *jumps* with the timestamps (frozen frame at 2:35 then next frame at 2:50); it does not tick smoothly through the freeze in all players. Startup buffering delays when frames *appear* but does not shift what the clock *reads*. PCR (the TS program clock) governs decoder pacing/mux timing, not displayed position; displayed position comes from PTS ([ISO/IEC 13818-1 §2.7.1 PCR / §2.4.3.7 PTS](https://www.iso.org/standard/75928.html)).
- **PTS wraparound:** MPEG-TS PTS is a 33-bit 90 kHz counter that wraps every ~26.5 h. Captures approaching or crossing a wrap need wrap-aware delta logic; a "negative jump of ~95 443 s" is a wrap, not a reset.

### 1.5 Does VBR or VFR affect timestamp accuracy? No — and here is why

PTS is an explicit per-access-unit field in the PES header (ISO/IEC 13818-1 §2.4.3.7): every frame carries its own presentation time written by the encoder/muxer. Nothing in PTS-based analysis infers time from bitrate, byte position, or frame count, so:

- **VBR (variable bitrate)** changes how many *bytes* a time interval occupies. Byte-position-based estimates (e.g. "the gap is 60% into the file, so 60% of the duration") are wrong under VBR — but no PTS-based method uses byte position.
- **VFR (variable frame rate)** changes how many *frames* a time interval occupies. Frame-counting estimates (`frame_number ÷ nominal_fps`) are wrong under VFR — and also wrong under *constant* frame rate the moment the capture has gaps, which is the whole premise (§1.3 step 7: counting gave 5460 s for a 5645 s file).

So neither VBR nor VFR can explain a mis-located gap in a PTS-anchored analysis; they only invalidate the shortcut methods this document already rules out. The one legitimate caveat: `avg_frame_rate`/`r_frame_rate` as reported by ffprobe are summaries, not per-frame truth — use actual `pts_time` values, never rate-derived arithmetic.

---

## 2. What the streamlink resilience flags do and do not fix

Flags in use: `--hls-live-restart --retry-streams 5 --retry-max 0 --stream-segmented-queue-deadline 12 --stream-timeout 120` (streamlink 8.x; the deadline option replaced the deprecated `--hls-segment-queue-threshold` — [CLI docs](https://streamlink.github.io/cli.html), [deprecations](https://streamlink.github.io/deprecations.html)).

What each actually governs, per streamlink's docs/source:

- **`--stream-segmented-queue-deadline`** is a *multiplication factor* of the playlist's `targetduration` (default 3.0), bounding how long the HLS worker waits for *new segments to appear in the playlist* before concluding the stream ended. Tripping it is a **terminal stop** (the worker ends the stream; there is no retry at this level), and its documented intent is early stop detection: "to be able to stop early when the end of a stream is not announced by the server... Lower values will decrease the latency, but will also increase the chance of buffering." Raising it to 12 means a playlist stall must persist ~12× targetduration before streamlink gives up entirely — preventing *premature process exit* during transient origin stalls, not filling them. (Users report early termination can still occur even at extreme settings: [streamlink#6757](https://github.com/streamlink/streamlink/issues/6757).)
- **`--stream-timeout 120`** is the analogous backstop on the stream read itself.
- **`--retry-streams 5` / `--retry-max 0`** govern the *initial stream-list lookup* retry loop (retry every 5 s, forever) — they do not provide segment-level recovery inside a running session ([CLI docs](https://streamlink.github.io/cli.html)).
- **Per-segment recovery** is governed by different knobs entirely: `--stream-segment-attempts` (default 3) and `--stream-segment-timeout` (default 10 s). After 3 failed attempts a segment is **skipped, with no filler inserted** — leaving a real PTS gap in the output.
- **`--hls-live-restart`**: "Skip to the beginning of a live stream, or as far back as possible" ([CLI docs](https://streamlink.github.io/cli.html)) — on a supervisor restart, a fresh process re-enters at the start of the current DVR window, which can recover a gap *if* the missed content is still within the window (and produces overlapping/backward-jumping timestamps in an append-mode output file — see §1.3 step 3).

**What the flags genuinely improve:** transient playlist stalls shorter than the deadline no longer kill the process (previously the routine cause of "Stream ended" restarts), and slow-but-recoverable segment fetches get more room. Expect fewer *process exits*, and therefore fewer restart-induced discontinuities.

**What remains structurally unavoidable, at any deadline/timeout setting:**

1. **Origin/encoder-side gaps.** If the origin never produced segments for a rendition during a window, no client-side patience recreates them. Streamlink can only download what the playlist advertises.
2. **Discontinuity splices.** On an `EXT-X-DISCONTINUITY` / sequence renumbering (or resumed output), streamlink's HLS writer logs `Encountered a stream discontinuity. This is unsupported and will result in incoherent output data` (`hls.py`) and keeps concatenating bytes as-is — no timestamp realignment, no filler. Correct discontinuity handling is a long-open upstream request ([streamlink#4535](https://github.com/streamlink/streamlink/issues/4535)); the opt-in `--hls-segment-skip-discontinuity` ([PR #2369](https://github.com/streamlink/streamlink/pull/2369)) *drops* the spliced content instead of fixing it.
3. **Per-segment failures beyond the 3-attempt budget** are skipped silently regardless of the queue deadline (separate knobs; see above). Raising `--stream-segment-attempts` widens this budget but a segment the CDN will not serve within the live window is still lost.
4. **Manifest/session rotations.** A genuinely new manifest after a stream hiccup is a new stream from streamlink's perspective; an in-progress worker does not transparently follow it. Supervisor restart + `--hls-live-restart` bounds this loss to content that has scrolled out of the DVR window, plus an overlapping-timeline artifact in the output.

Net: the flags convert many would-be *fatal restarts* into *honest in-file gaps or nothing at all*; they cannot eliminate the gap classes above. (Findings verified against streamlink 8.4.0 docs/source, mid-2026.)

## 3. Why official clients don't stall when a fixed-quality capture does

Three mechanisms, in decreasing order of documentation quality:

1. **Client buffer depth.** YouTube Live's latency setting is an explicit buffer-vs-latency trade documented by Google: Normal latency is recommended "for unstable connections", Low ~5–15 s behind live, Ultra-low ~2–5 s, with Google's own help text warning that lower latency raises buffering risk ([YouTube Help: live latency](https://support.google.com/youtube/answer/7444635)). A Normal-latency viewer is playing tens of seconds behind the live edge — a 10–20 s segment-availability stall drains buffer invisibly and refills afterward. A capture client pulling at the live edge has no such cushion for *availability* stalls: if segments don't exist yet, buffering more of the past doesn't help produce the missing present.
2. **Adaptive bitrate step-down.** The player switches renditions in real time based on connection quality. The specific algorithm is proprietary and undocumented (buffer-based/throughput-based hybrids like BOLA are industry practice, not confirmed YouTube behavior — treat as inference). Step-down masks *throughput* problems; note it does not by itself mask an origin-side stall where no rendition has fresh segments.
3. **Delivery-host failover.** googlevideo playback URLs embed alternate host candidates (the `mn=` parameter carries multiple hostname fragments used to construct fallback `r{N}---{host}.googlevideo.com` endpoints), and official clients retry alternate hosts when one fails — corroborated by yt-dlp maintainers describing browser behavior third-party downloaders lack ([yt-dlp#283](https://github.com/yt-dlp/yt-dlp/issues/283)). This is reverse-engineered community knowledge, not official documentation, but well-corroborated. streamlink implements none of it: one rendition, one host selection, one TCP path.

On the HLS-spec side: RFC 8216 itself defines **no redundancy mechanism** (the word "redundant" does not appear in the RFC; it only specifies playlist-reload robustness rules, §6.3.4) — the familiar "redundant variant streams" pattern (duplicate `EXT-X-STREAM-INF` entries pointing at backup servers, failover on 4xx/5xx) is an Apple authoring-spec convention ([HLS Authoring Specification](https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices), [Mux write-up](https://www.mux.com/blog/survive-cdn-failures-with-redundant-streams)), and the formal successor is Content Steering in the not-yet-final [rfc8216bis draft, §7](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis-22). YouTube's live HLS manifests are not known to advertise redundant variants; its failover lives in the host-candidate scheme above.

The structural difference is therefore not one trick but posture: official clients treat every fetch as replaceable (another rendition, another host, another moment thanks to buffer), while a fixed-quality single-path capture treats every fetch as the only acceptable outcome. Also relevant: YouTube has been migrating playback paths to its proprietary SABR/UMP server-side-ABR protocol (2024–2026, community-documented); whether/when this affects the live-HLS `.m3u8` path that capture tools consume could not be verified and is worth re-checking before betting new engineering on HLS specifics.

## 4. Engineering approaches to gapless capture

Real-world techniques, from strongest/cheapest to heaviest:

### 4.1 Retroactive segment refetch within the DVR window (strongest fit for HLS capture)

Live segments are addressed by sequence number and remain fetchable for a trailing DVR window (large platforms keep hours; availability ends when segments age out — long-stream tooling reports ~120 h reachback limits on YouTube: [yt-dlp#3443](https://github.com/yt-dlp/yt-dlp/issues/3443)). A recorder that records *which* sequence numbers failed can simply re-request exactly those numbers later, once the transient stall has cleared, and splice the same-rendition bytes into place — same codec parameters, no re-encode, a true gap *repair* rather than mitigation. This is precisely how dedicated live archivers behave:

- **ytarchive** fetches numbered fragments and retries each up to `--retry-frags N` times ("0 to retry indefinitely") — indefinite per-fragment retry against the DVR window ([README](https://github.com/Kethsar/ytarchive/blob/master/README.md)).
- **yt-dlp `--live-from-start`** is built on the same numbered-fragment model with per-fragment retry on transient errors; its documented failure mode (fragments evicted → stall) confirms backfill works only within the retention window ([yt-dlp#2412](https://github.com/yt-dlp/yt-dlp/issues/2412), [#15921](https://github.com/yt-dlp/yt-dlp/issues/15921)).
- **N_m3u8DL-RE** likewise offers per-segment `--download-retry-count` ([repo](https://github.com/nilaoda/N_m3u8DL-RE)).

Streamlink's linear pull-to-stdout model (bounded 3-attempt budget, then skip forever) is the weakest of these at exactly this point.

### 4.2 Redundant parallel capture

Broadcast IP contribution solves loss with **SMPTE ST 2022-7 seamless protection switching**: the *identical* RTP stream is sent over two network paths and the receiver merges packet-by-packet, taking whichever copy arrives first ([Elecard](https://www.elecard.com/page/st2022-7), [Radio World](https://www.radioworld.com/industry/what-is-smpte-2022-7-why-should-you-care)). The load-bearing requirement is bit-identical duplicates — redundancy at the *delivery* layer, never across different encodes. OTT equivalents follow the same shape: Apple HLS **Content Steering** pathways fail over between CDNs serving the same content ([WWDC21](https://developer.apple.com/videos/play/wwdc2021/10141/)); AWS **MediaLive standard-channel + MediaPackage dual-ingest** runs two timecode-synchronized pipelines producing aligned segments that the packager merges per-segment ([MediaLive redundancy](https://docs.aws.amazon.com/medialive/latest/ug/plan-redundancy-mode.html), [resiliency](https://docs.aws.amazon.com/medialive/latest/ug/resiliency-channel.html)).

For a capture client, the analogue is two parallel pulls of the **same rendition** (ideally via different network paths/edges), merged after the fact by sequence number/PTS. Same-rendition parallel capture gives true splice-compatible redundancy; different-rendition parallel capture does not (see §4.3 and §5).

### 4.3 Gap-filling with lower-quality footage: honest limits

Splicing a parallel lower-quality capture's window into the main capture with `-c copy` is **not cleanly feasible**. ffmpeg's concat demuxer requires all inputs to share codec parameters/resolution/timebase; mismatches hard-fail or produce files that play only in tolerant players ([Mux concat guide](https://www.mux.com/articles/stitch-multiple-videos-together-with-ffmpeg)). H.264 does allow mid-stream SPS/PPS changes in principle, but real decoder support for in-band resolution changes inside one progressive MP4 track is inconsistent and documented to freeze some players ([Apple forum](https://developer.apple.com/forums/thread/127686), [Cardinal Peak on SPS](https://www.cardinalpeak.com/blog/the-h-264-sequence-parameter-set)). The workable variants are all heavier: re-encode the whole output (defeats `-c copy` archival fidelity), upscale-re-encode just the patch and re-encode at splice boundaries, or deliver the patch as a separate segment behind an HLS discontinuity. No established tool does automatic cross-quality codec-level gap splicing.

### 4.4 Automatic quality step-down while capturing

No real archiving tool implements ABR-style capture. streamlink resolves one rendition at startup and keeps it for the process lifetime (no rendition-switching machinery exists; confirmed by maintainers: [streamlink#3733](https://github.com/streamlink/streamlink/issues/3733), [discussion #4777](https://github.com/streamlink/streamlink/discussions/4777)); ytarchive/yt-dlp/N_m3u8DL-RE all retry the *same* quality per fragment rather than stepping down. That is a deliberate archival trade: a stalled rendition is usually better served by retrying (the segment almost always becomes fetchable within the DVR window) than by permanently degrading the archive. A wrapper could approximate step-down by killing and restarting the capture at a lower quality, but that adds a restart discontinuity and mixed-quality output for a problem §4.1 solves without either.

## 5. Is parallel dual-rendition capture real redundancy?

The question: do two parallel HLS pulls of *different quality renditions* of the same live stream fail independently (one can cover the other's gap) or together (both gap at once)? The answer splits by failure layer:

- **Origin/ingest/transcoder failures are correlated.** All renditions of a live stream are transcoded from a single ingest ([Google's live encoder guidance](https://support.google.com/youtube/answer/2853702) documents the single-ingest → multi-rendition ladder). If the broadcaster's uplink, the ingest, or the transcode ladder hiccups, every rendition gaps at the same timeline position. Dual-quality capture recovers nothing here. (The "correlated" conclusion is inference from the documented single-ingest architecture, not a Google statement about failure correlation.)
- **Delivery-path failures are plausibly independent.** Each rendition (itag) is fetched via its own googlevideo URL and can resolve to different edge hosts (per the host-candidate scheme in §3). An edge-node, cache, or network-path problem specific to one rendition's segment fetches need not affect the other. This is architecturally reasonable but not empirically documented — no source confirms measured (in)dependence of per-rendition edge failures.
- **Unverifiable but likely: renditions share one segment clock.** Standard ladder encoding keyframe-aligns renditions so ABR switching works; no YouTube-specific confirmation was found. If true, it makes cross-rendition *position mapping* easy but changes nothing about failure correlation.

Two further deflators for the dual-quality idea specifically:

1. Even when the failure *is* delivery-side and the second rendition sails through, §4.3 applies: the good rendition's window cannot be `-c copy`-spliced into the main capture (different SPS/PPS/resolution). The benefit is "a lower-quality copy of the missed window exists somewhere", not "the archive is repaired".
2. The same parallelism spent on the **same rendition** (two pulls, ideally via different paths/edges) buys strictly more: identical bytes, so a merge by sequence number/PTS is a true repair — the capture-side analogue of SMPTE 2022-7's identical-stream requirement (§4.2). And retroactive same-rendition refetch (§4.1) buys most of that benefit without a second continuous session at all, because delivery-side stalls are transient while the DVR window is long.

**Conclusion:** dual-*quality* capture is partial insurance against delivery-path failures only, cannot repair the primary file, and is dominated by same-rendition refetch/duplication for every reliability purpose. Its honest use case is viewer-facing quality fallback, not capture redundancy.

## References

Primary sources cited inline throughout. Entry points: streamlink CLI docs (https://streamlink.github.io/cli.html), ffmpeg/ffprobe documentation (https://ffmpeg.org/ffprobe.html, https://ffmpeg.org/ffmpeg.html), RFC 8216 and the rfc8216bis draft (https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis), ISO/IEC 13818-1 (MPEG-TS timing model), Apple HLS Authoring Specification, AWS MediaLive/MediaPackage redundancy docs, ytarchive and yt-dlp repositories. All hands-on numbers in §1 were measured on real captures from this project's production host with ffprobe 8.x.
