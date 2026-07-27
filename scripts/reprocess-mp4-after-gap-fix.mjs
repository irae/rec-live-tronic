#!/usr/bin/env node

// Bulk maintenance for the PTS-gap remux/cut-extract fixes (commits 4427cda,
// aa396ba). Every recording already converted to .mp4 under the OLD buggy code
// must be reprocessed with the fixed code to actually benefit.
//
// Candidate universe: every recorded row whose ts_path already ends in .mp4
// (i.e. it was remuxed/extracted to .mp4 under the old code), regardless of
// cut_from_id. Each candidate is routed by whether its ORIGINAL .ts source
// still exists on disk -- NOT by cut_from_id nullness, because cut-extraction
// changed over time:
//   * OLD-style cut pieces were extracted as .ts and later auto-remuxed to
//     .mp4 by the generic backfill sweep, so their .ts sibling still exists.
//   * NEW-style (post Phase 6a) cut pieces are extracted natively as .mp4 from
//     a segment of the source's .ts and never had a .ts of their own.
//
// Routing rule, applied per row against <recordingsDir>/<id>.ts:
//   Part A  (.ts exists, cut or not): revert ts_path back to that .ts, delete
//           the stale .mp4, then let POST /recordings/backfill-mp4 reprocess it
//           with the now-fixed remux. The original .ts is never touched.
//   Part B  (.ts missing AND cut_from_id set -- native-mp4 cut piece, nothing
//           to revert to): delete the row + its .mp4, and restore its source
//           (un-trash + strip keepCutDraft's " (original recording)" title
//           suffix) so the owner can manually re-run Cut/Keep. A source with
//           multiple derived children is restored only once.
//   Anomaly (.ts missing AND cut_from_id null): a regular recording with no
//           .ts -- should never happen; reported, never mutated.
//
// Usage:
//   node reprocess-mp4-after-gap-fix.mjs <db-path> <recordings-dir> <base-url> [--apply]
//     <db-path>          path to rec-live-tronic.sqlite
//     <recordings-dir>   directory holding <id>.ts / <id>.mp4 files
//     <base-url>         base URL for the backfill HTTP call and watch links,
//                        e.g. http://127.0.0.1:8787
//     --apply            actually perform writes/deletes/HTTP; default is DRY RUN
//
// Default (no --apply) is a DRY RUN: it makes ZERO database writes, ZERO file
// deletions, and ZERO HTTP calls -- it only prints what it WOULD do.

import Database from "better-sqlite3";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const KEEP_SUFFIX = " (original recording)";

function watchUrl(baseUrl, id) {
  return `${baseUrl.replace(/\/+$/, "")}/watch/${id}`;
}

function stripKeepSuffix(title) {
  return title.endsWith(KEEP_SUFFIX) ? title.slice(0, -KEEP_SUFFIX.length) : title;
}

