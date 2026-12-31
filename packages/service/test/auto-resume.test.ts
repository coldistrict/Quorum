import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { CouncilPreview, CriticPort } from "@collab/contracts";
import { councilOrigin, EventStore } from "@collab/kernel";
import { Coordinator } from "../src/coordinator.ts";
import { MemoryHold } from "../src/memory-hold.ts";
import { councilFixture, fakeCritic } from "./council-fixture.ts";

/** Where memory runs short: after a planning call, or inside the Gemini exchange. */
type Point = "first-call" | "deep-finished" | "gemini-inspect" | "gemini-test" | "critique";

function setup(lose: Point, deep = lose !== "first-call") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quorum-resume-")));
  const file = join(root, "test.sqlite");
  const sent: CouncilPreview[] = [];
  const keys: string[] = [];
  let admit = true;
  let lost = false;
  let tested = false;
  let tests = 0;
  const reach = (point: Point) => {
    if (point === lose && !lost) {
      lost = true;
      admit = false;
    }
  };
  const base = fakeCritic(sent);
  const critic: CriticPort = {
    async inspect(effort) {
      const info = await base.inspect(effort);
      reach("gemini-inspect");
      return tested ? info : { fingerprint: info.fingerprint, blockers: [] };
    },
    async synthetic(effort) {
      tests++;
      tested = true;
      reach("gemini-test");
      return base.inspect(effort);
    },
    async call(packet, attempt, signal, deadline) {
      const reply = await base.call(packet, attempt, signal, deadline);
      if (packet.phase === "critique") reach("critique");
      return reply;
    }
  };
  const open = () => {
    const memory = new MemoryHold({ settleMs: 0, maxMs: 0 });
    const store = new EventStore(file);
    const coordinator = new Coordinator(store, {
      codexBinary: "/unused",
      critic,
      memory,
      resourceState: () => ({ admitHeavyWork: admit, degraded: !admit, serializeAgents: !admit, reason: null, lastSample: null }),
      planning: {
        portFactory: () => {
          const port = councilFixture([], { conditions: ["Recovery"] });
          return {
            ...port,
            async call(input) {
              keys.push(`${input.runId}|${input.key}|${input.role}`);
              const response = await port.call(input);
              reach("first-call");
              if (input.phase === "review" && input.role === "claude") reach("deep-finished");
              return response;
            }
          };
        }
      }
    });
    return { memory, store, coordinator };
  };
  let session = open();
  onTestFinished(async () => {
    await session.coordinator.shutdown();
    session.store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const source = session.coordinator.createRun({
    goal: "Check the task",
    workflow: "planning",
    workspace: root,
    completionEvidence: ["Recovery"],
    ...(deep ? { planningProfile: "deep" as const, autoCouncil: { version: 1 as const, effort: "high" as const } } : {})
  });
  const run = (id: string) => session.store.projection(id);
  const council = () => councilOrigin(run(source), "fixture").goal.runId;
  return {
    source,
    council,
    run,
    sent,
    keys,
    get tests() {
      return tests;
    },
    get memory() {
      return session.memory;
    },
    get coordinator() {
      return session.coordinator;
    },
    types: (id: string) => session.store.events(id).map((event) => event.type),
    events: (id: string) => session.store.events(id),
    /** Held, with the turn given up: nothing is running. */
    async held(id: () => string) {
      await vi.waitFor(() => {
        expect(session.memory.has(id())).toBe(true);
        expect(session.coordinator.activeCount()).toBe(1);
      });
    },
    freeMemory() {
      admit = true;
      session.memory.check(true);
    },
    stillShort() {
      session.memory.check(false);
    },
    async done(id: string) {
      await vi.waitFor(() => expect(run(id).completedAt).toBeTruthy(), { timeout: 10_000 });
    },
    async restart() {
      await session.coordinator.shutdown();
      session.store.close();
      admit = true;
      session = open();
    }
  };
}

const settle = () => new Promise((done) => setTimeout(done, 100));

describe("a review that paused for memory", () => {
  it("continues by itself without repeating a call", async () => {
    const f = setup("first-call");
    await f.held(() => f.source);
    expect(f.run(f.source).actions[0]!.title).toBe("Planning paused for system resources");
    f.stillShort();
    await settle();
    // Both proposals were admitted while memory was free. Nothing followed them.
    expect(f.keys).toHaveLength(2);
    f.freeMemory();
    await f.done(f.source);
    expect(f.run(f.source).state).toBe("completed_consensus");
    expect(new Set(f.keys).size).toBe(f.keys.length);
    expect(f.types(f.source)).not.toContain("human_override");
    expect(f.events(f.source).filter((e) => e.type === "resume_scheduled").map((e) => e.actor)).toEqual(["system"]);
    expect(f.coordinator.activeCount()).toBe(0);
  });

  it("still hands a resumed Deep review on to Gemini", async () => {
    const f = setup("first-call", true);
    await f.held(() => f.source);
    f.freeMemory();
    await f.done(f.source);
    await f.done(f.council());
    expect(f.sent.map((packet) => packet.phase)).toEqual(["critique", "final"]);
    expect(new Set(f.keys).size).toBe(f.keys.length);
  });

  it("stays cancelled when the person cancels it while it waits", async () => {
    const f = setup("first-call");
    await f.held(() => f.source);
    await f.coordinator.cancelRun(f.source);
    f.freeMemory();
    await settle();
    expect(f.run(f.source).state).toBe("cancelled");
    expect(f.keys).toHaveLength(2);
    expect(f.coordinator.activeCount()).toBe(0);
  });

  it("runs once when the person retries before the automatic resume", async () => {
    const f = setup("first-call");
    await f.held(() => f.source);
    const card = f.run(f.source).actions[0]!.id;
    const retried = f.coordinator.decideAction(f.source, card, "Retry collaboration");
    expect(f.memory.has(f.source)).toBe(false);
    await retried;
    // Memory is still short, so the retry pauses again and is held again.
    await f.held(() => f.source);
    f.freeMemory();
    await f.done(f.source);
    expect(new Set(f.keys).size).toBe(f.keys.length);
  });

  it("is left for the person after a restart", async () => {
    const f = setup("first-call");
    await f.held(() => f.source);
    await f.restart();
    f.freeMemory();
    await settle();
    expect(f.keys).toHaveLength(2);
    expect(f.run(f.source).actions[0]!.actions).toContain("Retry collaboration");
  });
});

describe("a Gemini review short of memory", () => {
  it.each(["deep-finished", "gemini-inspect", "gemini-test", "critique"] as const)(
    "waits at %s, then finishes without sending anything twice",
    async (point) => {
      const f = setup(point);
      await vi.waitFor(() => expect(f.run(f.source).state).toBe("completed_consensus"));
      await f.held(f.council);
      const id = f.council();
      const before = { events: f.events(id).length, sent: f.sent.length, keys: f.keys.length };
      f.stillShort();
      await settle();
      expect({ events: f.events(id).length, sent: f.sent.length, keys: f.keys.length }).toEqual(before);
      expect(f.run(id).state).not.toBe("waiting_user");
      expect(f.types(id)).not.toContain("council_paused");
      f.freeMemory();
      await f.done(id);
      expect(f.run(id).state).toBe("completed_consensus");
      expect(f.sent.map((packet) => packet.phase)).toEqual(["critique", "final"]);
      expect(f.tests).toBe(1);
      expect(new Set(f.keys).size).toBe(f.keys.length);
      expect(f.coordinator.activeCount()).toBe(0);
    }
  );

  it("sends nothing more once cancelled while waiting", async () => {
    const f = setup("critique");
    await vi.waitFor(() => expect(f.run(f.source).state).toBe("completed_consensus"));
    await f.held(f.council);
    await f.coordinator.cancelRun(f.council());
    f.freeMemory();
    await settle();
    expect(f.run(f.council()).state).toBe("cancelled");
    expect(f.sent).toHaveLength(1);
    expect(f.coordinator.activeCount()).toBe(0);
  });

  it("asks before resuming after a restart", async () => {
    const f = setup("critique");
    await vi.waitFor(() => expect(f.run(f.source).state).toBe("completed_consensus"));
    await f.held(f.council);
    await f.restart();
    f.freeMemory();
    await settle();
    expect(f.run(f.council()).council?.paused).toBe(true);
    expect(f.run(f.council()).state).toBe("waiting_user");
    expect(f.sent).toHaveLength(1);
  });
});

describe("the wait before continuing", () => {
  function held() {
    let time = 0;
    let resumed = 0;
    const memory = new MemoryHold({ settleMs: 30_000, maxMs: 300_000 }, () => time);
    const at = (ms: number, admitted = true) => {
      time = ms;
      memory.check(admitted);
      return resumed;
    };
    const hold = (progress: number) => memory.hold("run", progress, () => resumed++);
    return { memory, at, hold, set: (ms: number) => (time = ms) };
  }

  it("needs memory to stay normal for the whole time", () => {
    const f = held();
    f.hold(0);
    expect(f.at(0)).toBe(0);
    expect(f.at(29_000)).toBe(0);
    expect(f.at(29_500, false)).toBe(0);
    expect(f.at(31_000)).toBe(0);
    expect(f.at(60_999)).toBe(0);
    expect(f.at(61_000)).toBe(1);
    expect(f.memory.size).toBe(0);
  });

  it("lengthens while a review gets nowhere, and starts over once it does", () => {
    const f = held();
    let time = 0;
    const waited = (progress: number) => {
      f.set(time);
      f.hold(progress);
      const before = f.at(time);
      let seconds = 0;
      while (f.at(time + seconds * 1_000) === before) seconds++;
      time += seconds * 1_000 + 1_000;
      return seconds;
    };
    expect([0, 0, 0, 0, 0, 0].map(waited)).toEqual([30, 60, 120, 240, 300, 300]);
    expect(waited(2)).toBe(30);
  });
});
