import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EventStore, councilOrigin, replay } from "@collab/kernel";
import type { CouncilPreview, CriticPort } from "@collab/contracts";
import { LiveCalls, ReviewClock } from "../src/review-clock.ts";
import { Coordinator } from "../src/coordinator.ts";
import { SubscriptionHold, type PlanningCall } from "../src/planning-runner.ts";
import { ReviewSlot } from "../src/review-slot.ts";
import { councilFixture, fakeCritic } from "./council-fixture.ts";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

const minute = 60_000;
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
afterEach(() => { vi.useRealTimers(); });

it("warns for silence and prolonged activity without replacing or aborting the call", async () => {
  vi.useFakeTimers();
  const live = new LiveCalls();
  const clock = new ReviewClock("r", live, null, () => { throw Error("Unexpected stop"); }, vi.fn());
  const one = clock.start("one", "codex");
  const two = clock.start("two", "claude");
  await advance(14 * minute);
  one.watch.progress();
  await advance(minute);
  expect(live.list("r").map(c => c.quiet)).toEqual([false, true]);
  two.watch.progress();
  expect(live.list("r")[1]!.quiet).toBe(false);
  await advance(14 * minute);
  two.watch.progress();
  await advance(minute);
  expect(live.list("r")[1]).toMatchObject({ quiet: false, long: true });
  expect(clock.elapsed).toBe(30 * minute);
  expect(one.signal.aborted || two.signal.aborted).toBe(false);
  expect(() => live.stop("other", "one")).toThrow();
  live.stop("r", "one");
  expect(one.signal.aborted).toBe(true);
  one.end();
  expect(() => live.stop("r", "one")).toThrow();
  await advance(120 * minute);
  two.end();
  expect(clock.elapsed).toBe(150 * minute);
  expect(live.list("r")).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("counts simultaneous work once, ignores sleep, queues and pauses, and expires exactly once", async () => {
  vi.useFakeTimers();
  const expire = vi.fn(), save = vi.fn();
  const clock = new ReviewClock("r", undefined, 30 * minute, expire, save);
  await advance(20 * minute);
  const a = clock.start("a", "gemini");
  await advance(5 * minute);
  vi.setSystemTime(Date.now() + 2 * 60 * minute);
  a.end();
  expect(clock.elapsed).toBe(5 * minute);
  await advance(90 * minute);
  const b = clock.start("b", "codex"), c = clock.start("c", "claude");
  await advance(25 * minute - 1);
  expect(expire).not.toHaveBeenCalled();
  b.end();
  await advance(1);
  expect(() => c.watch.check()).toThrow(/TIME_LIMIT/);
  expect(expire).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenLastCalledWith(30 * minute);
  c.end();
});

it("suspends the clock for user input only after independent work finishes", async () => {
  vi.useFakeTimers();
  const live = new LiveCalls(), expire = vi.fn();
  const clock = new ReviewClock("r", live, 20 * minute, expire, vi.fn());
  const a = clock.start("a", "codex"), b = clock.start("b", "claude");
  await advance(minute);
  const resume = a.watch.waitForInput!();
  await advance(2 * minute);
  b.end();
  await advance(120 * minute);
  expect(clock.elapsed).toBe(3 * minute);
  resume();
  await advance(13 * minute);
  expect(live.list("r")[0]?.quiet).toBe(false);
  await advance(minute);
  expect(live.list("r")[0]?.quiet).toBe(true);
  await advance(3 * minute);
  expect(expire).toHaveBeenCalledTimes(1);
  a.end();
});

function setup() {
  vi.useFakeTimers();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quorum-active-")));
  const db = join(root, "test.sqlite");
  const store = new EventStore(db);
  const sent: CouncilPreview[] = [], calls: PlanningCall[] = [];
  const base = fakeCritic(sent);
  const critic: CriticPort = { ...base };
  const fixture = councilFixture([]);
  const slot = new ReviewSlot();
  const port = { ...fixture, async call(input: PlanningCall) {
    calls.push(input);
    return fixture.call(input);
  } };
  const coord = new Coordinator(store, { codexBinary: "/unused", critic, slot,
    planning: { portFactory: () => port } });
  const start = (minutes: number | null = null, automatic = false, unattended = false) =>
    coord.createRun({ goal: "Check a decision", workspace: root, planningProfile: "deep", unattended,
      ...(automatic ? { autoCouncil: { version: 1, effort: "high" } } : {}),
      stopConditions: { maxDurationMinutes: minutes } }, false, "3");
  onTestFinished(async () => {
    await coord.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { store, db, slot, port, coord, start, calls, sent, critic, base };
}

it("lets a silent initial pair pass the old two-hour cap and saves both answers", async () => {
  const f = setup(), go = gate();
  const ask = f.port.call;
  f.port.call = async input => {
    if (input.phase === "proposal") await go.promise;
    return ask(input);
  };
  const id = f.start();
  await advance(125 * minute);
  expect(f.coord.live.list(id).filter(c => c.long && c.quiet)).toHaveLength(2);
  go.resolve();
  await advance();
  const r = f.store.projection(id);
  expect(r.state).toBe("completed_consensus");
  expect(r.planning!.activeMs).toBe(125 * minute);
  expect(f.calls.every(i => i.watch && !i.signal.aborted)).toBe(true);
  expect(f.calls.filter(i => i.phase === "proposal")).toHaveLength(2);
});

it("stops just one attempt, rejects late output, preserves its peer and frees the queue", async () => {
  const f = setup(), go = gate();
  const ask = f.port.call;
  f.port.call = async input => {
    if (input.phase === "proposal") await go.promise;
    return ask(input);
  };
  const id = f.start(null, false, true);
  const next = f.start();
  await advance(16 * minute);
  const target = f.coord.live.list(id).find(c => c.role === "codex")!;
  expect(f.slot.waiting(next)).toBe(true);
  f.coord.live.stop(id, target.id);
  go.resolve();
  await advance();
  const r = f.store.projection(id);
  expect(r.actions[0]?.title).toBe("Call stopped");
  expect(r.planning!.steps.filter(s => s.phase === "proposal").map(s => s.role)).toEqual(["claude"]);
  expect(f.calls.filter(c => c.runId === id)).toHaveLength(2);
  expect(f.store.projection(next).state).toBe("completed_consensus");
  expect(f.slot.busy).toBe(false);
});

it("does not offer to restart a stopped call by answering its peer's question", async () => {
  const f = setup(), go = gate(), ask = f.port.call;
  f.port.call = async input => {
    await go.promise;
    const reply = await ask(input);
    return { ...reply, output: { question: "Which deadline?" } };
  };
  const id = f.start();
  await advance();
  f.coord.live.stop(id, f.coord.live.list(id)[0]!.id);
  go.resolve();
  await advance();
  expect(f.store.projection(id).actions).toMatchObject([{ title: "Call stopped", actions: ["Cancel"] }]);
  expect(f.calls).toHaveLength(2);
});

it("expires a user limit, including a silent call, without allowing a late reply or a new stage", async () => {
  const f = setup(), go = gate();
  const ask = f.port.call;
  const signals: AbortSignal[] = [];
  f.port.call = async input => {
    signals.push(input.signal);
    await go.promise;
    return ask(input);
  };
  const id = f.start(1, true);
  await advance(minute - 1);
  expect(signals.map(s => s.aborted)).toEqual([false, false]);
  const checkpoint = replay(id, f.store.events(id));
  expect(checkpoint.planning?.activeMs).toBe(45_000);
  expect(() => f.store.appendFresh({
    actor: "coordinator", type: "review_clock", runId: id, expectedSeq: checkpoint.seq,
    idempotencyKey: "over-limit", payload: { activeMs: minute + 1 }
  })).toThrow(/Invalid active review time/);
  expect(f.store.projection(id).seq).toBe(checkpoint.seq);
  await advance(1);
  expect(signals.every(s => s.aborted)).toBe(true);
  go.resolve();
  await advance();
  expect(f.store.projection(id)).toMatchObject({ state: "cancelled", planning: { activeMs: minute,
    timeLimitReached: true, documents: [] } });
  expect(f.store.listRunIds()).toEqual([id]);
  expect(f.calls).toHaveLength(2);
});

it.each([true, false])("no default cap for real Council stages, including final check (automatic %s)", async automatic => {
  const f = setup();
  const gates = [gate(), gate()];
  const ask = f.port.call;
  let responses = 0;
  const release = gate();
  f.port.call = async input => {
    if (input.authorization.kind === "council" && ++responses === 1) await release.promise;
    return ask(input);
  };
  f.critic.call = async (...args) => {
    expect(args[3]).toBeNull();
    await gates[args[0].phase === "critique" ? 0 : 1]!.promise;
    return f.base.call(...args);
  };
  const source = f.start(null, automatic);
  await advance();
  const id = councilOrigin(f.store.projection(source), "fixture").goal.runId;
  const review = () => f.store.projection(id);
  const preview = async (key: string) => {
    const p = await f.coord.council.preview(key, { route: "automatic", effort: "high", evidence: [] }, "3");
    await f.coord.council.consent(key, p.token, p.packet.approval);
    await advance();
  };
  if (!automatic) await preview(source);
  await advance(31 * minute);
  gates[0]!.resolve();
  await advance();
  if (!automatic) f.coord.council.authorize(id, review().seq);
  await advance(32 * minute);
  release.resolve();
  await advance();
  if (!automatic) await preview(id);
  await advance(33 * minute);
  gates[1]!.resolve();
  await advance();
  const r = review();
  expect(r.state).toBe("completed_consensus");
  expect(r.council!.usedMs).toBe(96 * minute);
  expect(r.council!.attempts.map(a => a.deadline)).toEqual(Array(7).fill(null));
  expect(f.sent.map(p => p.phase)).toEqual(["critique","final"]);
  expect(replay(id, f.store.events(id))).toEqual(r);
  const tampered = f.store.events(id);
  (tampered.find(e => e.type === "council_claimed")!.payload as any).deadline = Date.now();
  expect(() => replay(id, tampered)).toThrow();
});

it("carries only unused active time into Council and rejects a late Gemini response", async () => {
  const f = setup(), go = gate();
  const ask = f.port.call;
  f.port.call = async input => {
    if (input.phase === "proposal") await go.promise;
    return ask(input);
  };
  let launches = 0;
  f.critic.call = async (_p, _id, signal) => {
    launches++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("expired"))));
  };
  const source = f.start(2, true);
  await advance(75_000);
  go.resolve();
  await advance();
  const id = councilOrigin(f.store.projection(source), "fixture").goal.runId;
  await advance(44_999);
  expect(f.store.projection(id).council?.attempts[0]?.status).toBe("active");
  await advance(1);
  const r = f.store.projection(id);
  expect(r.council).toMatchObject({ allowanceMs: 45_000, usedMs: 45_000, stage: "finish" });
  expect(r.council?.attempts[0]?.status).toBe("timeout");
  expect(launches).toBe(1);
  expect(replay(id, f.store.events(id))).toEqual(r);
});

it("reopens a checkpointed, interrupted Gemini call with the original allowance and no resend", async () => {
  const f = setup();
  let launches = 0;
  f.critic.call = async (_packet, _id, signal) => {
    launches++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("shutdown"))));
  };
  const source = f.start(20, true);
  await advance(7 * minute + 5_000);
  const id = councilOrigin(f.store.projection(source), "fixture").goal.runId;
  expect(f.store.projection(id).council!.attempts[0]?.activeMs).toBe(7 * minute);
  await f.coord.shutdown();
  await advance(90 * minute);
  const reopened = new EventStore(f.db);
  reopened.rebuildAllProjections();
  const next = new Coordinator(reopened, { codexBinary: "/unused", critic: f.critic,
    planning: { portFactory: () => f.port } });
  try {
    await advance();
    const r = reopened.projection(id);
    expect(r.council).toMatchObject({ usedMs: 7 * minute, allowanceMs: 20 * minute,
      attempts: [{ deadline: null, status: "interrupted" }] });
    expect(r.state).toBe("failed");
    expect(launches).toBe(1);
    expect(replay(id, reopened.events(id))).toEqual(r);
  } finally {
    await next.shutdown();
    reopened.close();
  }
});