// Best-effort synchronous unlink that tolerates a missing file (ENOENT),
// mirroring the app's own purge/unlink error handling.
function tryUnlink(path) {
  try {
    unlinkSync(path);
    return { deleted: true };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { deleted: false, missing: true };
    }
    return { deleted: false, error };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const positional = args.filter((arg) => arg !== "--apply");
  const [dbPath, recordingsDir, baseUrl] = positional;

  if (!dbPath || !recordingsDir || !baseUrl) {
    console.error("Usage: node reprocess-mp4-after-gap-fix.mjs <db-path> <recordings-dir> <base-url> [--apply]");
    console.error("\n  <db-path>         path to rec-live-tronic.sqlite");
    console.error("  <recordings-dir>  directory holding <id>.ts / <id>.mp4 files");
    console.error("  <base-url>        e.g. http://127.0.0.1:8787 (backfill HTTP call + watch links)");
    console.error("\nDefault behavior (no --apply): DRY RUN -- zero writes, zero deletions, zero HTTP.");
    console.error("With --apply: perform Part A reverts + Part B deletes/restores, then POST /recordings/backfill-mp4.\n");
    process.exit(1);
  }

  let db;
  try {
    db = new Database(dbPath);
  } catch (error) {
    console.error(`Failed to open database: ${dbPath}`);
    console.error(error.message);
    process.exit(1);
  }

  console.log(`Database:       ${dbPath}`);
  console.log(`Recordings dir: ${recordingsDir}`);
  console.log(`Base URL:       ${baseUrl}`);
  console.log(`Mode:           ${apply ? "APPLY (writing/deleting/HTTP)" : "DRY RUN (no changes)"}`);
  console.log("");

  try {
    const sep = "=".repeat(100);

    // Candidate universe: recorded rows already on .mp4, both trashed and not
    // (trash still serves playback/downloads -- same inclusion rule backfillMp4
    // uses), regardless of cut_from_id.
    const candidateRows = db
      .prepare(
        `SELECT id, title, ts_path, trashed_at, cut_from_id FROM recordings
         WHERE status = 'recorded' AND ts_path LIKE '%.mp4'
         ORDER BY created_at ASC`,
      )
      .all();

    // Route each candidate by whether its original .ts still exists on disk.
    const partARows = [];
    const partBRows = [];
    const anomalies = [];
    for (const row of candidateRows) {
      const tsSibling = join(recordingsDir, `${row.id}.ts`);
      if (existsSync(tsSibling)) {
        partARows.push({ ...row, tsTarget: tsSibling, mp4Target: join(recordingsDir, `${row.id}.mp4`) });
      } else if (row.cut_from_id !== null) {
        partBRows.push({ ...row, mp4Target: join(recordingsDir, `${row.id}.mp4`) });
      } else {
        anomalies.push({ ...row, tsExpected: tsSibling });
      }
    }

    // Resolve each unique Part-B source once (dedupe restore-once logic).
    const sourceIds = [...new Set(partBRows.map((row) => row.cut_from_id))];
    const sources = new Map();
    for (const sourceId of sourceIds) {
      const source = db.prepare(`SELECT id, title, trashed_at FROM recordings WHERE id = ?`).get(sourceId);
      sources.set(sourceId, source ?? null);
    }
    const restoredSources = sourceIds.map((id) => sources.get(id)).filter((source) => source !== null);

    // ---- Report -------------------------------------------------------------
    console.log(sep);
    console.log(`PART A -- revert .ts + delete .mp4 + reprocess (${partARows.length} row(s))`);
    console.log(sep);
    if (partARows.length === 0) {
      console.log("  (none)\n");
    } else {
      for (const row of partARows) {
        console.log(`  ${row.id}  ${row.cut_from_id ? "[cut piece]" : ""}${row.trashed_at ? " [trashed]" : ""}`);
        console.log(`    title:   ${row.title}`);
        console.log(`    ts_path: ${row.ts_path}  ->  ${row.tsTarget}`);
        console.log(`    delete:  ${row.mp4Target}`);
        console.log("");
      }
    }

    console.log(sep);
    console.log(`PART B -- delete cut piece + restore source (${partBRows.length} piece(s), ${sourceIds.length} unique source(s))`);
    console.log(sep);
    if (partBRows.length === 0) {
      console.log("  (none)\n");
    } else {
      for (const row of partBRows) {
        console.log(`  ${row.id}`);
        console.log(`    title:  ${row.title}`);
        console.log(`    source: ${row.cut_from_id}`);
        console.log(`    delete row + file: ${row.mp4Target}`);
        console.log("");
      }
      console.log("  Sources to restore (once each):");
      for (const sourceId of sourceIds) {
        const source = sources.get(sourceId);
        if (source === null) {
          console.log(`    ${sourceId}  -- MISSING (cannot restore; its derived pieces are still deleted)`);
          continue;
        }
        const stripped = stripKeepSuffix(source.title);
        console.log(`    ${sourceId}  ${source.trashed_at ? "[trashed -> restore]" : "[not trashed]"}`);
        console.log(`      title: ${source.title}${source.title === stripped ? "" : `  ->  ${stripped}`}`);
      }
      console.log("");
    }

    if (anomalies.length > 0) {
      console.log(sep);
      console.log(`ANOMALIES -- .mp4 row with NO .ts and NO cut_from_id (unexpected; NOT touched) (${anomalies.length})`);
      console.log(sep);
      for (const row of anomalies) {
        console.log(`  ${row.id}`);
        console.log(`    title:       ${row.title}`);
        console.log(`    ts_path:     ${row.ts_path}`);
        console.log(`    expected .ts (missing): ${row.tsExpected}`);
        console.log("");
      }
    }

    // ---- Apply --------------------------------------------------------------
    if (!apply) {
      console.log(sep);
      console.log("DRY RUN -- no changes made. Re-run with --apply to execute.");
      console.log(sep);
      console.log("");
      console.log("Restored-source watch URLs that WOULD result (re-run Cut/Keep against these):");
      if (restoredSources.length === 0) {
        console.log("  (none)");
      } else {
        for (const source of restoredSources) {
          console.log(`  ${watchUrl(baseUrl, source.id)}  --  ${stripKeepSuffix(source.title)}`);
        }
      }
      console.log("");
      return;
    }

    // Part A DB writes: revert ts_path back to .ts. Plain UPDATE, bump
    // updated_at, do NOT bump version (mirrors updateTsPath's convention).
    const revertStmt = db.prepare(`UPDATE recordings SET ts_path = ?, updated_at = ? WHERE id = ?`);
    db.transaction(() => {
      const now = Date.now();
      for (const row of partARows) revertStmt.run(row.tsTarget, now, row.id);
    })();
    console.log(`Part A: reverted ts_path on ${partARows.length} row(s).`);

    // Part A file deletions (stale .mp4). Original .ts is never touched.
    for (const row of partARows) {
      const result = tryUnlink(row.mp4Target);
      if (result.error) console.error(`  Failed to delete ${row.mp4Target}:`, result.error.message ?? result.error);
    }
    console.log("Part A: deleted stale .mp4 files.");

    // Part B DB writes: delete each derived row, restore each unique source.
    const deleteRowStmt = db.prepare(`DELETE FROM recordings WHERE id = ?`);
    const restoreStmt = db.prepare(`UPDATE recordings SET trashed_at = NULL, title = ?, updated_at = ? WHERE id = ?`);
    db.transaction(() => {
      const now = Date.now();
      for (const row of partBRows) deleteRowStmt.run(row.id);
      for (const sourceId of sourceIds) {
        const source = sources.get(sourceId);
        if (source === null) continue;
        restoreStmt.run(stripKeepSuffix(source.title), now, sourceId);
      }
    })();
    console.log(`Part B: deleted ${partBRows.length} cut piece row(s), restored ${restoredSources.length} source(s).`);

    // Part B file deletions (each piece's own .mp4).
    for (const row of partBRows) {
      const result = tryUnlink(row.mp4Target);
      if (result.error) console.error(`  Failed to delete ${row.mp4Target}:`, result.error.message ?? result.error);
    }
    console.log("Part B: deleted cut piece .mp4 files.");

    // Trigger reprocessing via the app's existing, idempotent backfill route.
    console.log("");
    const backfillUrl = `${baseUrl.replace(/\/+$/, "")}/recordings/backfill-mp4`;
    console.log(`Triggering POST ${backfillUrl} ...`);
    try {
      const response = await fetch(backfillUrl, { method: "POST" });
      const bodyText = await response.text();
      if (response.ok) {
        console.log(`  ${response.status} OK: ${bodyText}`);
      } else {
        console.error(`  Non-200 (${response.status}): ${bodyText}`);
        console.error("  DB/file mutations already applied. backfill-mp4 is idempotent -- re-run it manually:");
        console.error(`    curl -X POST ${backfillUrl}`);
      }
    } catch (error) {
      console.error(`  HTTP call failed: ${error.message ?? error}`);
      console.error("  DB/file mutations already applied. backfill-mp4 is idempotent -- re-run it manually:");
      console.error(`    curl -X POST ${backfillUrl}`);
    }

    // Final restored-source URL list for the owner.
    console.log("");
    console.log(sep);
    console.log("RESTORED SOURCES -- re-run Cut/Keep against these:");
    console.log(sep);
    if (restoredSources.length === 0) {
      console.log("  (none)");
    } else {
      for (const source of restoredSources) {
        console.log(`  ${watchUrl(baseUrl, source.id)}  --  ${stripKeepSuffix(source.title)}`);
      }
    }
    console.log("");
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
