import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResourceSample } from "../src/resources.ts";
import { isWorking, noticeKind, shortTitle, type Notice } from "../src/notices.ts";
import { createCollabServer, type CollabServerOptions } from "../src/server.ts";
import { SIMULATED, simulatedCritic, simulatedPort } from "../src/simulate.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const models = { codex: { model: "a", effort: "high" as const }, claude: { model: "b", effort: "high" as const } };

/** A server configured as the app configures it, recording what it tells the app. */
async function app(extra: Partial<CollabServerOptions> & { delayMs?: number; closeMs?: number } = {}) {
  const { delayMs = 0, closeMs = 0, ...options } = extra;
  const directory = mkdtempSync(join(tmpdir(), "quorum-events-"));
  const log = join(directory, "calls.jsonl");
  const activity: Array<[active: number, working: boolean]> = [];
  const notices: Notice[] = [];
  const server = createCollabServer({
    stateFile: join(directory, "collab.sqlite"),
    desktop: true,
    planningOnly: true,
    serialReviews: true,
    pauseOnUnknownPressure: true,
    memoryPressure: async () => "green",
    critic: simulatedCritic({ log, delayMs: 0 }),
    planning: { codexBinary: "/unused", portFactory: () => ({
      ...simulatedPort({ log, delayMs }),
      close: () => new Promise((done) => setTimeout(done, closeMs))
    }) },
    onActivity: (active, working) => activity.push([active, working]),
    onNotice: (notice) => notices.push(notice),
    ...options
  });
  const address = await server.listen(0);
  cleanups.push(async () => {
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const signIn = async () => {
    const reply = await fetch(address.url + "/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: address.url },
      body: JSON.stringify({ capability: server.sessions.launchCapability() })
    });
    return { Cookie: reply.headers.get("set-cookie")!.split(";")[0]! };
  };
  return { ...server, ...address, activity, notices, signIn };
}

/** An open event stream. `pause` stops reading it, as a stalled page would. */
async function listen(url: string, headers: Record<string, string>) {
  const events: Array<{ event: string; data: any }> = [];
  let ended = false;
  const response = await new Promise<import("node:http").IncomingMessage>((done, fail) =>
    get(url + "/api/events", { headers }, done).on("error", fail));
  let text = "";
  response.setEncoding("utf8");
  response.on("data", (chunk) => {
    text += chunk;
    for (let end; (end = text.indexOf("\n\n")) >= 0; text = text.slice(end + 2)) {
      const [, event, data] = text.slice(0, end).match(/^event: (.*)\ndata: (.*)$/)!;
      events.push({ event: event!, data: JSON.parse(data!) });
    }
  });
  response.on("close", () => (ended = true));
  cleanups.push(() => void response.destroy());
  return { events, response, of: (name: string) => events.filter((e) => e.event === name).map((e) => e.data), get ended() { return ended; } };
}
const settle = (ms = 150) => new Promise((done) => setTimeout(done, ms));

describe("what an open page is told", () => {
  it("gives the system state right after ready, and again only when it changes", async () => {
    let reading: ResourceSample["memoryPressure"] = "green";
    const server = await app({ memoryPressure: async () => reading, delayMs: 100, memoryHoldTiming: { settleMs: 1_000, maxMs: 1_000 } });
    const headers = await server.signIn();
    const page = await listen(server.url, headers);
    await expect.poll(() => page.events.length).toBe(2);
    expect(page.events.map((e) => e.event)).toEqual(["ready", "system"]);
    const shape = await (await fetch(server.url + "/api/system", { headers })).json();
    expect(page.events[1]!.data).toEqual(shape);

    // A whole review under normal memory changes nothing worth saying.
    const id = server.coordinator.createRun({ goal: "Calm", planningModels: models });
    await expect.poll(() => server.store.projection(id).completedAt, { timeout: 10_000 }).toBeTruthy();
    expect(page.of("system")).toHaveLength(1);

    reading = "red";
    const held = server.coordinator.createRun({ goal: "Short", planningModels: models });
    await expect.poll(() => page.of("system").at(-1)).toMatchObject({ degraded: true, admitHeavyWork: false, lastSample: { memoryPressure: "red" } });
    await settle(2_500);
    expect(page.of("system")).toHaveLength(2);
    reading = "green";
    await expect.poll(() => page.of("system").at(-1), { timeout: 10_000 }).toMatchObject({ degraded: false, reason: null });
    await expect.poll(() => server.store.projection(held).completedAt, { timeout: 10_000 }).toBeTruthy();
    expect(page.of("system")).toHaveLength(3);
  }, 40_000);

  it("ends the streams of a session that has been replaced", async () => {
    const server = await app();
    const old = await listen(server.url, await server.signIn());
    await expect.poll(() => old.events.length).toBe(2);
    server.sessions.revokeAll();
    await expect.poll(() => old.ended).toBe(true);
    const next = await listen(server.url, await server.signIn());
    const id = server.coordinator.createRun({ goal: "After renewal", planningModels: models });
    await expect.poll(() => next.of("projection").at(-1)?.completedAt, { timeout: 10_000 }).toBeTruthy();
    expect(old.of("projection")).toEqual([]);
    expect(next.of("projection").every((run) => run.runId === id)).toBe(true);
  }, 20_000);

  it("brings a page that stopped reading up to date when it reads again", async () => {
    const server = await app({ delayMs: 60 });
    const page = await listen(server.url, await server.signIn());
    await expect.poll(() => page.events.length).toBe(2);
    page.response.pause();
    // Large enough that a few versions fill every buffer on the way. What is
    // sent, and how little, is tested on the feed itself.
    const id = server.coordinator.createRun({ goal: "Long. " + "x".repeat(400_000), planningModels: models });
    await expect.poll(() => server.store.projection(id).completedAt, { timeout: 15_000 }).toBeTruthy();
    await settle();
    page.response.resume();
    await expect.poll(() => page.of("projection").at(-1)?.completedAt, { timeout: 10_000 }).toBeTruthy();
    expect(page.of("projection").at(-1).seq).toBe(server.store.projection(id).seq);
  }, 30_000);
});

describe("what the app is told", () => {
  it("counts a review from its first moment to its last, without polling", async () => {
    const server = await app({ delayMs: 20 });
    server.coordinator.createRun({ goal: "One", planningModels: models });
    const second = server.coordinator.createRun({ goal: "Two", planningModels: models });
    await expect.poll(() => server.activity, { timeout: 2_000 }).toEqual([[1, true]]);
    await expect.poll(() => server.store.projection(second).completedAt, { timeout: 10_000 }).toBeTruthy();
    await expect.poll(() => server.activity.at(-1)).toEqual([0, false]);
    expect(server.coordinator.activeCount()).toBe(0);
    // Handing the turn to a queued review is not a pause.
    expect(server.activity.slice(0, -1).every(([, working]) => working)).toBe(true);
  }, 20_000);

  it("does not call a review working while it is held for memory", async () => {
    let reading: ResourceSample["memoryPressure"] = "red";
    const server = await app({ memoryPressure: async () => reading, delayMs: 20, memoryHoldTiming: { settleMs: 1_500, maxMs: 1_500 } });
    const id = server.coordinator.createRun({ goal: "Held", planningModels: models });
    await expect.poll(() => server.activity.at(-1), { timeout: 5_000 }).toEqual([1, false]);
    await settle(1_200);
    expect(server.activity.at(-1)).toEqual([1, false]);
    const before = server.activity.length;
    reading = "green";
    await expect.poll(() => server.store.projection(id).completedAt, { timeout: 15_000 }).toBeTruthy();
    await expect.poll(() => server.activity.at(-1)).toEqual([0, false]);
    expect(server.activity.slice(before)).toEqual([[1, true], [0, false]]);
  }, 30_000);

  it("keeps going while memory is a little short, one call at a time", async () => {
    let running = 0, most = 0;
    const log = join(tmpdir(), `quorum-turns-${process.pid}.jsonl`);
    cleanups.push(() => rmSync(log, { force: true }));
    const port = simulatedPort({ log, delayMs: 20 });
    const planning = { codexBinary: "/unused", portFactory: () => ({
      ...port,
      async call(input: Parameters<typeof port.call>[0]) {
        most = Math.max(most, ++running);
        try { return await port.call(input); } finally { running--; }
      }
    }) };
    for (const [reading, atOnce] of [["yellow", 1], ["green", 2]] as const) {
      most = 0;
      const server = await app({ memoryPressure: async () => reading, planning });
      const id = server.coordinator.createRun({ goal: "Goes on", planningModels: models });
      await expect.poll(() => server.store.projection(id).completedAt, { timeout: 10_000 }).toBeTruthy();
      expect(server.activity).toEqual([[1, true], [0, false]]);
      expect(most).toBe(atOnce);
    }
  }, 30_000);

  it("continues a paused review by itself as soon as memory is no longer really low", async () => {
    let reading: ResourceSample["memoryPressure"] = "red";
    const server = await app({ memoryPressure: async () => reading, delayMs: 20, memoryHoldTiming: { settleMs: 1_500, maxMs: 1_500 } });
    const id = server.coordinator.createRun({ goal: "Continues", planningModels: models });
    await expect.poll(() => server.activity.at(-1), { timeout: 5_000 }).toEqual([1, false]);
    reading = "yellow";
    await expect.poll(() => server.store.projection(id).completedAt, { timeout: 15_000 }).toBeTruthy();
  }, 30_000);

  it("does not call a review working while Codex waits for an answer in its call", async () => {
    let answered: Promise<unknown> | undefined;
    const log = join(tmpdir(), `quorum-question-${process.pid}.jsonl`);
    cleanups.push(() => rmSync(log, { force: true }));
    const port = simulatedPort({ log, delayMs: 20 });
    const server = await app({ planning: { codexBinary: "/unused", portFactory: (runId) => ({
      ...port,
      async call(input) {
        if (input.role === "codex" && !answered) {
          answered = (server.coordinator as any).handleCodexServerRequest(runId, {
            method: "item/tool/requestUserInput", params: { questions: [{ id: "hours", question: "Hours?" }] }
          });
          await answered;
        }
        return port.call(input);
      }
    }) } });
    const id = server.coordinator.createRun({ goal: "Asks", planningModels: models });
    await expect.poll(() => server.activity.at(-1), { timeout: 5_000 }).toEqual([1, false]);
    await server.coordinator.decideAction(id, server.store.projection(id).actions[0]!.id, "Answer", "Two");
    await expect.poll(() => server.activity.at(-1)).toEqual([1, true]);
    await expect.poll(() => server.store.projection(id).completedAt, { timeout: 10_000 }).toBeTruthy();
    await expect.poll(() => server.activity.at(-1)).toEqual([0, false]);
  }, 30_000);

  it("calls it working while the other provider's call goes on beside a question", () => {
    const run = (codex: string, claude: string, actions: unknown[]) =>
      isWorking({ actions, workers: { codex: { state: codex }, claude: { state: claude } } } as never);
    expect(run("waiting_user_input", "working", [{}])).toBe(true);
    expect(run("waiting_user_input", "waiting_handoff", [{}])).toBe(false);
    // Between calls nobody is working, but the review is not waiting either.
    expect(run("waiting_handoff", "waiting_handoff", [])).toBe(true);
  });

  it("reports a review that finished, waits for an answer or stopped, once each", async () => {
    const server = await app();
    const goals = ["Plan the garden\nwith every detail", SIMULATED.question + " tone", SIMULATED.failure + " please"];
    const ids = goals.map((goal) => server.coordinator.createRun({ goal, planningModels: models }));
    await expect.poll(() => server.notices.length, { timeout: 15_000 }).toBe(3);
    expect(server.notices).toEqual([
      { runId: ids[0], kind: "finished", title: "Plan the garden" },
      { runId: ids[1], kind: "needs_input", title: "Ask me first: tone" },
      { runId: ids[2], kind: "stopped", title: "Fail this: please" }
    ]);
    // Answering is work, not news. Its result is.
    const card = server.store.projection(ids[1]!).actions[0]!;
    await server.coordinator.decideAction(ids[1]!, card.id, "Answer", "Short");
    await expect.poll(() => server.notices.length, { timeout: 10_000 }).toBe(4);
    expect(server.notices[3]).toMatchObject({ runId: ids[1], kind: "finished" });
  }, 30_000);

  it("reports a Deep review once, when its Gemini review is over", async () => {
    // The answer is saved well before the providers have closed.
    const server = await app({ closeMs: 100 });
    const source = server.coordinator.createRun({
      goal: "Deep", planningProfile: "deep", autoCouncil: { version: 1, effort: "high" }, planningModels: models
    });
    const council = () => server.store.listRunIds().find((id) => id !== source);
    await expect.poll(() => council() && server.store.projection(council()!).completedAt, { timeout: 15_000 }).toBeTruthy();
    await settle();
    expect(server.notices).toEqual([{ runId: council(), kind: "finished", title: "Deep" }]);
  }, 30_000);

  it("says nothing about a cancelled review, one held for memory, or quitting", async () => {
    let reading: ResourceSample["memoryPressure"] = "red";
    const server = await app({ memoryPressure: async () => reading, delayMs: 200 });
    const held = server.coordinator.createRun({ goal: "Held", planningModels: models });
    await expect.poll(() => server.store.projection(held).actions.length).toBe(1);
    await settle(300);
    await server.coordinator.cancelRun(held);
    reading = "green";
    server.coordinator.createRun({ goal: "Running", planningModels: models });
    await expect.poll(() => server.coordinator.activeCount()).toBe(1);
    await server.close();
    await settle();
    expect(server.notices).toEqual([]);
    cleanups.pop();
  }, 20_000);

  it("keeps the title short, on one line and free of secrets", () => {
    expect(shortTitle("  Pick   a\tname \nand more")).toBe("Pick a name");
    expect([...shortTitle("🌱".repeat(90))]).toHaveLength(60);
    expect(shortTitle("Use sk-ant-api03-" + "x".repeat(80))).toBe("Use [REDACTED]");
    const run = { completedAt: null, state: "waiting_user", actions: [], council: { paused: true } };
    expect(noticeKind(run as never)).toBe("stopped");
  });
});