it("pauses a blocked subscription, lets a queued review run and rechecks before resuming", async () => {
  const f = setup(), check = f.port.preflight;
  const resetAt = Date.now() + 2 * minute;
  let probes = 0;
  f.port.preflight = async () => {
    const r = await check();
    if (!probes++) Object.assign(r.codex, { ok: false, resetAt, predicate: "codex.subscription_limit_reached_without_existing_credits" });
    return r;
  };
  const first = f.start(1), second = f.start();
  await advance();
  expect(f.store.projection(first).state).toBe("preflight_blocked");
  expect(f.store.projection(second).state).toBe("completed_consensus");
  expect(f.calls.some(c => c.runId === first)).toBe(false);
  await advance(2 * minute);
  expect(f.store.projection(first).state).toBe("completed_consensus");
  expect(f.calls.filter(c => c.runId === first)).toHaveLength(7);
  expect(probes).toBe(3);
});

it("rechecks an unsent automatic critique after reset without using review time or duplicating it", async () => {
  const f = setup(), resetAt = Date.now() + 2 * minute;
  const { GEMINI_GATES } = await import("@collab/contracts");
  f.critic.inspect = async (...args) => {
    const info = await f.base.inspect(...args);
    return Date.now() < resetAt ? { ...info, resetAt, blockers: [GEMINI_GATES.quota] } : info;
  };
  const source = f.start(1, true);
  await advance();
  const id = councilOrigin(f.store.projection(source), "fixture").goal.runId;
  expect(f.store.projection(id).council).toMatchObject({ paused: true, subscriptionPause: { resetAt }, usedMs: 0 });
  expect(f.slot.busy).toBe(false);
  await advance(2 * minute - 1);
  expect(f.sent).toHaveLength(0);
  await advance(1);
  expect(f.store.projection(id).state).toBe("completed_consensus");
  expect(f.sent.map(p => p.phase)).toEqual(["critique", "final"]);
  expect(replay(id, f.store.events(id))).toEqual(f.store.projection(id));
});

