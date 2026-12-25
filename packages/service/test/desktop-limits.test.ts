import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CriticPort, RunProjection } from "@collab/contracts";
import { parseKernelPressureLevel, ResourceGovernor, worstPressure, type ResourceSample } from "../src/resources.ts";
import { createCollabServer, type CollabServerOptions } from "../src/server.ts";
import { simulatedCritic, simulatedPort } from "../src/simulate.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const models = { codex: { model: "a", effort: "high" as const }, claude: { model: "b", effort: "high" as const } };

/** A server configured as the app configures it, with counted providers. */
function app(extra: Partial<CollabServerOptions> & { delayMs?: number; route?: string; directory?: string } = {}) {
  const { delayMs = 0, route, directory: given, ...options } = extra;
  const directory = given ?? mkdtempSync(join(tmpdir(), "quorum-limits-"));
  const log = join(directory, "calls.jsonl");
  const gemini: string[] = [];
  const simulated = simulatedCritic({ log, delayMs: 0 });
  const critic = new Proxy(simulated, {
    get(target, name: keyof CriticPort) {
      return (...args: unknown[]) => {
        gemini.push(name);
        return (target[name] as (...a: unknown[]) => unknown)(...args);
      };
    }
  });
  const server = createCollabServer({
    stateFile: join(directory, "collab.sqlite"),
    desktop: true,
    planningOnly: true,
    serialReviews: true,
    pauseOnUnknownPressure: true,
    memoryPressure: async () => "green",
    uiStateFile: join(directory, "ui", "state.json"),
    critic,
    planning: {
      codexBinary: "/unused",
      portFactory: () => {
        const port = simulatedPort({ log, delayMs });
        if (!route) return port;
        return {
          ...port,
          async preflight() {
            const result = await port.preflight();
            result.codex.billing.route = route as "subscription_allowance";
            return result;
          }
        };
      }
    },
    ...options
  });
  let closed = false;
  const close = async () => {
    if (!closed) await server.close();
    closed = true;
  };
  cleanups.push(async () => {
    await close();
    if (!given) rmSync(directory, { recursive: true, force: true });
  });
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { runId: string; key: string; role: string })
      : [];
  return { ...server, close, directory, calls, gemini };
}

const done = (server: ReturnType<typeof app>, id: string) =>
  expect.poll(() => server.store.projection(id).completedAt, { timeout: 15_000 }).toBeTruthy();
const councilOf = (server: ReturnType<typeof app>, source: string) =>
  server.store.listRunIds().find((run) => server.store.projection(run).goal?.council?.runId === source);

