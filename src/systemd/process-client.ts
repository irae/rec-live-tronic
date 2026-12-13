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

export class ProcessClient implements SystemdClient {
  private readonly captures = new Map<string, Capture>();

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
    if (this.captures.has(name)) throw new Error(`Already recording ${name}`);
    const args = buildStreamlinkArgs(recording, recording.cookiePath ?? undefined);
    const output = openSync(recording.tsPath, "a", 0o660);
    let child: ChildProcess;
    try {
      const log = openSync(join(config.recordingsDir, `${recording.id}.log`), "a", 0o660);
      try {
        child = spawn(config.streamlinkBin, args, { stdio: ["ignore", output, log] });
      } finally { closeSync(log); }
    } finally { closeSync(output); }

    const closed = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        clearTimeout(capture.deadline);
        this.captures.delete(name);
        console.log("Capture closed", name, code, signal);
        resolve();
      });
    });
    const capture: Capture = { child, closed };
    this.captures.set(name, capture);
    child.on("error", (error) => console.error("Capture error", name, error));
    await once(child, "spawn");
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

  private async stop(capture: Capture): Promise<StopResult> {
    clearTimeout(capture.deadline);
    capture.child.kill("SIGTERM");
    const force = setTimeout(() => capture.child.kill("SIGKILL"), this.stopTimeoutSeconds * 1000);
    await capture.closed;
    clearTimeout(force);
    return { confirmed: true };
  }
}
