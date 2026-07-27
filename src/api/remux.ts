import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rename, rm } from "node:fs/promises";

const execFileAsync = promisify(execFile);

// -copyts is load-bearing and non-obvious. Real streamlink captures (concatenated
// HLS segments) contain video PTS discontinuities. Without -copyts, ffmpeg's
// default mpegts timestamp handling "corrects" any jump past its discontinuity
// threshold by packing packets contiguously -- collapsing gaps out of the
// timeline (or, for backward jumps, adding a compensating offset that inflates
// it). Verified against two real production sources: a source with 15 forward
// video stalls (5s-40s each, ~185s total) remuxed without -copyts collapsed 14
// of them, leaving output 10s shorter than source; with -copyts every one of
// the 15 gaps reappears in the output at its original magnitude. A second
// source with two ~20s/~15s backward PTS resets remuxed without -copyts came
// out 35s LONGER than the source; with -copyts it matches within 0.001s.
// This is a no-seek, whole-file remux (unlike cut-extract.ts's trimmed
// extraction), so there's no seek point to re-base -- -start_at_zero and
// -output_ts_offset don't apply here. -avoid_negative_ts make_zero clamps any
// small negative-timestamp artifact from stream start offsets.
export function buildRemuxArgv(sourcePath: string, outputPath: string): string[] {
  return ["-y", "-loglevel", "error", "-copyts", "-i", sourcePath, "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", "-f", "mp4", outputPath];
}

async function verifyRemuxOutput(ffprobeBin: string, sourcePath: string, outputPath: string): Promise<void> {
  // Get source duration
  const sourceResult = await execFileAsync(ffprobeBin, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", sourcePath], { timeout: 10_000 });
  const sourceDuration = Number.parseFloat(sourceResult.stdout.trim());
  if (!Number.isFinite(sourceDuration)) {
    throw new Error("Failed to parse source duration");
  }

  // Get output duration
  const outputResult = await execFileAsync(ffprobeBin, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", outputPath], { timeout: 10_000 });
  const outputDuration = Number.parseFloat(outputResult.stdout.trim());
  if (!Number.isFinite(outputDuration)) {
    throw new Error("Failed to parse output duration");
  }

  // Verify durations match within 1 second
  if (Math.abs(sourceDuration - outputDuration) > 1) {
    throw new Error(`Duration mismatch: source ${sourceDuration}s, output ${outputDuration}s`);
  }

  // Verify output has exactly one video and one audio stream
  const streamsResult = await execFileAsync(ffprobeBin, ["-v", "error", "-show_entries", "stream=index,codec_type", "-of", "csv=p=0", outputPath], { timeout: 10_000 });
  const streamLines = streamsResult.stdout.trim().split("\n").filter(line => line.length > 0);

  // Deduplicate by stream index (in case of mid-file discontinuities causing ffprobe to re-emit stream info)
  const uniqueStreams = new Map<string, string>();
  for (const line of streamLines) {
    const [index, codecType] = line.split(",");
    if (index !== undefined) {
      uniqueStreams.set(index, codecType ?? "");
    }
  }

  let videoCount = 0;
  let audioCount = 0;
  for (const codecType of uniqueStreams.values()) {
    if (codecType === "video") videoCount++;
    else if (codecType === "audio") audioCount++;
  }

  if (videoCount !== 1 || audioCount !== 1) {
    throw new Error(`Invalid stream configuration: ${videoCount} video, ${audioCount} audio (expected 1 video, 1 audio)`);
  }
}

export async function remuxToMp4(ffmpegBin: string, ffprobeBin: string, sourcePath: string, outputPath: string): Promise<void> {
  const tmpPath = `${outputPath}.tmp`;
  try {
    // Run ffmpeg to temporary output
    await execFileAsync(ffmpegBin, buildRemuxArgv(sourcePath, tmpPath), { timeout: 600_000, maxBuffer: 10 * 1024 * 1024 });

    // Verify the temporary output
    await verifyRemuxOutput(ffprobeBin, sourcePath, tmpPath);

    // Atomically rename to final output path
    await rename(tmpPath, outputPath);
  } catch (error) {
    // Best-effort cleanup of temporary file
    try {
      await rm(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}
