import { constants, realpathSync } from "node:fs";
import { access, chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createApp, type HealthReport } from "./app.js";
import { RecorderService } from "./api/service.js";
import { CookieRepository } from "./cookies/repository.js";
import { assertSupportedNodeVersion, loadConfig, type Config } from "./config.js";
import { openDatabase } from "./db/connection.js";
import { migrateDatabase } from "./db/migrate.js";
import { RecordingRepository } from "./recordings/repository.js";
import { CutDraftRepository } from "./recordings/cut-draft-repository.js";
import { UserSystemdClient, type SystemdClient } from "./systemd/client.js";

export interface RunningServer {
  close(): Promise<void>;
  publicServer: Server;
  privateServer: Server;
}

function listen(server: Server, options: Parameters<Server["listen"]>[0]): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

export async function startServer(config: Config = loadConfig(), nodeVersion = process.versions.node, systemd: SystemdClient = new UserSystemdClient()): Promise<RunningServer> {
  assertSupportedNodeVersion(nodeVersion);
  // 2770 (setgid) so files created inside are shared with the rec-media
  // group, matching install-root.sh's `install -d -m 2770` provisioning;
  // mkdir's mode only applies when it actually creates the directory, so
  // this only matters for a from-scratch bootstrap (e.g. local dev).
  await mkdir(config.dataDir, { recursive: true, mode: 0o2770 });
  await mkdir(config.cookiesDir, { recursive: true, mode: 0o2770 });
  await mkdir(config.recordingsDir, { recursive: true, mode: 0o2770 });
  await mkdir(dirname(config.privateSocketPath), { recursive: true, mode: 0o750 });

  const database = openDatabase(config.databasePath);
  migrateDatabase(database);
  const health = async (): Promise<HealthReport> => {
    let sqlite: HealthReport["sqlite"] = "ok";
    let recordings: HealthReport["recordings"] = "ok";
    try {
      database.prepare("SELECT 1").get();
    } catch {
      sqlite = "error";
    }
    try {
      await access(config.recordingsDir);
    } catch {
      recordings = "error";
    }
    let dependencies: HealthReport["dependencies"] = "ok";
    try {
      await access(config.streamlinkBin, constants.X_OK);
    } catch {
      dependencies = "error";
    }
    return { process: "ok", sqlite, recordings, dependencies };
  };

  const recorder = new RecorderService(new RecordingRepository(database), new CookieRepository(database), config, systemd, new CutDraftRepository(database));
  const publicServer = createServer(createApp({ health, recorder, config }));
  const privateServer = createServer(createApp({ health, recorder, privateApi: true }));
  try {
    await rm(config.privateSocketPath, { force: true });
    await listen(publicServer, { host: config.host, port: config.port });
    await listen(privateServer, config.privateSocketPath);
    await chmod(config.privateSocketPath, 0o600);
  } catch (error) {
    publicServer.close();
    privateServer.close();
    database.close();
    throw error;
  }

  const runSweeps = async (): Promise<void> => {
    await recorder.autoSweepTrash().catch((error: unknown) => {
      console.error("Auto-sweep trash failed:", error);
    });
    await recorder.sweepStaleCutDrafts().catch((error: unknown) => {
      console.error("Sweep stale cut drafts failed:", error);
    });
  };
  await runSweeps();
  const dailySweepInterval = setInterval(() => {
    runSweeps().catch(() => undefined);
  }, 24 * 60 * 60 * 1000);

  return {
    publicServer,
    privateServer,
    async close(): Promise<void> {
      clearInterval(dailySweepInterval);
      await Promise.all([close(publicServer), close(privateServer)]);
      database.close();
      await rm(config.privateSocketPath, { force: true });
    },
  };
}

function isMainModule(): boolean {
  return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  startServer().then(
    () => undefined,
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
