import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type CouncilAttempt, type CouncilSelection, type CriticPort } from "@collab/contracts";
import { EventStore, capacity, councilDeadline, councilOrigin, replay } from "@collab/kernel";
import { guardedCritic } from "../../adapters/src/antigravity.ts";
import { Coordinator } from "../src/coordinator.ts";
import type { PlanningCall } from "../src/planning-runner.ts";
import { councilFixture, criticText } from "./council-fixture.ts";

const admission = vi.hoisted(() => ({ policy: 2 as 1 | 2 }));
vi.mock("@collab/contracts", async (original) => ({
  ...await original<typeof import("@collab/contracts")>(),
  get NEW_COUNCIL_POLICY() { return admission.policy; }
}));

const minute = 60_000;
afterEach(() => {
  admission.policy = 2;
  vi.restoreAllMocks();
});

// Keep scheduling, the actual runner, packet/billing guards, reducer and SQLite
// real. Only provider processes, wall time and deadline notification are controlled.
function fixture() {
  let now = Date.now();
  const timers = new Map<AbortController, number>();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    timers.set(controller, now + ms);
    return controller.signal;
  });
  function advance(ms: number, notify = true) {
    now += ms;
    for (const [timer, expiry] of timers) {
      if (notify && expiry <= now) {
        timers.delete(timer);
        timer.abort();
      }
    }
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quorum-timing-")));
  const file = join(root, "history.sqlite");
  let store = new EventStore(file);
  let source: string, id: string;
  store.appendListener = event => {
    if (event.type === "goal_set" && store.projection(event.runId).council) id = event.runId;
  };
  const current = () => store.projection(id);
  const council = () => current().council!;
  const active = () => council().attempts.at(-1)!;
  const sent: string[] = [];
  const calls: PlanningCall[] = [];
  const windows: number[] = [];
  const signals: AbortSignal[] = [];
  const hooks = {
    test: async (_s: AbortSignal) => {},
    ready: async () => {},
    work: async (_s: AbortSignal) => {},
    primary: () => {},
    quota: true,
    repairs: false,
    clean: false
  };
  let tests = 0;
  const guarded = guardedCritic({
    async probe() {
      return {
        binding: "fixture", pinned: true, clean: true, native: true, catalog: true,
        quota: hooks.quota, subscription: true, noCredits: true, isolation: true, deny: true, privacy: true
      };
    },
    async agent(task, _effort, signal, _binding, expires) {
      if (task.startsWith("This is a synthetic")) {
        tests++;
        await hooks.test(signal);
        return '{"check":"neon"}';
      }
      const a = active();
      const packet = council().packets[a.stage as "critique" | "final"]!;
      if (a.status !== "active" || a.deadline !== expires || packet.message !== task) throw Error("Missing claim");
      sent.push(a.stage);
      windows.push(expires === null ? Infinity : expires - Date.now());
      signals.push(signal);
      await hooks.work(signal);
      return criticText(packet, hooks.clean ? { findings: [] } : {});
    }
  });
  const critic: CriticPort = {
    ...guarded,
    async inspect(effort, signal) {
      if (id && current().council?.attempts.at(-1)?.status === "active") await hooks.ready();
      return guarded.inspect(effort, signal);
    }
  };
  const open = () => new Coordinator(store, {
    codexBinary: "/unused",
    critic,
    planning: { portFactory: () => councilFixture(calls, {
      recover: hooks.repairs,
      async before(input) {
        if (active().status !== "active" || input.authorization.id !== active().id ||
            input.authorization.council?.deadline !== active().deadline) throw Error("Missing primary claim");
        hooks.primary();
      }
    }) }
  });
  let coordinator = open();
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const wait = () => vi.waitFor(() => expect(current().completedAt || current().state === "waiting_user").toBeTruthy());
  const effort: CouncilSelection["effort"] = "xhigh";
  const selection = { route: "automatic" as const, effort, evidence: [] };
  async function start(rounds = 1, disclosure: string | undefined = "2") {
    source = coordinator.createRun({
      goal: "Review a timing change", workspace: root, planningProfile: "deep",
      ...(rounds ? { autoCouncil: { version: 1, rounds, effort: "high" } } : {})
    }, false, disclosure);
    await vi.waitFor(() => expect(store.projection(source).state).toBe("completed_consensus"));
    id = councilOrigin(store.projection(source), "fixture").goal.runId;
    if (!rounds) {
      const info = await coordinator.council.inspect(source, effort);
      if (!info.synthetic) await coordinator.council.synthetic(source, effort, info.fingerprint);
    }
  }
  const preview = () => coordinator.council.preview(current().goal ? id : source, selection);
  const consent = (p: Awaited<ReturnType<typeof preview>>) =>
    coordinator.council.consent(current().goal ? id : source, p.token, p.packet.approval);
  async function restart() {
    await coordinator.shutdown();
    store.close();
    store = new EventStore(file);
    coordinator = open();
    store.verifyHashChain(id);
  }
  return {
    hooks, advance, sent, windows, signals, start, active, current, council, wait, preview, consent, restart,
    tests: () => tests,
    authorize: () => coordinator.council.authorize(id, current().seq),
    cancel: () => coordinator.council.cancel(id),
    events: () => store.events(id),
    histories: () => store.listRunIds().map(key => store.projection(key)).filter(r => r.council)
  };
}

