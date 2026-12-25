#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCollabServer } from "./server.ts";
import {
  DATABASE, StateBlocked, claimState, fileHash, isAdopted, openDatabase, openExclusive, requireKnown, snapshotVersion, supportDirectory
} from "./state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const productRoot = resolve(here, "../../..");
const stateRoot =
  process.env.COLLAB_STATE_DIR ?? join(homedir(), "Library", "Application Support", "Collaboration");

const support = supportDirectory();

// Operator schema migration: `collab migrate-db` upgrades the state database
// from schema v1 to v2 behind the same guard as every other writer, with a
// verified backup first, and exits without starting the service.
if (process.argv[2] === "migrate-db") {
  const database = join(stateRoot, DATABASE);
  if (!existsSync(database)) throw new Error("DATABASE_NOT_FOUND");
  const version = snapshotVersion(database);
  if (version !== 1) throw new Error(`DATABASE_SCHEMA_VERSION_MISMATCH:${version}!=1`);
  const claim = (await claimState({ root: stateRoot, support, kind: "duet" }))!;
  try {
    const opened = await openDatabase(claim);
    opened.database.close();
    const backup = join(opened.backup!, DATABASE);
    process.stdout.write(
      `RESULT ${JSON.stringify({
        command: "migrate-db",
        database,
        backup,
        backupSha256: fileHash(backup),
        migratedSha256: fileHash(database),
        fromVersion: 1,
        toVersion: 2,
      })}\n`,
    );
  } finally {
    await claim.release();
  }
  process.exit(0);
}

const legacyRootIndex = process.argv.indexOf("--legacy-tasks-root");
if (legacyRootIndex >= 0 && !process.argv[legacyRootIndex + 1]) {
  throw new Error("LEGACY_TASKS_ROOT_VALUE_REQUIRED");
}
const legacyTasksRoot =
  legacyRootIndex >= 0 ? resolve(process.argv[legacyRootIndex + 1]!) : null;
const autoOpen = process.argv.includes("--open");
let openTab: (() => void) | undefined;
let claim;
try {
  claim = await claimState({ root: resolve(stateRoot), support, kind: "duet", reopen: () => openTab?.(), reuseExisting: autoOpen });
  if (!claim) {
    process.stdout.write("Reopening Duet in your browser.\n");
    process.exit(0);
  }
} catch (error) {
  if (!(error instanceof StateBlocked)) throw error;
  process.stderr.write(error.message + "\n");
  process.exit(1);
}
// Once Quorum has used this history, Duet is its rollback: the same
// subscription-only rules apply.
const rollback = isAdopted(support, claim.root) || process.argv.includes("--subscription-only");
// Checked on a copy first, so an unsupported database is left as it was found.
// Duet upgrades an old one only through `migrate-db`.
const version = snapshotVersion(join(claim.root, DATABASE));
requireKnown(version);
if (version === 1) throw new Error("SCHEMA_MIGRATION_REQUIRED:1<2");
const exclusive = openExclusive(join(claim.root, DATABASE));
const app = createCollabServer({
  stateFile: join(claim.root, DATABASE),
  database: exclusive,
  ...(rollback ? { planningOnly: true } : {}),
  uiDirectory: join(productRoot, "packages", "ui", "dist"),
  ...(legacyTasksRoot ? { legacyTasksRoot } : {}),
});
const address = await app.listen(Number(process.env.COLLAB_PORT ?? 0));
if (autoOpen) {
  openTab = () => {
    const url = address.url + "/#" + app.sessions.launchCapability();
    execFile("/usr/bin/open", [url], error => {
      if (error) process.stderr.write(`Open this one-time link in your browser: ${url}\n`);
    });
  };
  openTab();
  process.stdout.write(`Duet is running at ${address.url}. Keep this window open. Press Control-C to stop.\n`);
} else {
  process.stdout.write(`Duet: ${address.launchUrl}\n`);
  process.stdout.write("The URL fragment is a single-use local capability. It is removed after bootstrap.\n");
}
if (legacyTasksRoot) {
  process.stdout.write(
    `Legacy browser: read-only immediate task folders under ${legacyTasksRoot}\n`,
  );
}

const shutdown = async () => {
  await app.close();
  await claim.release();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
