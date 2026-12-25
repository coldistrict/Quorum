/**
 * Remembers every provider process the service starts, and what they start in
 * turn, so that nothing outlives a crash unnoticed. A process is only ever
 * stopped when its start time and program still match what was recorded: a
 * reused process id is someone else's and is left alone.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import dc from "node:diagnostics_channel";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface TrackedProcess {
  pid: number;
  /** Start time as the system prints it; with `program`, proof of identity. */
  started: string;
  program: string;
}
interface Running extends TrackedProcess {
  parent: number;
  group: number;
}

/** System tools this service runs itself to read pressure or open a window. */
const SYSTEM_TOOLS = /^\/(usr|bin|sbin)\//;

export function runningProcesses(): Map<number, Running> {
  const table = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart=,comm="], {
    encoding: "utf8",
    env: { LC_ALL: "C", TZ: "UTC" },
    maxBuffer: 16 * 1024 * 1024
  });
  const found = new Map<number, Running>();
  for (const line of table.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/);
    if (!match) continue;
    const [, pid, parent, group, started, program] = match;
    found.set(Number(pid), { pid: Number(pid), parent: Number(parent), group: Number(group), started: started!, program: program! });
  }
  return found;
}

/** Process ids start over after a restart of the Mac, so records do not carry across one. */
export function bootId(): string {
  const value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8" });
  return value.match(/sec = (\d+)/)?.[1] ?? value.trim();
}

const same = (recorded: TrackedProcess, running: Running | undefined) =>
  Boolean(running && running.started === recorded.started && running.program === recorded.program);

export interface ReconcileReport {
  /** Survivors that were verified and stopped. */
  stopped: TrackedProcess[];
  /** Verified survivors that would not stop. New work must wait. */
  remaining: TrackedProcess[];
}

export class ProcessLedger {
  private readonly tracked = new Map<number, TrackedProcess>();
  private timer: NodeJS.Timeout | null = null;
  private listener: ((message: unknown) => void) | null = null;
  private readonly boot = bootId();

  constructor(private readonly file: string, private readonly list = runningProcesses) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { boot: string; processes: TrackedProcess[] };
      if (saved.boot !== this.boot) return;
      for (const entry of saved.processes) {
        if (Number.isSafeInteger(entry.pid) && entry.pid > 1) this.tracked.set(entry.pid, entry);
      }
    } catch {
      // No record yet.
    }
  }

  get entries(): TrackedProcess[] {
    return [...this.tracked.values()];
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file + ".new", JSON.stringify({ boot: this.boot, processes: this.entries }), { mode: 0o600 });
    renameSync(this.file + ".new", this.file);
  }

  /** Starts recording children of this process. */
  watch(): void {
    this.listener = (message) => {
      const child = (message as { process: ChildProcess }).process;
      // Announced just before the system starts it; the id exists a moment later.
      queueMicrotask(() => {
        if (!child.pid || SYSTEM_TOOLS.test(child.spawnfile)) return;
        const running = this.read()?.get(child.pid);
        if (!running) return;
        this.tracked.set(child.pid, { pid: child.pid, started: running.started, program: running.program });
        this.save();
        child.once("exit", () => {
          // Anything it started is found by the next scan before it is forgotten.
          this.scan(child.pid);
        });
        this.schedule();
      });
    };
    dc.subscribe("child_process", this.listener);
  }

  /** A failure to list processes must never take the service down. */
  private read(): Map<number, Running> | null {
    try {
      return this.list();
    } catch {
      process.stderr.write("running processes could not be listed\n");
      return null;
    }
  }

  private schedule(): void {
    if (this.timer || !this.tracked.size) return;
    this.timer = setInterval(() => this.scan(), 1_000);
    this.timer.unref();
  }

  /** Adds descendants of tracked processes and forgets the ones that ended. */
  private scan(exited?: number): void {
    const running = this.read();
    if (!running) return;
    let changed = false;
    for (let added = true; added;) {
      added = false;
      for (const found of running.values()) {
        if (this.tracked.has(found.pid)) continue;
        const parent = this.tracked.get(found.parent);
        const leader = this.tracked.get(found.group);
        // A helper whose parent has gone keeps its parent's process group. The
        // system does not reuse a group's id while the group has members, but a
        // different process now holding that id means it is not ours.
        const orphan = leader && (!running.has(leader.pid) || same(leader, running.get(leader.pid)));
        if ((parent && same(parent, running.get(parent.pid))) || orphan) {
          this.tracked.set(found.pid, { pid: found.pid, started: found.started, program: found.program });
          added = changed = true;
        }
      }
    }
    for (const entry of this.entries) {
      if (entry.pid === exited || !same(entry, running.get(entry.pid))) {
        this.tracked.delete(entry.pid);
        changed = true;
      }
    }
    if (changed) this.save();
    if (!this.tracked.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stops every recorded process that is verifiably still running. */
  async stopSurvivors(graceMs = 3_000): Promise<ReconcileReport> {
    // Unable to look means unable to say anything has ended.
    if (this.tracked.size && !this.read()) return { stopped: [], remaining: this.entries };
    if (this.tracked.size) this.scan();
    const recorded = this.entries;
    const alive = () => {
      if (!recorded.length) return [];
      const running = this.read();
      return recorded.filter((entry) => !running || same(entry, running.get(entry.pid)));
    };
    const survivors = alive();
    const signal = (name: NodeJS.Signals) => {
      const running = this.read();
      if (!running) return;
      for (const entry of alive()) {
        const leadsGroup = running.get(entry.pid)?.group === entry.pid;
        try {
          process.kill(leadsGroup ? -entry.pid : entry.pid, name);
        } catch {
          // It ended between the check and the signal.
        }
      }
    };
    const wait = async (ms: number) => {
      const until = Date.now() + ms;
      while (alive().length && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
    };
    if (alive().length) {
      signal("SIGTERM");
      await wait(graceMs);
      signal("SIGKILL");
      await wait(2_000);
    }
    const remaining = alive();
    const stopped = survivors.filter((entry) => !remaining.includes(entry));
    for (const entry of recorded) if (!remaining.includes(entry)) this.tracked.delete(entry.pid);
    if (recorded.length) this.save();
    return { stopped, remaining };
  }

  close(): void {
    if (this.listener) dc.unsubscribe("child_process", this.listener);
    if (this.timer) clearInterval(this.timer);
    this.listener = null;
    this.timer = null;
  }
}
