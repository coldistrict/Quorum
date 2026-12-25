/**
 * Returns a history folder to one of Quorum's backups. Quit Quorum and Duet first.
 *
 *   node --import tsx tools/restore-backup.ts <backup folder> [--accept-loss]
 *
 * The folder restored is the one the backup was taken from. Current data is set
 * aside under `preserved/` inside it.
 */
import { resolve } from "node:path";
import { readBackup, restoreBackup } from "../packages/service/src/restore.ts";
import { StateBlocked, supportDirectory } from "../packages/service/src/state.ts";

const [directory, ...flags] = process.argv.slice(2);
if (!directory) {
  console.error("Usage: node --import tsx tools/restore-backup.ts <backup folder> [--accept-loss]");
  process.exit(2);
}
try {
  const backup = resolve(directory);
  const manifest = readBackup(backup);
  console.log(`Backup of ${manifest.root}\nmade ${manifest.createdAt}: ${Object.keys(manifest.chains.runs).length} reviews.`);
  const report = await restoreBackup({
    root: manifest.root,
    backup,
    support: supportDirectory(),
    acceptLoss: flags.includes("--accept-loss")
  });
  if (report.restored) {
    console.log(`Restored. The previous data is in ${report.preserved}`);
  } else {
    console.log(
      report.unreadable
        ? "The current database cannot be read, so what would be lost is unknown."
        : `${report.newRuns.length} reviews are newer than this backup and ${report.changedRuns.length} have changed since.`
    );
    console.log("Nothing was changed. To set the current data aside and restore anyway, add --accept-loss.");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof StateBlocked ? error.message : error);
  process.exitCode = 1;
}