it.each([0, 1])("runs both real review phases past six minutes (automatic rounds %i)", async rounds => {
  const f = fixture();
  f.hooks.test = async () => f.advance(5 * minute);
  f.hooks.work = async () => f.advance(f.sent.length === 1 ? 361_000 : 899_000);
  await f.start(rounds);
  if (!rounds) {
    const p = await f.preview();
    f.advance(80 * minute); // Waiting before manual approval never consumes review time.
    await f.consent(p);
    await f.wait();
    f.authorize();
    await f.wait();
    await f.consent(await f.preview());
  }
  await f.wait();
  expect(f.current().state).toBe("completed_consensus");
  expect(f.current().goal?.council?.version).toBe(2);
  expect(f.windows).toEqual([900_000, 900_000]);
  expect(f.council().attempts.map(a => a.deadline! - a.started)).toEqual([15,6,6,6,6,6,15].map(m => m * minute));
  expect(f.council().usedMs).toBe(21 * minute);
  expect(f.tests()).toBe(1);
  const before = f.events();
  admission.policy = 1;
  await f.restart();
  expect(f.events()).toEqual(before);
  expect(f.sent).toEqual(["critique", "final"]);
  expect(f.council().attempts).toHaveLength(7);
});

it.each(["timer", "sleep"] as const)("rejects a reply at exactly 15 minutes after %s", async kind => {
  const f = fixture();
  f.hooks.work = async () => f.advance(15 * minute, kind === "timer");
  await f.start();
  await f.wait();
  expect(f.signals[0]?.aborted).toBe(kind === "timer");
  expect(f.active()).toMatchObject({ status: "timeout", durationMs: 900_000 });
  expect(f.council().findings).toBeUndefined();
  await f.restart();
  expect(f.current().state).toBe("failed");
  expect(f.sent).toEqual(["critique"]);
  expect(f.events().filter(e => e.type === "council_result")).toHaveLength(1);
});

it("aborts a silent provider after sleeping through the deadline", async () => {
  const f = fixture();
  f.hooks.work = async signal => {
    f.advance(16 * minute, false);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
  await f.start();
  await vi.waitFor(() => expect(f.current().state).toBe("failed"), { timeout: 3_000 });
  expect(f.active()).toMatchObject({ status: "timeout", durationMs: 900_000 });
  expect(f.signals[0]!.aborted).toBe(true);
});

it.each([1, 2])("reserves the last two minutes and charges %i minute(s) of readiness before the final send", async ready => {
  const f = fixture();
  f.hooks.primary = () => f.advance(3 * minute);
  f.hooks.ready = async () => { if (f.sent.length === 2) f.advance(ready * minute); };
  // A 14-minute critique and first check, plus ten three-minute primary calls.
  f.hooks.work = async () => f.advance((f.sent.length === 3 ? 1 : 14) * minute);
  await f.start(2);
  await f.wait();
  expect(f.council().attempts).toHaveLength(13);
  expect(f.active()).toMatchObject({ stage: "final", status: "timeout", durationMs: 120_000 });
  expect(f.council().usedMs).toBe(60 * minute);
  expect(f.windows).toEqual(ready === 1 ? [900_000,900_000,60_000] : [900_000,900_000]);
  if (ready === 1) expect(f.signals.at(-1)!.aborted).toBe(true);
  await f.restart();
  expect(f.current().state).toBe("failed");
  expect(f.council().final).toBeUndefined();
  expect(f.sent).toHaveLength(ready === 1 ? 3 : 2);
});

it.each([1, 2])("enforces the attempt ceiling with both repairs in %i round(s)", async rounds => {
  const f = fixture();
  f.hooks.repairs = true;
  if (rounds === 1) {
    // Seven primary calls and two Gemini calls can now exceed an hour.
    f.hooks.primary = () => f.advance(5 * minute);
    f.hooks.work = async () => f.advance((f.sent.length === 1 ? 14 : 10) * minute);
  }
  await f.start(rounds);
  await f.wait();
  expect(f.current().state).toBe("completed_consensus");
  expect(f.windows).toEqual(rounds === 1 ? [900_000, 11 * minute] : [900_000, 900_000, 900_000]);
  expect(f.council().attempts).toHaveLength(rounds === 1 ? 9 : 15);
  expect(capacity(f.council(), "final")).toMatch(/calls/);
});

it("cuts off a companion at the last two minutes, without recovery or a further check", async () => {
  const f = fixture();
  f.hooks.primary = () => f.advance((f.council().usedMs === 58 * minute ? 2 : 5) * minute);
  f.hooks.work = async () => f.advance(14 * minute);
  await f.start(2);
  await f.wait();
  expect(f.active()).toMatchObject({ role: "claude", status: "timeout", durationMs: 2 * minute });
  expect(f.council().usedMs).toBe(60 * minute);
  expect(f.current().state).toBe("failed");
  expect(f.sent).toEqual(["critique", "final"]);
});

it.each([0, 1])("settles failed eligibility once without a send (automatic rounds %i)", async rounds => {
  const f = fixture();
  f.hooks.ready = async () => { f.advance(17_000); f.hooks.quota = false; };
  await f.start(rounds);
  if (!rounds) await f.consent(await f.preview());
  await f.wait();
  expect(f.active()).toMatchObject({ status: "blocked", durationMs: 17_000 });
  await f.restart();
  expect(f.current().state).toBe("failed");
  expect(f.sent).toEqual([]);
  expect(f.council().attempts).toHaveLength(1);
});

it.each(["cancel", "interrupt", "late"] as const)("settles one durable reservation on %s", async kind => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let inside = false;
  f.hooks[kind === "late" ? "work" : "ready"] = async () => { inside = true; await gate; };
  await f.start();
  await vi.waitFor(() => expect(inside).toBe(true));
  expect(f.active().status).toBe("active");
  f.advance(7 * minute);
  if (kind !== "interrupt") f.cancel();
  const reopened = f.restart();
  release();
  await reopened;
  await f.restart();
  expect(f.current().state).toBe(kind === "interrupt" ? "failed" : "cancelled");
  expect(f.council().usedMs).toBe((kind === "interrupt" ? 15 : 7) * minute);
  expect(f.events().filter(e => e.type === "council_result")).toHaveLength(1);
  expect(f.sent).toHaveLength(kind === "late" ? 1 : 0);
  if (kind === "late") expect(f.signals[0]!.aborted).toBe(true);
  expect(f.council().findings).toBeUndefined();
});

