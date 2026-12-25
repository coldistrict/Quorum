/**
 * Ownership of a history folder, and everything that may change it.
 *
 * One writer at a time, proved three ways: a guard database kept outside the
 * folder (so replacing the folder cannot replace the lock), Duet's launcher
 * socket, and an exclusive lock on the history database itself. Older copies of
 * Duet know only the last two. No other process is ever stopped here.
 */
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs";
import type { Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { CURRENT_SCHEMA_VERSION, inspectChains, type ChainSummary } from "@collab/kernel";
import { applySchemaV1ToV2 } from "@collab/migration";
import { claimLauncher } from "./launcher.ts";

export const DATABASE = "collab.sqlite";
export type OwnerKind = "desktop" | "duet" | "restore";

export type BlockCode =
  | "in_use"          // another Quorum, Duet or tool holds the folder
  | "duet_running"    // a copy of Duet without the guard is running
  | "unsupported"     // a schema this app does not know
  | "damaged"         // verification failed
  | "backup_failed"
  | "restore_incomplete";

export class StateBlocked extends Error {
  constructor(readonly code: BlockCode, message: string, readonly ownerPid?: number) {
    super(message);
  }
}

export function supportDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.QUORUM_SUPPORT_DIR ?? join(homedir(), "Library", "Application Support", "Quorum");
}

const hex = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

/** The same folder reached by another spelling or link has the same keys. */
export function folderKeys(canonical: string) {
  const info = statSync(canonical);
  return {
    path: "path-" + hex(canonical.normalize("NFC").toLowerCase()),
    inode: "inode-" + hex(`${info.dev}:${info.ino}`)
  };
}

export interface Claim {
  /** The canonical folder. */
  root: string;
  support: string;
  key: string;
  kind: OwnerKind;
  release(): Promise<void>;
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const busy = (error: unknown) => /database is locked|database table is locked|SQLITE_BUSY/i.test(String((error as Error)?.message ?? error));

function ownerFile(support: string, key: string) {
  return join(support, "guards", key + ".owner.json");
}

function readOwner(support: string, key: string): { pid?: number; kind?: OwnerKind } {
  try {
    return JSON.parse(readFileSync(ownerFile(support, key), "utf8"));
  } catch {
    return {};
  }
}

function holdGuard(file: string): DatabaseSync | null {
  const guard = new DatabaseSync(file);
  try {
    guard.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    chmodSync(file, 0o600);
    return guard;
  } catch (error) {
    guard.close();
    if (busy(error)) return null;
    throw error;
  }
}

/**
 * Takes the guards and the launcher socket. `reopen` runs when a second launch
 * asks the owner to show itself. Returns null if an existing Duet accepted that
 * request and `reuseExisting` is set.
 */
export async function claimState(options: {
  root: string;
  support: string;
  kind: OwnerKind;
  reopen?: () => void;
  reuseExisting?: boolean;
}): Promise<Claim | null> {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const root = realpathSync.native(options.root);
  mkdirSync(join(options.support, "guards"), { recursive: true, mode: 0o700 });
  const keys = folderKeys(root);
  const guards: DatabaseSync[] = [];
  const drop = () => {
    for (const guard of guards.splice(0)) guard.close();
  };
  // A launch that is still starting may hold the guard before its socket exists.
  for (let attempt = 0; ; attempt++) {
    for (const key of [keys.path, keys.inode]) {
      const guard = holdGuard(join(options.support, "guards", key + ".sqlite"));
      if (!guard) break;
      guards.push(guard);
    }
    if (guards.length === 2) break;
    drop();
    if (attempt === 5) {
      const reached = await reachOwner(root);
      if (reached && options.reuseExisting) return null;
      const owner = readOwner(options.support, keys.path);
      throw new StateBlocked(
        "in_use",
        owner.kind === "duet"
          ? "Duet is using this history. Finish there, quit Duet, then Retry."
          : owner.kind === "restore"
            ? "A restore is running on this history. Retry when it has finished."
            : "Quorum is already using this history.",
        owner.pid
      );
    }
    await pause(100 + attempt * 100);
  }

  let socket: Server | null = null;
  try {
    try {
      socket = await claimLauncher(root, options.reopen ?? (() => {}));
      if (!socket) {
        // A Duet from before the guard existed.
        if (options.reuseExisting) {
          drop();
          return null;
        }
        throw new StateBlocked("duet_running", "Duet is open with this history. Finish there, quit Duet, then Retry.");
      }
    } catch (error) {
      // A very long folder path cannot hold a socket. The locks still apply.
      if ((error as Error).message !== "DUET_LAUNCHER_PATH_TOO_LONG") throw error;
    }
    writeFileSync(ownerFile(options.support, keys.path), JSON.stringify({ pid: process.pid, kind: options.kind, root }), { mode: 0o600 });
  } catch (error) {
    drop();
    throw error;
  }

  let released = false;
  return {
    root,
    support: options.support,
    key: keys.path,
    kind: options.kind,
    async release() {
      if (released) return;
      released = true;
      rmSync(ownerFile(options.support, keys.path), { force: true });
      if (socket) await new Promise<void>((done) => socket!.close(() => done()));
      drop();
    }
  };
}

/** Asks whoever listens on the folder's socket to show itself. */
async function reachOwner(root: string): Promise<boolean> {
  try {
    const owner = await claimLauncher(root, () => {});
    if (!owner) return true;
    owner.close();
  } catch {
    // Unreachable or too long a path: nothing to bring forward.
  }
  return false;
}

export const recordFile = (claim: Claim) => join(claim.support, "adopted", claim.key + ".json");
export const restoreMarker = (claim: Claim) => join(claim.support, "adopted", claim.key + ".restoring");

/** Whether Quorum has ever opened this folder. */
export function isAdopted(support: string, root: string): boolean {
  if (!existsSync(root)) return false;
  return existsSync(join(support, "adopted", folderKeys(realpathSync.native(root)).path + ".json"));
}

function versionOf(db: DatabaseSync): number | null {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  if (!tables.length) return null;
  if (!tables.some((table) => table.name === "schema_meta")) return -1;
  const row = db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value: string } | undefined;
  return row ? Number(row.value) : -1;
}

