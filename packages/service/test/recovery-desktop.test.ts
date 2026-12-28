import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootId, ProcessLedger, runningProcesses, runningProcessesSoon } from "../src/processes.ts";
import { createCollabServer } from "../src/server.ts";
import { simulatedPort } from "../src/simulate.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function folder() {
  const directory = mkdtempSync(join(tmpdir(), "quorum-crash-test-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fixture = fileURLToPath(new URL("./crash-server.ts", import.meta.url));

// The first call of each pair. The second is dispatched in the same tick.
const FIRST_OF_PAIR = [1, 3, 6];
const SECOND_OF_PAIR = [2, 4, 7];

describe("a crash at any provider handoff", () => {
  const handoffs = Array.from({ length: 7 }, (_, i) => i + 1).flatMap((at) => [[at, "before"], [at, "after"]] as const);

  it.each(handoffs)("call %i, killed %s it: nothing is sent until the person resumes", async (at, point) => {
    const directory = folder();
    const child = spawn(process.execPath, ["--import", "tsx", fixture, directory, String(at), point], { stdio: "ignore" });
    const signal = await new Promise((done) => child.once("exit", (_code, name) => done(name)));
    expect(signal).toBe("SIGKILL");
    const log = join(directory, "calls.jsonl");
    const sent = lines(log).length;
    // By the time the first of a pair replies, the other is in flight as well.
    const bothSent = point === "after" && FIRST_OF_PAIR.includes(at);
    expect(sent).toBe(point === "before" ? at - 1 : bothSent ? at + 1 : at);

    const app = createCollabServer({
      memoryPressure: async () => "green",
      stateFile: join(directory, "collab.sqlite"),
      desktop: true,
      planningOnly: true,
      serialReviews: true,
      planning: { codexBinary: "/unused", portFactory: () => simulatedPort({ log, delayMs: 0 }) }
    });
    cleanups.push(() => app.close());
    await new Promise((settle) => setTimeout(settle, 100));
    expect(lines(log)).toHaveLength(sent);
    const [id] = app.store.listRunIds() as [string];
    const [card] = app.store.projection(id).actions;
    expect(card).toMatchObject({ title: "Resume saved planning work", actions: ["Retry collaboration", "Cancel"] });
    for (const worker of Object.values(app.store.projection(id).workers)) expect(worker.state).not.toBe("working");
    // Interrupted attempts stay counted against the allowance.
    const counted = () => Object.values(app.store.projection(id).budgets.provider).reduce((n, b) => n + b.consumed, 0);
    expect(counted()).toBe(bothSent ? at + 1 : at);

    await app.coordinator.decideAction(id, card!.id, "Retry collaboration");
    await expect.poll(() => app.store.projection(id).completedAt, { timeout: 10_000 }).toBeTruthy();
    const keys = lines(log).map((call) => call.role + " " + call.key);
    // Only calls that had left without a saved reply appear twice: both of a pair
    // if neither reply was saved, and the first if the crash came with the second.
    const lost = bothSent ? 2 : point === "after" || SECOND_OF_PAIR.includes(at) ? 1 : 0;
    expect(keys.length - new Set(keys).size).toBe(lost);
    expect(new Set(keys).size).toBe(7);
  }, 30_000);
});

describe("a crash with a review still waiting", () => {
  it("says nothing was sent for it, and waits for the person", async () => {
    const directory = folder();
    const child = spawn(process.execPath, ["--import", "tsx", fixture, directory, "2", "before", "queued"], { stdio: "ignore" });
    await new Promise((done) => child.once("exit", done));
    const log = join(directory, "calls.jsonl");
    const app = createCollabServer({
      memoryPressure: async () => "green",
      stateFile: join(directory, "collab.sqlite"),
      desktop: true,
      planningOnly: true,
      serialReviews: true,
      planning: { codexBinary: "/unused", portFactory: () => simulatedPort({ log, delayMs: 0 }) }
    });
    cleanups.push(() => app.close());
    await new Promise((settle) => setTimeout(settle, 100));
    const waiting = app.store.listRunIds().map((id) => app.store.projection(id)).find((run) => run.goal?.goal === "Waiting")!;
    expect(waiting.actions[0]?.body).toBe("The service restarted before this review started. Nothing was sent. Retry starts it.");
    expect(lines(log)).toHaveLength(1);
  }, 30_000);
});

describe("provider processes left behind", () => {
  function helper(children: ChildProcess[] = []) {
    // A provider that ignores a polite request and has a child of its own.
    const code = `process.on('SIGTERM',()=>{});
      require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      setInterval(()=>{},1000)`;
    const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true });
    children.push(child);
    cleanups.push(() => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
    });
    return child;
  }
  const childrenOf = (pid: number) => [...runningProcesses().values()].filter((p) => p.parent === pid).map((p) => p.pid);

  it("records what the service starts, including grandchildren, and stops the survivors", async () => {
    const file = join(folder(), "ledger.json");
    const ledger = new ProcessLedger(file);
    ledger.watch();
    const child = helper();
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8")).processes.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    ledger.close();
    const [grandchild] = childrenOf(child.pid!);

    // A later service reads the record.
    const report = await new ProcessLedger(file).stopSurvivors(200);
    expect(report.remaining).toEqual([]);
    expect(report.stopped.map((p) => p.pid).sort()).toEqual([child.pid!, grandchild!].sort());
    await vi.waitFor(() => expect(alive(child.pid!) || alive(grandchild!)).toBe(false));
    expect(JSON.parse(readFileSync(file, "utf8")).processes).toEqual([]);
  }, 20_000);

  it("keeps running, and keeps holding work, when processes cannot be listed", async () => {
    const file = join(folder(), "ledger.json");
    const refused = () => {
      throw new Error("EPERM");
    };
    const watching = new ProcessLedger(file, refused);
    watching.watch();
    const child = helper();
    await new Promise((settle) => setTimeout(settle, 300));
    watching.close();
    expect(alive(child.pid!)).toBe(true);

    const entry = { pid: child.pid!, started: "x", program: "y" };
    writeFileSync(file, JSON.stringify({ boot: bootId(), processes: [entry] }));
    const report = await new ProcessLedger(file, refused).stopSurvivors(100);
    expect(report).toEqual({ stopped: [], remaining: [entry] });
    expect(alive(child.pid!)).toBe(true);
  });

  it("leaves a reused process id alone", async () => {
    const file = join(folder(), "ledger.json");
    const child = helper();
    // Wait for the fixture to spawn its child before testing the ledger.
    const grandchild = await vi.waitFor(() => {
      const [pid] = childrenOf(child.pid!);
      expect(pid).toBeDefined();
      return pid!;
    }, { timeout: 3_000 });
    const running = runningProcesses().get(child.pid!)!;
    writeFileSync(file, JSON.stringify({
      boot: bootId(),
      processes: [{ pid: child.pid, started: "Mon Jan  1 00:00:00 2001", program: running.program }]
    }));
    const report = await new ProcessLedger(file).stopSurvivors(100);
    expect(report).toEqual({ stopped: [], remaining: [] });
    // Neither it nor the rest of its group is touched.
    expect(alive(child.pid!)).toBe(true);
    expect(alive(grandchild)).toBe(true);
  });

  it("ignores a record made before the Mac restarted", async () => {
    const file = join(folder(), "ledger.json");
    const child = helper();
    await new Promise((settle) => setTimeout(settle, 300));
    const { pid, started, program } = runningProcesses().get(child.pid!)!;
    writeFileSync(file, JSON.stringify({ boot: "1", processes: [{ pid, started, program }] }));
    await new ProcessLedger(file).stopSurvivors(100);
    expect(alive(child.pid!)).toBe(true);
  });

  it("does not hold up the service to look for new helpers", async () => {
    const file = join(folder(), "ledger.json");
    let blocking = 0;
    const ledger = new ProcessLedger(file, (only) => (only || blocking++, runningProcesses(only)), runningProcessesSoon);
    ledger.watch();
    cleanups.push(() => ledger.close());
    // Its own child starts late, so only a repeated scan can find it.
    const code = `setTimeout(()=>require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}),1500);
      setInterval(()=>{},1000)`;
    const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true });
    cleanups.push(() => void process.kill(-child.pid!, "SIGKILL"));
    await vi.waitFor(() => expect(ledger.entries).toHaveLength(2), { timeout: 8_000 });
    expect(blocking).toBe(0);
  }, 20_000);

  it("finds what a helper left running when it ended", async () => {
    const ledger = new ProcessLedger(join(folder(), "ledger.json"));
    ledger.watch();
    cleanups.push(() => ledger.close());
    // Gone in a moment, well before the first repeated scan.
    const code = `require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}).unref();
      setTimeout(()=>process.exit(),150)`;
    const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true });
    cleanups.push(() => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
    });
    await new Promise((done) => child.once("exit", done));
    await vi.waitFor(() => expect(ledger.entries.map((p) => p.pid)).not.toContain(child.pid), { timeout: 3_000 });
    expect(ledger.entries).toHaveLength(1);
    const report = await ledger.stopSurvivors(200);
    expect(report.stopped).toHaveLength(1);
  }, 20_000);

  it("does not forget a helper that started while the list was being made", async () => {
    const file = join(folder(), "ledger.json");
    const lists: Array<() => void> = [];
    // Each list is taken at once but arrives only when the test lets it.
    const late = async () => {
      const taken = runningProcesses();
      await new Promise<void>((done) => lists.push(done));
      return taken;
    };
    const ledger = new ProcessLedger(file, runningProcesses, late);
    ledger.watch();
    cleanups.push(() => ledger.close());
    const first = helper();
    await vi.waitFor(() => expect(lists).toHaveLength(1), { timeout: 3_000 });
    const second = helper();
    await vi.waitFor(() => expect(ledger.entries.map((p) => p.pid)).toContain(second.pid));
    lists[0]!();
    await new Promise((settle) => setTimeout(settle, 50));
    expect(ledger.entries.map((p) => p.pid)).toEqual(expect.arrayContaining([first.pid, second.pid]));

    // Nor does a list from before a stop bring back what was stopped.
    await vi.waitFor(() => expect(lists).toHaveLength(2), { timeout: 3_000 });
    const report = await ledger.stopSurvivors(100);
    expect(report.remaining).toEqual([]);
    lists[1]!();
    await new Promise((settle) => setTimeout(settle, 50));
    expect(ledger.entries).toEqual([]);
  }, 20_000);
});
