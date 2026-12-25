/**
 * Returns a history folder to a backup. Current data is set aside inside the
 * folder, never merged or deleted, and anything newer than the backup is
 * reported before it may be replaced.
 */
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ChainSummary } from "@collab/kernel";
import {
  DATABASE, UNMANAGED, claimState, fileHash, openExclusive, recordFile, restoreMarker, verifyDatabase,
  type BackupManifest
} from "./state.ts";

export interface RestoreReport {
  restored: boolean;
  /** Runs saved after the backup was made. */
  newRuns: string[];
  /** Runs that have more events now than in the backup. */
  changedRuns: string[];
  /** True when the current database could not be read, so losses are unknown. */
  unreadable: boolean;
  preserved?: string;
}

export function readBackup(directory: string): BackupManifest {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as BackupManifest;
  if (!manifest.files.some((file) => file.path === DATABASE)) throw new Error("BACKUP_HAS_NO_DATABASE");
  for (const file of manifest.files) {
    const path = resolve(directory, file.path);
    if (!path.startsWith(resolve(directory) + "/")) throw new Error("BACKUP_PATH_ESCAPES:" + file.path);
    if (fileHash(path) !== file.sha256) throw new Error("BACKUP_FILE_CHANGED:" + file.path);
  }
  return manifest;
}

export async function restoreBackup(options: {
  root: string;
  backup: string;
  support: string;
  /** Required when anything newer would be set aside. */
  acceptLoss?: boolean;
  /** Verification only: stops after the current data has been set aside. */
  interrupt?: () => void;
}): Promise<RestoreReport> {
  const manifest = readBackup(options.backup);
  const claim = (await claimState({ root: options.root, support: options.support, kind: "restore" }))!;
  try {
    const file = join(claim.root, DATABASE);
    const interrupted = existsSync(restoreMarker(claim));
    let current: ChainSummary | null = null;
    let unreadable = false;
    if (existsSync(file) && !interrupted) {
      try {
        const db = openExclusive(file);
        db.close();
        current = verifyDatabase(file).chains;
      } catch (error) {
        // In use is a reason to stop. Damage is a reason to restore.
        if ((error as { code?: string }).code === "duet_running") throw error;
        unreadable = true;
      }
    }
    const newRuns = Object.keys(current?.runs ?? {}).filter((run) => !manifest.chains.runs[run]);
    const changedRuns = Object.entries(current?.runs ?? {})
      .filter(([run, now]) => manifest.chains.runs[run] && manifest.chains.runs[run]!.head !== now.head)
      .map(([run]) => run);
    const report: RestoreReport = { restored: false, newRuns, changedRuns, unreadable };
    if ((newRuns.length || changedRuns.length || unreadable) && !options.acceptLoss) return report;

    mkdirSync(dirname(restoreMarker(claim)), { recursive: true, mode: 0o700 });
    writeFileSync(restoreMarker(claim), JSON.stringify({ backup: resolve(options.backup) }), { mode: 0o600 });
    const preserved = join(claim.root, "preserved", new Date().toISOString().replaceAll(":", "-"));
    mkdirSync(preserved, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(claim.root)) {
      // The launcher socket belongs to this process's claim.
      if (UNMANAGED.has(name) || name === ".duet.sock") continue;
      renameSync(join(claim.root, name), join(preserved, name));
    }
    options.interrupt?.();
    for (const entry of manifest.files) {
      const destination = join(claim.root, entry.path.replace(/^files\//, ""));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      copyFileSync(join(options.backup, entry.path), destination, constants.COPYFILE_EXCL);
      if (fileHash(destination) !== entry.sha256) throw new Error("RESTORED_FILE_DIFFERS:" + entry.path);
    }
    const restored = verifyDatabase(file);
    for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
    if (JSON.stringify(restored.chains) !== JSON.stringify(manifest.chains)) throw new Error("RESTORED_HISTORY_DIFFERS");
    // The next opening takes a fresh backup of what was restored.
    rmSync(recordFile(claim), { force: true });
    rmSync(restoreMarker(claim), { force: true });
    return { ...report, restored: true, preserved };
  } finally {
    await claim.release();
  }
}
