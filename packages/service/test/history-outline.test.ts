import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { councilStatus, outlineRun, type RunProjection } from "@collab/contracts";
import { createCollabServer } from "../src/server.ts";
import { SIMULATED, simulatedCritic, simulatedPort } from "../src/simulate.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const directory = mkdtempSync(join(tmpdir(), "quorum-outline-"));
  const log = join(directory, "calls.jsonl");
  const app = createCollabServer({
    memoryPressure: async () => "green",
    stateFile: join(directory, "collab.sqlite"),
    desktop: true,
    critic: simulatedCritic({ log, delayMs: 0 }),
    planning: { codexBinary: "/unused", portFactory: () => simulatedPort({ log, delayMs: 0 }) }
  });
  const { url } = await app.listen(0);
  cleanups.push(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const reply = await fetch(url + "/bootstrap", {
    method: "POST",
    headers: { Origin: url, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: app.sessions.launchCapability() })
  });
  const headers = { Cookie: reply.headers.get("set-cookie")!.split(";")[0]! };
  const get = async (path: string, signedIn = true) => {
    const response = await fetch(url + path, signedIn ? { headers } : {});
    return { status: response.status, body: (await response.json()) as any };
  };
  return { app, log, get, list: async () => (await get("/api/runs")).body as RunProjection[] };
}

/** A finished Deep review, the Council that followed it, and a review that waits for an answer. */
async function history() {
  const service = await start();
  const { app } = service;
  const brief = "Plan the first week.\nKeep every line of this brief.";
  const deep = app.coordinator.createRun({ goal: brief, planningProfile: "deep", autoCouncil: { version: 1, effort: "high" } });
  await vi.waitFor(() => {
    const runs = app.store.listRunIds().map((id) => app.store.projection(id));
    expect(runs.filter((run) => run.completedAt)).toHaveLength(2);
  }, { timeout: 10_000, interval: 10 });
  const council = app.store.listRunIds().find((id) => id !== deep)!;
  const waiting = app.coordinator.createRun({ goal: SIMULATED.question + " about length" });
  await vi.waitFor(() => expect(app.store.projection(waiting).actions).toHaveLength(1), { timeout: 10_000, interval: 10 });
  return { ...service, brief, deep, council, waiting };
}

describe("the list of reviews", () => {
  it("leaves out the text of finished reviews and nothing a list shows", async () => {
    const { list, get, brief, deep, council } = await history();
    const listed = new Map((await list()).map((run) => [run.runId, run]));
    for (const id of [deep, council]) {
      const short = listed.get(id)!;
      const full = (await get("/api/runs/" + id)).body as RunProjection;
      expect(full.outline).toBeUndefined();
      expect(full.planning!.documents.at(-1)!.body.length).toBeGreaterThan(0);
      expect(short.outline).toBe(true);
      expect(short.goal!.goal).toBe(brief);
      expect([short.seq, short.state, short.completedAt, short.actions]).toEqual([full.seq, full.state, full.completedAt, full.actions]);
      expect([short.goal!.workspace, short.goal!.projectName, short.goal!.createdAt, short.goal!.council, short.goal!.autoCouncil]).toEqual(
        [full.goal!.workspace, full.goal!.projectName, full.goal!.createdAt, full.goal!.council, full.goal!.autoCouncil]);
      expect(short.planning!.status).toBe(full.planning!.status);
      expect(short.planning!.documents.map((d) => [d.number, d.title, d.revision])).toEqual(
        full.planning!.documents.map((d) => [d.number, d.title, d.revision]));
      expect([short.planning!.steps, short.planning!.context, short.planning!.reviews]).toEqual([[], [], []]);
      expect(JSON.stringify(short)).not.toContain(full.planning!.documents.at(-1)!.body);
    }
    const [short, full] = [listed.get(council)!, (await get("/api/runs/" + council)).body as RunProjection];
    expect(councilStatus(short.council!)).toBe(councilStatus(full.council!));
    expect(short.council!.attempts).toEqual(full.council!.attempts);
    expect(JSON.stringify(short)).not.toContain(full.council!.packets.critique!.message.slice(0, 80));
    expect(JSON.stringify(short)).not.toContain(full.council!.findings![0]!.issue);
  });

  it("sends a review that is still open as it is", async () => {
    const { list, get, waiting } = await history();
    const listed = (await list()).find((run) => run.runId === waiting)!;
    expect(listed.outline).toBeUndefined();
    expect(listed).toEqual((await get("/api/runs/" + waiting)).body);
    expect(listed.actions).toHaveLength(1);
  });

  it("follows a review that finishes after it was listed", async () => {
    const { app, list, waiting } = await history();
    await list();
    await app.coordinator.cancelRun(waiting);
    await vi.waitFor(() => expect(app.store.projection(waiting).completedAt).toBeTruthy());
    const listed = (await list()).find((run) => run.runId === waiting)!;
    expect([listed.outline, listed.state, listed.actions]).toEqual([true, "cancelled", []]);
  });

  it("reads finished reviews from the history only once", async () => {
    const { app, list, waiting } = await history();
    const first = await list();
    const read = vi.spyOn(app.store, "projection");
    expect(await list()).toEqual(first);
    expect([...new Set(read.mock.calls.map(([id]) => id))]).toEqual([waiting]);
    // Whatever changes a review announces it, and then it is read again.
    app.publish(first.find((run) => run.outline)!.runId);
    read.mockClear();
    expect(await list()).toEqual(first);
    expect(new Set(read.mock.calls.map(([id]) => id)).size).toBe(2);
  });

  it("asks for a session, and says when a review does not exist", async () => {
    const { get, deep, log } = await history();
    const calls = readFileSync(log, "utf8");
    expect((await get("/api/runs/" + deep, false)).status).toBe(403);
    expect(await get("/api/runs/run_0000")).toEqual({ status: 404, body: { error: "RUN_NOT_FOUND" } });
    expect(readFileSync(log, "utf8")).toBe(calls);
  });

  it("does not change the review it was made from", async () => {
    const { app, council } = await history();
    const run = app.store.projection(council);
    const before = structuredClone(run);
    outlineRun(run);
    expect(run).toEqual(before);
  });
});