describe("subscription limits", () => {
  it("makes exactly seven primary calls and no Gemini call for a Standard review", async () => {
    const server = app();
    const id = server.coordinator.createRun({ goal: "Plan", planningModels: models });
    await done(server, id);
    expect(server.calls()).toHaveLength(7);
    expect(server.gemini).toEqual([]);
  });

  it("does not involve Gemini in a Deep review with it switched off", async () => {
    const server = app();
    const id = server.coordinator.createRun({ goal: "Plan", planningProfile: "deep", planningModels: models });
    await done(server, id);
    expect(server.gemini).toEqual([]);
    expect(councilOf(server, id)).toBeUndefined();
  });

  it("completes an enabled Deep review with its Council inside the call allowance", async () => {
    const server = app();
    const id = server.coordinator.createRun({
      goal: "Plan", planningProfile: "deep", autoCouncil: { version: 1, effort: "high" }, planningModels: models
    });
    await done(server, id);
    await expect.poll(() => councilOf(server, id), { timeout: 15_000 }).toBeTruthy();
    const council = councilOf(server, id)!;
    await done(server, council);
    const projection = server.store.projection(council);
    expect(projection.council!.attempts.length).toBeGreaterThan(0);
    expect(projection.council!.attempts.length).toBeLessThanOrEqual(9);
    expect(server.gemini.filter((name) => name === "call")).toHaveLength(2);
    expect(server.gemini.filter((name) => name === "synthetic").length).toBeLessThanOrEqual(1);
  }, 30_000);

  it("refuses credits before any provider call", async () => {
    const server = app({ route: "existing_credits" });
    const id = server.coordinator.createRun({ goal: "Plan", planningModels: models });
    await expect.poll(() => server.store.projection(id).actions.length).toBeGreaterThan(0);
    expect(server.calls()).toHaveLength(0);
  });

  it("refuses execution runs, the adviser and other billing routes outright", async () => {
    const server = app();
    expect(() =>
      server.coordinator.createRun({ goal: "Build it", workflow: "execution", workspace: server.directory })
    ).toThrow("READ_ONLY_PLANNING_ONLY");
    expect(() =>
      server.coordinator.createRun({ goal: "Plan", advisor: { enabled: true } })
    ).toThrow("ADVISER_OUTSIDE_PLANNING_PATH");
    expect(() => server.coordinator.requestAdvisor("run_x")).toThrow("READ_ONLY_PLANNING_ONLY");
    expect(server.store.listRunIds()).toHaveLength(0);
  });

  it("shows saved execution runs without letting them continue", async () => {
    const full = app({ planningOnly: false, serialReviews: false });
    const id = full.coordinator.createRun(
      { goal: "Build it", workflow: "execution", mode: "preflight_only", workspace: full.directory },
      true
    );
    full.store.append({
      runId: id, actor: "system", type: "needs_input", idempotencyKey: "card",
      payload: { card: { id: "card_1", kind: "needs_input", title: "t", body: "b", actions: ["Retry collaboration", "Cancel"] } }
    });
    await full.close();
    const server = app({ directory: full.directory });
    expect(server.store.projection(id).goal?.goal).toBe("Build it");
    await expect(server.coordinator.decideAction(id, "card_1", "Retry collaboration")).rejects.toThrow("READ_ONLY_HISTORY");
    expect(() => server.coordinator.retryRealPreflight(id)).toThrow("READ_ONLY_HISTORY");
    await server.coordinator.decideAction(id, "card_1", "Cancel");
    expect(server.store.projection(id).completedAt).toBeTruthy();
    expect(server.calls()).toHaveLength(0);
  });
});

describe("one review at a time", () => {
  it("queues the next review, keeping a Deep review and its Council together", async () => {
    const server = app({ delayMs: 40 });
    const first = server.coordinator.createRun({
      goal: "First", planningProfile: "deep", autoCouncil: { version: 1, effort: "high" }, planningModels: models
    });
    const second = server.coordinator.createRun({ goal: "Second", planningModels: models });
    await expect.poll(() => server.calls().length).toBeGreaterThan(0);
    expect(server.calls().every((call) => call.runId === first)).toBe(true);
    expect(server.store.projection(second).budgets.provider.codex.consumed).toBe(0);
    await done(server, second);
    const council = councilOf(server, first)!;
    // Gemini's own log lines carry no run.
    const reviewed = server.calls().filter((call) => call.runId).map((call) => call.runId);
    const order = [...new Set(reviewed)];
    expect(order).toEqual([first, council, second]);
    // No review resumed after another had started.
    const seen = reviewed.map((run) => order.indexOf(run));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  }, 30_000);

  it("says in the reply that a new review is waiting", async () => {
    const server = app({ delayMs: 60 });
    const address = await server.listen(0);
    const boot = await fetch(address.url + "/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: address.url },
      body: JSON.stringify({ capability: server.sessions.launchCapability() })
    });
    const headers = {
      Cookie: boot.headers.get("set-cookie")!.split(";")[0]!,
      Origin: address.url,
      "X-Collab-CSRF": ((await boot.json()) as { csrf: string }).csrf,
      "Content-Type": "application/json"
    };
    const create = async (goal: string) =>
      (await (await fetch(address.url + "/api/runs", { method: "POST", headers, body: JSON.stringify({ goal, planningModels: models }) })).json()) as RunProjection;
    expect((await create("First")).queued).toBeUndefined();
    expect((await create("Second")).queued).toBe(true);
  });

  it("never calls a provider for a review cancelled while waiting", async () => {
    const server = app({ delayMs: 60 });
    const first = server.coordinator.createRun({ goal: "First", planningModels: models });
    const second = server.coordinator.createRun({ goal: "Second", planningModels: models });
    await expect.poll(() => server.calls().length).toBeGreaterThan(0);
    await server.coordinator.cancelRun(second);
    await done(server, first);
    await new Promise((settle) => setTimeout(settle, 200));
    expect(server.calls().filter((call) => call.runId === second)).toHaveLength(0);
    expect(server.store.projection(second).state).toBe("cancelled");
  });

  it("does not start waiting reviews while shutting down", async () => {
    const server = app({ delayMs: 60 });
    server.coordinator.createRun({ goal: "First", planningModels: models });
    const second = server.coordinator.createRun({ goal: "Second", planningModels: models });
    await expect.poll(() => server.calls().length).toBeGreaterThan(0);
    await server.close();
    expect(server.calls().filter((call) => call.runId === second)).toHaveLength(0);
  });
});

