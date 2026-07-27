import t from "tap";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reconcileOnce, type ReconcileDependencies } from "../../src/reconciler/reconcile-once.js";
import type { Recording, RecordingStatus } from "../../src/recordings/repository.js";
import type { Config } from "../../src/config.js";
import type { SystemdClient } from "../../src/systemd/client.js";

// A tsPath that never exists on disk, so hasOutput() resolves ENOENT -> false
// and every complete() lands on "failed" -- keeps these cases about which
// transition arguments fire, not about file I/O.
const missingTsPath = join(tmpdir(), "rec-live-tronic-nonexistent-unit-test.ts");

const baseConfig = { runtimeSafetySeconds: 60, stallRetryWindowSeconds: 180 } as unknown as Config;

function makeRecording(overrides: Partial<Recording>): Recording {
  return {
    id: "rec-unit",
    url: "https://www.youtube.com/watch?v=unit",
    title: "Unit",
    stage: null, artist: null, venue: null, event: null,
    trashedAt: null, cookieId: null, cookiePath: null, cutFromId: null,
    quality: "best",
    startAt: "2030-01-01T00:00:00.000Z",
    stopAt: "2030-01-01T01:00:00.000Z",
    status: "recording",
    unitName: "rec-unit.service",
    tsPath: missingTsPath,
    lastStartedBootId: "boot-a",
    lastStartedStopAt: "2030-01-01T01:00:00.000Z",
    stallDetectedAt: null,
    version: 1,
    createdAt: "2030-01-01T00:00:00.000Z",
    updatedAt: "2030-01-01T00:00:00.000Z",
    ...overrides,
  };
}

interface TransitionCall { id: string; status: RecordingStatus; bootId?: string; startedStopAt?: string; correctedStopAt?: string }

function makeDeps(recording: Recording, liveUnits: string[]): { deps: ReconcileDependencies; calls: TransitionCall[]; starts: string[]; stalls: Array<string | null> } {
  const calls: TransitionCall[] = [];
  const starts: string[] = [];
  const stalls: Array<string | null> = [];
  const systemd: SystemdClient = {
    async listRecordingUnits() { return new Set(liveUnits); },
    async startRecording(rec) { starts.push(rec.unitName); },
    async stopRecording(unitName) { return { confirmed: true }; },
    async inspectRecordingUnit() { return { active: false }; },
    async updateRuntimeMax() { return true; },
  };
  const deps: ReconcileDependencies = {
    config: baseConfig,
    recordings: { list: () => [recording] },
    systemd,
    async transition(rec, status, bootId, startedStopAt, correctedStopAt) {
      calls.push({ id: rec.id, status, bootId, startedStopAt, correctedStopAt });
      return "updated";
    },
    async markStall(_rec, stallDetectedAt) {
      stalls.push(stallDetectedAt);
      return "updated";
    },
  };
  return { deps, calls, starts, stalls };
}

t.test("first early exit on the same boot relaunches and records the stall onset, without completing", async (t) => {
  // status "recording", now < stop_at (active, not elapsed), unit NOT live,
  // lastStartedBootId === bootId, lastStartedStopAt === stopAt, no prior stall
  // -> the early-exit branch, first detection: relaunch + record stall onset.
  const recording = makeRecording({ stallDetectedAt: null });
  const { deps, calls, starts, stalls } = makeDeps(recording, []);
  const now = new Date("2030-01-01T00:30:00.000Z");
  await reconcileOnce(now, "boot-a", deps);
  t.same(starts, ["rec-unit.service"], "the unit is relaunched fresh, not completed");
  t.same(calls, [], "no status transition on a first stall detection");
  t.same(stalls, [now.toISOString()], "stall onset is recorded at the detection time");
  t.end();
});

t.test("a still-down unit within the retry window relaunches again without recording a new onset or completing", async (t) => {
  // A subsequent tick: stall already recorded 2 minutes ago (< 180s window),
  // unit still down -> relaunch again, onset unchanged, still no completion.
  const recording = makeRecording({ stallDetectedAt: "2030-01-01T00:20:00.000Z" });
  const { deps, calls, starts, stalls } = makeDeps(recording, []);
  await reconcileOnce(new Date("2030-01-01T00:22:00.000Z"), "boot-a", deps);
  t.same(starts, ["rec-unit.service"], "relaunches again within the window");
  t.same(calls, [], "still no completion within the window");
  t.same(stalls, [], "the stall onset is not rewritten on subsequent retries");
  t.end();
});