it("keeps the connection exercise separate and aborts it at six minutes", async () => {
  const f = fixture();
  let signal: AbortSignal | undefined;
  f.hooks.test = async s => { signal = s; f.advance(6 * minute); };
  await f.start();
  await f.wait();
  expect(signal?.aborted).toBe(true);
  expect(f.council()).toMatchObject({ attempts: [], usedMs: 0 });
  expect(f.sent).toEqual([]);
  expect(f.current().state).toBe("failed");
});

it.each([1, 2] as const)("requires a fresh unapproved preview across a policy change from v%i", async from => {
  admission.policy = from;
  const f = fixture();
  await f.start(0, String(from));
  const p = await f.preview();
  admission.policy = from === 1 ? 2 : 1;
  await expect(f.consent(p)).rejects.toThrow(/expired or changed/);
  const fresh = await f.preview();
  expect(fresh.packet.reference).not.toBe(p.packet.reference);
  expect(f.sent).toEqual([]);
  await f.consent(fresh);
  await f.wait();
  expect(f.windows).toEqual([(from === 1 ? 15 : 6) * minute]);
});

it("rejects a stale automatic v2 submission on rollback", async () => {
  const f = fixture();
  admission.policy = 1;
  await expect(f.start()).rejects.toThrow(/STALE_COUNCIL_DISCLOSURE/);
  expect(f.sent).toEqual([]);
});

it("replays both versions together and preserves the v2 reservation through rollback", async () => {
  const f = fixture();
  f.hooks.clean = true;
  await f.start(1, "1");
  await f.wait();
  f.hooks.work = async () => {
    admission.policy = 1;
    f.advance(10 * minute);
  };
  await f.start();
  await f.wait();
  const before = f.histories();
  expect(before.map(r => r.goal!.council!.version).sort()).toEqual([1, 2]);
  expect(before.every(r => r.state === "completed_consensus")).toBe(true);
  await f.restart();
  expect(f.histories()).toEqual(before);
  expect(f.windows).toEqual([360_000, 900_000]);
  expect(f.sent).toEqual(["critique", "critique"]);
});

it("keeps legacy equality on replay and rejects forged policy, roles, deadlines and missing claims", async () => {
  const f = fixture();
  f.hooks.clean = true;
  await f.start(1, "1");
  await f.wait();
  const events = f.events();
  const id = f.current().runId;
  const claim = events.find(e => e.type === "council_claimed")!;
  const result = events.find(e => e.type === "council_result")!;
  const attempt = claim.payload as CouncilAttempt;
  expect(attempt.deadline! - attempt.started).toBe(360_000);
  result.ts = new Date(attempt.deadline!).toISOString();
  expect(replay(id, events).council!.usedMs).toBe(360_000);
  expect(() => replay(id, events.filter(e => e !== claim))).toThrow();
  for (const change of [{ deadline: attempt.started + 900_000 }, { role: "codex" }]) {
    expect(() => replay(id, events.map(e => e === claim ? { ...e, payload: { ...attempt, ...change } } : e))).toThrow();
  }
  const opening = events[0]!.payload as { goal: { council: { version: number } } };
  opening.goal.council.version = 2;
  expect(() => replay(id, events)).toThrow(/digest/);
  expect(() => councilDeadline(2, "final", 1, NaN)).toThrow();
  expect(() => councilDeadline(2, "final", 1, 60 * minute)).toThrow();
});
