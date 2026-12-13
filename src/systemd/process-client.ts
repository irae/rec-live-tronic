import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { Recording } from "../recordings/repository.js";
import { buildStreamlinkArgs } from "../reconciler/streamlink-command.js";
import { assertRecordingUnitName, type SystemdClient, type StopResult } from "./client.js";

interface Capture {
  child: ChildProcess;
  closed: Promise<void>;
  deadline?: NodeJS.Timeout;
  stopping?: Promise<StopResult>;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export class ProcessClient implements SystemdClient {
  private readonly captures = new Map<string, Capture>();
  private shuttingDown = false;

  constructor(private readonly stopTimeoutSeconds: number) {}

  async listRecordingUnits(): Promise<Set<string>> {
    return new Set(this.captures.keys());
  }

  async inspectRecordingUnit(name: string): Promise<{ active: boolean }> {
    return { active: this.captures.has(name) };
  }

  async startRecording(recording: Recording, config: Config, seconds: number): Promise<void> {
    const name = recording.unitName;
    assertRecordingUnitName(name);
    if (this.shuttingDown) throw new Error("Recorder is shutting down");
    if (this.captures.has(name)) throw new Error(`Already recording ${name}`);
    const args = buildStreamlinkArgs(recording, recording.cookiePath ?? undefined);
    const output = openSync(recording.tsPath, "a", 0o660);
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    let capture: Capture;
    try {
      const log = openSync(join(config.recordingsDir, `${recording.id}.log`), "a", 0o660);
      try {
        const child = spawn(config.streamlinkBin, args, { detached: true, stdio: ["ignore", output, log] });
        capture = { child, closed };
      } finally { closeSync(log); }
    } finally { closeSync(output); }

    const { child } = capture;
    this.captures.set(name, capture);
    child.once("close", (code, signal) => {
      clearTimeout(capture.deadline);
      if (this.captures.get(name) === capture) this.captures.delete(name);
      signalGroup(child, "SIGKILL");
      console.log("Capture closed", name, code, signal);
      resolve();
    });
    child.on("error", (error) => console.error("Capture error", name, error));
    try {
      await once(child, "spawn");
    } catch (error) {
      this.captures.delete(name);
      resolve();
      throw error;
    }
    await this.updateRuntimeMax(name, seconds);
  }

  async updateRuntimeMax(name: string, seconds: number): Promise<boolean> {
    const capture = this.captures.get(name);
    if (!capture) return false;
    clearTimeout(capture.deadline);
    capture.deadline = setTimeout(() => {
      void this.stopRecording(name).catch((error) => console.error("Capture timeout failed", name, error));
    }, seconds * 1000);
    return true;
  }

  async stopRecording(name: string): Promise<StopResult> {
    const capture = this.captures.get(name);
    if (!capture) return { confirmed: true };
    capture.stopping ??= this.stop(capture);
    return capture.stopping;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all(Array.from(this.captures.keys(), (name) => this.stopRecording(name)));
  }

  private async stop(capture: Capture): Promise<StopResult> {
    clearTimeout(capture.deadline);
    signalGroup(capture.child, "SIGTERM");
    const force = setTimeout(() => signalGroup(capture.child, "SIGKILL"), this.stopTimeoutSeconds * 1000);
    await capture.closed;
    clearTimeout(force);
    return { confirmed: true };
  }
}
