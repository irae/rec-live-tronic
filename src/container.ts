import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/connection.js";
import { createPrivateStallClient, createPrivateTransitionClient, reconcileOnce } from "./reconciler/reconcile-once.js";
import { RecordingRepository } from "./recordings/repository.js";
import { startServer } from "./server.js";
import { ProcessClient } from "./systemd/process-client.js";

process.umask(0o007);
const config = loadConfig();
const systemd = new ProcessClient(config.stopTimeoutSeconds);
const server = await startServer(config, process.versions.node, systemd);
const database = openDatabase(config.databasePath, { readonly: true });
const deps = {
  config,
  systemd,
  recordings: new RecordingRepository(database),
  transition: await createPrivateTransitionClient(config.privateSocketPath),
  markStall: await createPrivateStallClient(config.privateSocketPath),
};

const bootId = randomUUID();
const shutdown = new AbortController();
process.once("SIGTERM", () => shutdown.abort());
process.once("SIGINT", () => shutdown.abort());
while (!shutdown.signal.aborted) {
  try {
    await reconcileOnce(new Date(), bootId, deps);
  } catch (error) {
    console.error("Reconciliation failed", error);
  }
  try {
    await delay(config.reconcileIntervalSeconds * 1000, undefined, { signal: shutdown.signal });
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  }
}

database.close();
await Promise.all([systemd.shutdown(), server.close()]);