t.test("once the retry window is exhausted the recording completes, dated to the first stall detection", async (t) => {
  // stall recorded 4 minutes ago (>= 180s window), unit still down -> give up:
  // complete, with corrected stop_at at the ORIGINAL detection time, not now.
  const recording = makeRecording({ stallDetectedAt: "2030-01-01T00:20:00.000Z" });
  const { deps, calls, starts, stalls } = makeDeps(recording, []);
  await reconcileOnce(new Date("2030-01-01T00:24:00.000Z"), "boot-a", deps);
  t.same(starts, [], "no further relaunch once the window is exhausted");
  t.equal(calls.length, 1);
  t.equal(calls[0]?.status, "failed");
  t.equal(calls[0]?.correctedStopAt, "2030-01-01T00:20:00.000Z", "stop_at dates to the first stall detection, not now");
  t.same(stalls, [], "no stall write on the give-up path");
  t.end();
});

t.test("a unit that comes back live clears the stall, so a later stall gets a fresh window", async (t) => {
  // Recovery: unit live again with lastStartedStopAt === stopAt (not a
  // pending-extend) and a prior stall recorded -> clear the stall tracking.
  const recovered = makeRecording({ stallDetectedAt: "2030-01-01T00:20:00.000Z" });
  const recoveredDeps = makeDeps(recovered, ["rec-unit.service"]);
  await reconcileOnce(new Date("2030-01-01T00:25:00.000Z"), "boot-a", recoveredDeps.deps);
  t.same(recoveredDeps.stalls, [null], "the stall tracking is cleared on recovery");
  t.same(recoveredDeps.starts, [], "no relaunch while live");
  t.same(recoveredDeps.calls, [], "no completion while live");

  // A brand-new stall after recovery (stallDetectedAt null again) must get its
  // own fresh window: even long after the old onset, it relaunches rather than
  // immediately hitting the bound.
  const fresh = makeRecording({ stallDetectedAt: null });
  const freshDeps = makeDeps(fresh, []);
  const freshNow = new Date("2030-01-01T00:50:00.000Z");
  await reconcileOnce(freshNow, "boot-a", freshDeps.deps);
  t.same(freshDeps.starts, ["rec-unit.service"], "a post-recovery stall relaunches on a fresh window");
  t.same(freshDeps.calls, [], "a post-recovery stall does not immediately complete");
  t.same(freshDeps.stalls, [freshNow.toISOString()], "the fresh stall onset is recorded anew");
  t.end();
});

t.test("does not correct stop_at when the reconciler force-stops at/after the schedule", async (t) => {
  // now >= stop_at (elapsed), unit not live -> complete() via the elapsed
  // gate, which must not carry a corrected stop_at.
  const recording = makeRecording({ stopAt: "2030-01-01T00:10:00.000Z" });
  const { deps, calls } = makeDeps(recording, []);
  await reconcileOnce(new Date("2030-01-01T00:20:00.000Z"), "boot-a", deps);
  t.equal(calls.length, 1);
  t.equal(calls[0]?.status, "failed");
  t.equal(calls[0]?.correctedStopAt, undefined, "elapsed force-stop leaves stop_at unchanged");
  t.end();
});

t.test("does not correct stop_at when adopting after a reboot", async (t) => {
  // active, not live, lastStartedBootId !== bootId -> relaunch + a
  // status "recording" transition, never a stop-time correction.
  const recording = makeRecording({ lastStartedBootId: "old-boot" });
  const { deps, calls, starts } = makeDeps(recording, []);
  await reconcileOnce(new Date("2030-01-01T00:30:00.000Z"), "boot-a", deps);
  t.same(starts, ["rec-unit.service"], "reboot adoption relaunches the unit");
  t.equal(calls.length, 1);
  t.equal(calls[0]?.status, "recording");
  t.equal(calls[0]?.correctedStopAt, undefined, "reboot adoption leaves stop_at unchanged");
  t.end();
});
