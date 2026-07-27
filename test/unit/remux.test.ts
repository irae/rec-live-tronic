import t from "tap";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdtemp, rm, stat, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { buildRemuxArgv, remuxToMp4 } from "../../src/api/remux.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixturesDir = join(__dirname, "../fixtures");

const execFileAsync = promisify(execFile);

const ffmpegBin = process.env.REC_LIVE_TEST_FFMPEG_BIN ?? "ffmpeg";
const ffprobeBin = process.env.REC_LIVE_TEST_FFPROBE_BIN ?? "ffprobe";

t.test("buildRemuxArgv emits copy, faststart, explicit mp4 format, copyts, and the tmp-safe output path", (t) => {
  const argv = buildRemuxArgv("/source/path.ts", "/output/path.mp4.tmp");
  t.same(argv, [
    "-y",
    "-loglevel",
    "error",
    "-copyts",
    "-i",
    "/source/path.ts",
    "-c",
    "copy",
    "-avoid_negative_ts",
    "make_zero",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    "/output/path.mp4.tmp",
  ]);
  t.end();
});

t.test("remuxToMp4 produces a verified mp4 from a real .ts and removes the .tmp", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rec-live-tronic-remux-"));
  const sourcePath = join(root, "source.ts");
  const outputPath = join(root, "output.mp4");
  try {
    // Synthesize a tiny real MPEG-TS source (2s, video + audio) so this test
    // exercises real ffmpeg muxer/format detection and verification
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=duration=2:size=64x64:rate=10",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=duration=2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-f",
      "mpegts",
      sourcePath,
    ]);

    // Remux to MP4
    await remuxToMp4(ffmpegBin, ffprobeBin, sourcePath, outputPath);

    // Verify output file exists and has content
    const output = await stat(outputPath);
    t.ok(output.isFile(), "output .mp4 file exists");
    t.ok(output.size > 0, "output .mp4 file is non-empty");

    // Verify temporary file was cleaned up
    t.rejects(stat(join(root, "output.mp4.tmp")), "temporary .tmp file does not exist");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

t.test("remuxToMp4 preserves a source video PTS gap so output duration still agrees with source (no collapse)", async (t) => {
  // Real streamlink HLS captures contain video stalls -- stretches where the
  // video PTS jumps forward tens of seconds while audio keeps flowing. Under a
  // naive `-c copy` remux (no -copyts) ffmpeg's mpegts discontinuity handling
  // collapses the gap out of the video timeline, so the remuxed output's overall
  // format=duration diverges from the source's -- exactly what made
  // verifyRemuxOutput's 1-second duration-agreement check reject two real
  // production recordings. This fixture reproduces that: video frames from
  // t=20..60 are dropped (a 40s gap, past ffmpeg's discontinuity threshold)
  // while audio stays continuous for the full 90s. Before the -copyts fix, the
  // remuxed output's duration diverged from the source by more than 1s and
  // verifyRemuxOutput rejected it.
  const root = await mkdtemp(join(tmpdir(), "rec-live-tronic-remux-gap-"));
  const sourcePath = join(root, "source.ts");
  const outputPath = join(root, "output.mp4");
  try {
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f", "lavfi", "-i", "testsrc2=duration=90:size=64x64:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=90",
      "-vf", "select='if(between(t,20,60),0,1)'", "-fps_mode", "passthrough",
      "-c:v", "libx264", "-g", "30", "-c:a", "aac", "-f", "mpegts", sourcePath,
    ]);

    // Should succeed -- with the -copyts fix, output duration agrees with source
    // within verifyRemuxOutput's 1-second tolerance. Under the old buildRemuxArgv
    // (no -copyts), this rejected with a "Duration mismatch" error.
    await remuxToMp4(ffmpegBin, ffprobeBin, sourcePath, outputPath);

    const output = await stat(outputPath);
    t.ok(output.isFile(), "output .mp4 file exists");
    t.ok(output.size > 0, "output .mp4 file is non-empty");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

t.test("remuxToMp4 rejects and leaves no output when verification fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rec-live-tronic-remux-fail-"));
  const sourcePath = join(root, "source.ts");
  const outputPath = join(root, "output.mp4");
  const failingFfprobe = join(root, "ffprobe-stub");

  try {
    // Synthesize a tiny real MPEG-TS source
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=duration=2:size=64x64:rate=10",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=duration=2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-f",
      "mpegts",
      sourcePath,
    ]);

    // Create a stub ffprobe that always exits with error
    await writeFile(failingFfprobe, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await chmod(failingFfprobe, 0o755);

    // Attempt remux with failing ffprobe
    await t.rejects(remuxToMp4(ffmpegBin, failingFfprobe, sourcePath, outputPath), "remux rejects when verification fails");

    // Verify output .mp4 does not exist
    t.rejects(stat(outputPath), "final .mp4 file does not exist");

    // Verify temporary file was cleaned up
    t.rejects(stat(join(root, "output.mp4.tmp")), "temporary .tmp file does not exist");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

t.test("remuxToMp4 correctly handles valid files with mid-file PTS discontinuities", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rec-live-tronic-remux-discontinuous-"));
  const sourcePath = join(root, "source.ts");
  const outputPath = join(root, "output.mp4");

  try {
    // Copy fixture that has a mid-file PTS discontinuity (two concatenated segments)
    // This fixture has genuinely 1 video + 1 audio stream, but ffprobe outputs
    // the stream list twice when queried with certain parameters, which used to
    // cause false verification failures
    const fixturePath = join(fixturesDir, "discontinuous-two-segment.ts");
    await copyFile(fixturePath, sourcePath);

    // Should succeed - the file is valid despite the PTS discontinuity
    await remuxToMp4(ffmpegBin, ffprobeBin, sourcePath, outputPath);

    // Verify output file exists and has content
    const output = await stat(outputPath);
    t.ok(output.isFile(), "output .mp4 file exists");
    t.ok(output.size > 0, "output .mp4 file is non-empty");

    // Verify temporary file was cleaned up
    t.rejects(stat(join(root, "output.mp4.tmp")), "temporary .tmp file does not exist");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