it.each([false, true])("pauses only a verified unsent primary stage and rechecks at reset (Council %s)", async council => {
  const f = setup(), ask = f.port.call;
  const resetAt = Date.now() + 2 * minute;
  let holds = 0;
  f.port.call = async input => {
    if ((council ? input.authorization.kind === "council" : input.phase === "synthesis") && Date.now() < resetAt) {
      const routes = await f.port.preflight();
      Object.assign(routes.codex, { ok: false, resetAt, predicate: "codex.subscription_limit_reached_without_existing_credits" });
      holds++;
      SubscriptionHold.check(routes);
    }
    return ask(input);
  };
  const source = f.start(1, council, true);
  await advance();
  const id = council ? councilOrigin(f.store.projection(source), "fixture").goal.runId : source;
  expect(holds).toBe(1);
  expect(f.slot.busy).toBe(false);
  if (council) expect(f.store.projection(id).council?.subscriptionPause).toEqual({ resetAt });
  else expect(f.store.projection(id).state).toBe("preflight_blocked");
  await advance(2 * minute);
  const r = f.store.projection(id);
  expect(r.state).toBe("completed_consensus");
  expect(new Set(f.calls.map(c => c.key)).size).toBe(f.calls.length);
  expect(replay(id, f.store.events(id))).toEqual(r);
});

it("never repeats an unknown delivery unattended and releases the slot after both calls end", async () => {
  const f = setup(), ask = f.port.call;
  let tries = 0;
  f.port.call = async input => {
    if (input.role === "claude") {
      tries++;
      throw Error("Connection lost");
    }
    return ask(input);
  };
  const first = f.start(null, false, true);
  await advance(15 * minute);
  expect(tries).toBe(1);
  expect(f.store.projection(first).state).toBe("waiting_user");
  expect(f.store.projection(first).planning?.steps.some(s => s.phase === "proposal" && s.role === "codex")).toBe(true);
  expect(f.slot.busy).toBe(false);
});
