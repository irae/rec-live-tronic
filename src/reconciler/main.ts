import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertSupportedNodeVersion, loadConfig } from "../config.js";
import { openDatabase } from "../db/connection.js";
import { RecordingRepository } from "../recordings/repository.js";
import { UserSystemdClient } from "../systemd/client.js";
import { createPrivateStallClient, createPrivateTransitionClient, reconcileOnce } from "./reconcile-once.js";

export async function runOnce(): Promise<void> {
  assertSupportedNodeVersion();
  const config = loadConfig();
  const database = openDatabase(config.databasePath, { readonly: true });
  try {
    const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const summary = await reconcileOnce(new Date(), bootId, {
      config,
      recordings: new RecordingRepository(database),
      systemd: new UserSystemdClient(),
      transition: await createPrivateTransitionClient(config.privateSocketPath),
      markStall: await createPrivateStallClient(config.privateSocketPath),
    });
    console.log(JSON.stringify({ event: "reconcile_complete", ...summary }));
  } finally { database.close(); }
}

function isMainModule(): boolean { return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
if (isMainModule()) runOnce().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