export function requireKnown(version: number | null) {
  if (version === null || version === 1 || version === CURRENT_SCHEMA_VERSION) return;
  throw new StateBlocked(
    "unsupported",
    version > CURRENT_SCHEMA_VERSION
      ? "This history was saved by a newer version. Update Quorum to open it. Nothing was changed."
      : "This folder holds a database Quorum does not recognise. Nothing was changed."
  );
}

/**
 * The schema version read from a throwaway copy, so that a database this app
 * cannot use is rejected without a byte of it being rewritten.
 */
export function snapshotVersion(file: string): number | null {
  if (!existsSync(file)) return null;
  const scratch = mkdtempSync(join(tmpdir(), "quorum-inspect-"));
  try {
    const copy = join(scratch, DATABASE);
    // A clone where the disk allows one, so a long history is not rewritten.
    copyFileSync(file, copy, constants.COPYFILE_FICLONE);
    if (existsSync(file + "-wal")) copyFileSync(file + "-wal", copy + "-wal", constants.COPYFILE_FICLONE);
    const db = new DatabaseSync(copy);
    try {
      return versionOf(db);
    } finally {
      db.close();
    }
  } catch (error) {
    throw new StateBlocked("damaged", `The history database could not be read. Nothing was changed. (${(error as Error).message})`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A connection that keeps every other process out until it closes. */
export function openExclusive(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE; COMMIT");
    return db;
  } catch (error) {
    db.close();
    if (busy(error)) {
      throw new StateBlocked(
        "duet_running",
        "Another program is using this history, probably Duet. Finish there, quit it, then Retry."
      );
    }
    throw new StateBlocked("damaged", `The history database could not be opened. (${(error as Error).message})`);
  }
}

export interface ManifestFile {
  path: string;
  sha256: string;
  size: number;
}

export interface BackupManifest {
  createdAt: string;
  root: string;
  schemaVersion: number;
  chains: ChainSummary;
  files: ManifestFile[];
}

/** Read in pieces: a long history's database is too large to hold whole. */
export function fileHash(path: string): string {
  const digest = createHash("sha256");
  const piece = Buffer.allocUnsafe(1024 * 1024);
  const file = openSync(path, "r");
  try {
    for (let read; (read = readSync(file, piece)) > 0;) digest.update(piece.subarray(0, read));
  } finally {
    closeSync(file);
  }
  return digest.digest("hex");
}

/** Folders inside the history folder that are not part of the history. */
export const UNMANAGED = new Set(["preserved"]);

/**
 * The files of a history folder other than the live database. It is never opened
 * here: closing any descriptor to it would drop this process's lock on it.
 */
export function managedFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(root, path);
      if (dir === root && (UNMANAGED.has(entry.name) || new RegExp(`^${DATABASE}(-wal|-shm|-journal)?$`).test(entry.name))) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(name);
      // Sockets hold no history, and links are not followed out of the folder.
    }
  };
  walk(root);
  return found.sort();
}

export function verifyDatabase(file: string): { version: number; chains: ChainSummary } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const result = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (result.length !== 1 || result[0]!.integrity_check !== "ok") throw new Error("integrity check failed");
    return { version: versionOf(db) ?? 0, chains: inspectChains(db) };
  } finally {
    db.close();
  }
}

