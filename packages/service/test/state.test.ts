import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "@collab/kernel";
import { claimLauncher } from "../src/launcher.ts";
import { readBackup, restoreBackup } from "../src/restore.ts";
import { DATABASE, claimState, folderKeys, isAdopted, openDatabase, verifyDatabase } from "../src/state.ts";
import { addRun } from "./state-fixture.ts";

const holderScript = fileURLToPath(new URL("./state-holder.ts", import.meta.url));
let base: string, root: string, support: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "quorum-state-test-")));
  root = join(base, "History");
  support = join(base, "support");
  mkdirSync(root, { mode: 0o700 });
});
afterEach(async () => {
  await Promise.all(
    children.splice(0).map(
      (child) =>
        new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGKILL");
        })
    )
  );
  rmSync(base, { recursive: true, force: true });
});

/** Starts a holder and resolves with its first line. */
function holder(mode: string, at = root) {
  const child = spawn(process.execPath, ["--import", "tsx", holderScript, mode, at, support], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  const lines: string[] = [];
  const first = new Promise<string>((done, fail) => {
    child.stderr!.on("data", (data) => (output += data));
    child.stdout!.on("data", (data) => {
      lines.push(...String(data).trim().split("\n"));
      done(lines[0]!);
    });
    child.once("exit", (code, signal) => done(lines[0] ?? signal ?? `exit ${code} ${output}`));
    child.once("error", fail);
  });
  return { child, first, lines, gone: new Promise<void>((done) => child.once("exit", () => done())) };
}

function seed(...runs: string[]) {
  const store = new EventStore(join(root, DATABASE));
  for (const run of runs) addRun(store, run);
  store.close();
  mkdirSync(join(root, "documents", "run_a"), { recursive: true });
  writeFileSync(join(root, "documents", "run_a", "answer.md"), "# Saved answer\n");
}

function setVersion(version: number) {
  const db = new DatabaseSync(join(root, DATABASE));
  db.prepare("UPDATE schema_meta SET value=? WHERE key='version'").run(String(version));
  db.close();
}

const bytes = () => readFileSync(join(root, DATABASE));
const runs = (file = join(root, DATABASE)) => Object.keys(verifyDatabase(file).chains.runs).sort();

async function open() {
  const claim = (await claimState({ root, support, kind: "desktop" }))!;
  const opened = await openDatabase(claim).catch(async (error) => {
    await claim.release();
    throw error;
  });
  return {
    ...opened,
    claim,
    async close() {
      opened.database.close();
      await claim.release();
    }
  };
}

describe("one writer", () => {
  it("lets exactly one of ten simultaneous launches open the history", async () => {
    seed("run_a");
    const results = await Promise.all(Array.from({ length: 10 }, () => holder("quorum").first));
    expect(results.filter((line) => line === "held")).toHaveLength(1);
    expect(results.filter((line) => line.startsWith("blocked in_use"))).toHaveLength(9);
  }, 30_000);

  it("recognises the same folder through a link or another spelling", async () => {
    seed("run_a");
    expect(await holder("quorum").first).toBe("held");
    const link = join(base, "alias");
    symlinkSync(root, link);
    expect(await holder("quorum", link).first).toMatch(/^blocked in_use/);
    // The default macOS volume ignores case; elsewhere this is another folder.
    const spelled = join(base, "history");
    if (existsSync(spelled)) expect(await holder("quorum", spelled).first).toMatch(/^blocked in_use/);
  }, 30_000);

  it("releases ownership when its process is killed", async () => {
    seed("run_a");
    const first = holder("quorum");
    expect(await first.first).toBe("held");
    first.child.kill("SIGKILL");
    await first.gone;
    await (await open()).close();
  }, 30_000);

  it("waits out an older Duet with no launcher socket, touching nothing", async () => {
    seed("run_a");
    const duet = holder("legacy");
    expect(await duet.first).toBe("held");
    const before = bytes();
    await expect(open()).rejects.toMatchObject({ code: "duet_running" });
    expect(bytes()).toEqual(before);
    expect(duet.child.exitCode).toBeNull();
    duet.child.kill("SIGKILL");
    await duet.gone;
    await (await open()).close();
  }, 30_000);

  it("asks an older Duet started from Finder to show itself, and leaves it running", async () => {
    seed("run_a");
    const duet = holder("legacy-open");
    expect(await duet.first).toBe("held");
    await expect(open()).rejects.toMatchObject({ code: "duet_running" });
    await vi.waitFor(() => expect(duet.lines).toContain("reopen"));
    expect(duet.child.exitCode).toBeNull();
  }, 30_000);

  it("keeps an older Duet out while Quorum owns the history", async () => {
    seed("run_a");
    const app = holder("quorum");
    expect(await app.first).toBe("held");
    expect(await holder("legacy-open").first).toBe("reused");
    await vi.waitFor(() => expect(app.lines).toContain("reopen"));
    expect(await holder("legacy").first).toMatch(/blocked .*locked/);
  }, 30_000);
});

describe("adoption", () => {
  it("leaves a newer or unknown database byte for byte as it was", async () => {
    seed("run_a");
    setVersion(3);
    let before = bytes();
    await expect(open()).rejects.toMatchObject({ code: "unsupported" });
    expect(bytes()).toEqual(before);
    rmSync(join(root, DATABASE));
    const foreign = new DatabaseSync(join(root, DATABASE));
    foreign.exec("CREATE TABLE notes (text TEXT)");
    foreign.close();
    before = bytes();
    await expect(open()).rejects.toMatchObject({ code: "unsupported" });
    expect(bytes()).toEqual(before);
    expect(isAdopted(support, root)).toBe(false);
  });

  it("starts an empty folder without a backup", async () => {
    const opened = await open();
    expect(opened.backup).toBeUndefined();
    const store = new EventStore(join(root, DATABASE), { database: opened.database });
    addRun(store, "run_new");
    store.close();
    await opened.claim.release();
    expect(runs()).toEqual(["run_new"]);
  });

  it("backs up committed journal data and managed files once, verified", async () => {
    seed("run_a");
    await holder("legacy-die").gone;
    expect(readFileSync(join(root, DATABASE + "-wal")).length).toBeGreaterThan(0);
    const first = await open();
    await first.close();
    const manifest = readBackup(first.backup!);
    expect(Object.keys(manifest.chains.runs).sort()).toEqual(["run_a", "run_journal"]);
    expect(runs(join(first.backup!, DATABASE))).toEqual(["run_a", "run_journal"]);
    expect(manifest.files.map((file) => file.path)).toContain("files/documents/run_a/answer.md");
    const second = await open();
    expect(second.backup).toBeUndefined();
    await second.close();
  }, 30_000);

  it("clears a backup that was interrupted, and keeps the finished ones", async () => {
    seed("run_a");
    const { path } = folderKeys(root);
    const folder = join(support, "backups", path);
    mkdirSync(join(folder, "2026-01-01T00-00-00.000Z.partial", "files"), { recursive: true });
    mkdirSync(join(folder, "2026-01-02T00-00-00.000Z"));
    const opened = await open();
    await opened.close();
    expect(readdirSync(folder)).toEqual(["2026-01-02T00-00-00.000Z", basename(opened.backup!)]);
  });

  it("changes nothing when the backup cannot be written", async () => {
    seed("run_a");
    setVersion(1);
    mkdirSync(support, { recursive: true });
    writeFileSync(join(support, "backups"), "not a folder");
    const before = bytes();
    await expect(open()).rejects.toMatchObject({ code: "backup_failed" });
    expect(verifyDatabase(join(root, DATABASE)).version).toBe(1);
    expect(bytes()).toEqual(before);
  });

  it("refuses a history whose event chain has been altered", async () => {
    seed("run_a");
    const db = new DatabaseSync(join(root, DATABASE));
    db.exec("UPDATE events SET payload_json = replace(payload_json, 'Saved', 'Edited')");
    db.close();
    await expect(open()).rejects.toMatchObject({ code: "damaged" });
    expect(isAdopted(support, root)).toBe(false);
  });

  it("upgrades a version 1 history under the guard and keeps a version 1 backup", async () => {
    seed("run_a");
    setVersion(1);
    const opened = await open();
    await opened.close();
    expect(verifyDatabase(join(root, DATABASE)).version).toBe(2);
    expect(verifyDatabase(join(opened.backup!, DATABASE)).version).toBe(1);
    expect(runs()).toEqual(["run_a"]);
  });

  it("leaves version 1 intact when killed during the upgrade, then finishes it", async () => {
    seed("run_a", "run_b");
    setVersion(1);
    await holder("migrate-die").gone;
    expect(verifyDatabase(join(root, DATABASE)).version).toBe(1);
    expect(isAdopted(support, root)).toBe(false);
    await (await open()).close();
    expect(verifyDatabase(join(root, DATABASE)).version).toBe(2);
    expect(runs()).toEqual(["run_a", "run_b"]);
  }, 30_000);
});

describe("restore", () => {
  async function adoptedThenUsed() {
    seed("run_a");
    const first = await open();
    const store = new EventStore(join(root, DATABASE), { database: first.database });
    addRun(store, "run_newer");
    writeFileSync(join(root, "documents", "run_a", "answer.md"), "# Changed since\n");
    store.close();
    await first.claim.release();
    return first.backup!;
  }

  it("will not drop newer reviews without approval, and never deletes them", async () => {
    const backup = await adoptedThenUsed();
    const before = bytes();
    const refused = await restoreBackup({ root, backup, support });
    expect(refused).toMatchObject({ restored: false, newRuns: ["run_newer"] });
    expect(bytes()).toEqual(before);

    const done = await restoreBackup({ root, backup, support, acceptLoss: true });
    expect(done.restored).toBe(true);
    expect(runs()).toEqual(["run_a"]);
    expect(readFileSync(join(root, "documents", "run_a", "answer.md"), "utf8")).toBe("# Saved answer\n");
    expect(runs(join(done.preserved!, DATABASE))).toEqual(["run_a", "run_newer"]);
    await (await open()).close();
  });

  it("keeps an interrupted restore closed until it is run again", async () => {
    const backup = await adoptedThenUsed();
    await expect(
      restoreBackup({ root, backup, support, acceptLoss: true, interrupt: () => { throw new Error("power lost"); } })
    ).rejects.toThrow("power lost");
    await expect(open()).rejects.toMatchObject({ code: "restore_incomplete" });
    expect((await restoreBackup({ root, backup, support, acceptLoss: true })).restored).toBe(true);
    expect(runs()).toEqual(["run_a"]);
    const kept = readdirSync(join(root, "preserved")).map((name) => join(root, "preserved", name, DATABASE));
    expect(kept.filter((file) => existsSync(file)).map((file) => runs(file))).toContainEqual(["run_a", "run_newer"]);
  });

  it("refuses a backup whose files have changed", async () => {
    const backup = await adoptedThenUsed();
    writeFileSync(join(backup, "files", "documents", "run_a", "answer.md"), "tampered");
    await expect(restoreBackup({ root, backup, support, acceptLoss: true })).rejects.toThrow("BACKUP_FILE_CHANGED");
    expect(runs()).toEqual(["run_a", "run_newer"]);
  });

  it("does not run while another owner holds the history", async () => {
    const backup = await adoptedThenUsed();
    expect(await holder("quorum").first).toBe("held");
    await expect(restoreBackup({ root, backup, support, acceptLoss: true })).rejects.toMatchObject({ code: "in_use" });
  }, 30_000);
});

describe("Duet as the rollback", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  function duet(...args: string[]) {
    const child = spawn(process.execPath, ["--import", "tsx", cli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: join(base, "home"), COLLAB_STATE_DIR: root, QUORUM_SUPPORT_DIR: support }
    });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (data) => (output += data));
    child.stderr!.on("data", (data) => (output += data));
    return { child, output: () => output, exit: new Promise<number | null>((done) => child.once("exit", done)) };
  }

  it("is kept out while Quorum has the history", async () => {
    seed("run_a");
    expect(await holder("quorum").first).toBe("held");
    const started = duet();
    expect(await started.exit).toBe(1);
    expect(started.output()).toContain("Quorum is already using this history");
  }, 30_000);

  it("runs migrate-db behind the guard with a verified backup, without adopting", async () => {
    seed("run_a");
    setVersion(1);
    const migration = duet("migrate-db");
    expect(await migration.exit, migration.output()).toBe(0);
    const result = JSON.parse(migration.output().split("RESULT ")[1]!.split("\n")[0]!);
    expect(result).toMatchObject({ command: "migrate-db", fromVersion: 1, toVersion: 2 });
    expect(verifyDatabase(result.backup).version).toBe(1);
    expect(verifyDatabase(join(root, DATABASE)).version).toBe(2);
    expect(isAdopted(support, root)).toBe(false);
  }, 30_000);

  it("releases everything when stopped", async () => {
    seed("run_a");
    const started = duet();
    await vi.waitFor(() => expect(started.output()).toContain("Duet: http://127.0.0.1"), { timeout: 15_000 });
    await expect(open()).rejects.toMatchObject({ code: "in_use" });
    started.child.kill("SIGINT");
    await started.exit;
    const socket = await claimLauncher(root, () => {});
    expect(socket).not.toBeNull();
    socket!.close();
    await (await open()).close();
  }, 30_000);
});