describe("memory pressure", () => {
  it("holds reviews while pressure is unreadable, then resumes on Retry", async () => {
    let reading: ResourceSample["memoryPressure"] = "unknown";
    let reads = 0;
    const server = app({ memoryPressure: async () => (reads++, reading) });
    const id = server.coordinator.createRun({ goal: "Plan", planningModels: models });
    await expect.poll(() => server.store.projection(id).actions[0]?.title, { timeout: 10_000 })
      .toBe("Planning paused for system resources");
    expect(server.store.projection(id).actions[0]!.body).toContain("unknown");
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(server.calls()).toHaveLength(0);
    reading = "green";
    await server.coordinator.decideAction(id, server.store.projection(id).actions[0]!.id, "Retry collaboration");
    await done(server, id);
    expect(server.calls()).toHaveLength(7);
  }, 30_000);

  it("continues by itself once memory has stayed normal", async () => {
    let reading: ResourceSample["memoryPressure"] = "unknown";
    const server = app({ memoryPressure: async () => reading, memoryHoldTiming: { settleMs: 1_000, maxMs: 1_000 } });
    const id = server.coordinator.createRun({ goal: "Plan", planningModels: models });
    await expect.poll(() => server.store.projection(id).actions[0]?.title, { timeout: 10_000 })
      .toBe("Planning paused for system resources");
    expect(server.coordinator.activeCount()).toBe(1);
    reading = "green";
    // The real sampler notices within five seconds; nobody presses anything.
    await done(server, id);
    expect(server.calls()).toHaveLength(7);
    expect(server.coordinator.activeCount()).toBe(0);
  }, 30_000);

  it("takes the more cautious reading and pauses on unknown only when asked", () => {
    expect(parseKernelPressureLevel("4\n")).toBe("red");
    expect(parseKernelPressureLevel("")).toBe("unknown");
    expect(worstPressure("green", "yellow")).toBe("yellow");
    expect(worstPressure("unknown", "green")).toBe("green");
    expect(worstPressure("unknown", "unknown")).toBe("unknown");
    const sample = { rssBytes: 1, eventLoopLagMs: 0, memoryPressure: "unknown" as const };
    expect(new ResourceGovernor().sample(sample).admitHeavyWork).toBe(true);
    expect(new ResourceGovernor({ pauseOnUnknown: true }).sample(sample).admitHeavyWork).toBe(false);
  });
});

describe("window state", () => {
  it("keeps the unsent draft in a private file, without pasted secrets", async () => {
    const server = app();
    const address = await server.listen(0);
    const origin = address.url;
    const boot = await fetch(origin + "/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ capability: server.sessions.launchCapability() })
    });
    const { csrf } = (await boot.json()) as { csrf: string };
    const headers = { Cookie: boot.headers.get("set-cookie")!.split(";")[0]!, Origin: origin, "Content-Type": "application/json" };
    const draft = JSON.stringify({ goal: "Use sk-ant-api03-" + "x".repeat(80), theme: "dark" });
    const refused = await fetch(origin + "/api/ui-state", { method: "POST", headers, body: draft });
    expect(refused.status).toBe(403);
    const saved = await fetch(origin + "/api/ui-state", { method: "POST", headers: { ...headers, "X-Collab-CSRF": csrf }, body: draft });
    expect(saved.status).toBe(200);
    const file = readFileSync(join(server.directory, "ui", "state.json"), "utf8");
    expect(file).not.toContain("x".repeat(80));
    const read = (await (await fetch(origin + "/api/ui-state", { headers })).json()) as RunProjection & { theme: string };
    expect(read.theme).toBe("dark");
  });
});