/**
 * Copies the database through the connection that owns it, so committed journal
 * data is included, then every other file, and verifies the result before it is
 * given its final name.
 */
export async function createBackup(claim: Claim, db: DatabaseSync, directory = join(claim.support, "backups", claim.key)): Promise<string> {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const target = join(directory, stamp);
  const partial = target + ".partial";
  try {
    // One that was interrupted is worth nothing, and can be as large as the history.
    for (const name of existsSync(directory) ? readdirSync(directory) : []) {
      if (name.endsWith(".partial")) rmSync(join(directory, name), { recursive: true, force: true });
    }
    mkdirSync(join(partial, "files"), { recursive: true, mode: 0o700 });
    const version = versionOf(db)!;
    const before = inspectChains(db);
    const copy = join(partial, DATABASE);
    await backup(db, copy);
    chmodSync(copy, 0o600);
    const saved = verifyDatabase(copy);
    if (saved.version !== version || JSON.stringify(saved.chains) !== JSON.stringify(before)) {
      throw new Error("the copy does not match the original");
    }
    // Opening the copy to verify it may have left journal files beside it.
    for (const suffix of ["-wal", "-shm"]) rmSync(copy + suffix, { force: true });
    const files: ManifestFile[] = [{ path: DATABASE, sha256: fileHash(copy), size: statSync(copy).size }];
    for (const name of managedFiles(claim.root)) {
      const source = join(claim.root, name);
      const destination = join(partial, "files", name);
      mkdirSync(join(destination, ".."), { recursive: true, mode: 0o700 });
      copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const sha256 = fileHash(source);
      if (fileHash(destination) !== sha256) throw new Error("a file changed while it was copied: " + name);
      files.push({ path: "files/" + name, sha256, size: statSync(destination).size });
    }
    const manifest: BackupManifest = { createdAt: new Date().toISOString(), root: claim.root, schemaVersion: version, chains: before, files };
    writeFileSync(join(partial, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    renameSync(partial, target);
    return target;
  } catch (error) {
    try {
      rmSync(partial, { recursive: true, force: true });
    } catch {
      // Report why the backup failed, not why tidying it did.
    }
    throw new StateBlocked("backup_failed", `The history could not be backed up, so it was not changed. (${(error as Error).message})`);
  }
}

export interface OpenedState {
  root: string;
  /** Pass to the event store, which closes it. */
  database: DatabaseSync;
  /** Set when this opening made a backup. */
  backup?: string;
  release(): Promise<void>;
}

/** Brings a claimed folder's database to the current schema, backed up first. */
export async function openDatabase(
  claim: Claim,
  hooks: { beforeCommit?: () => void } = {}
): Promise<{ database: DatabaseSync; backup?: string; fromVersion: number | null }> {
  if (existsSync(restoreMarker(claim))) {
    throw new StateBlocked("restore_incomplete", "A restore of this history was interrupted. Run the restore again before opening it.");
  }
  const file = join(claim.root, DATABASE);
  const seen = snapshotVersion(file);
  requireKnown(seen);
  const db = openExclusive(file);
  try {
    const version = versionOf(db);
    requireKnown(version);
    let saved: string | undefined;
    if (version !== null) {
      try {
        inspectChains(db);
      } catch (error) {
        throw new StateBlocked("damaged", `The saved history failed verification. Nothing was changed. (${(error as Error).message})`);
      }
      if (version < CURRENT_SCHEMA_VERSION || !existsSync(recordFile(claim))) saved = await createBackup(claim, db);
    }
    if (version === 1) {
      const before = JSON.stringify(inspectChains(db));
      db.exec("BEGIN IMMEDIATE");
      try {
        applySchemaV1ToV2(db);
        db.prepare("UPDATE schema_meta SET value=? WHERE key='version'").run(String(CURRENT_SCHEMA_VERSION));
        if (JSON.stringify(inspectChains(db)) !== before) throw new Error("history changed during migration");
        hooks.beforeCommit?.();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw new StateBlocked("backup_failed", `The history upgrade failed and was undone. A backup is at ${saved}. (${(error as Error).message})`);
      }
    }
    // Only the app adopts a folder. Duet's own upgrade command does not.
    mkdirSync(join(claim.support, "adopted"), { recursive: true, mode: 0o700 });
    if (claim.kind === "desktop" && !existsSync(recordFile(claim))) {
      writeFileSync(
        recordFile(claim),
        JSON.stringify({ root: claim.root, adoptedAt: new Date().toISOString(), ...(saved ? { backup: saved } : {}) }),
        { mode: 0o600 }
      );
    }
    return { database: db, fromVersion: version, ...(saved ? { backup: saved } : {}) };
  } catch (error) {
    db.close();
    throw error;
  }
}
