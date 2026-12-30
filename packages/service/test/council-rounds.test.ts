import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  COUNCIL_ROUNDS,
  councilBudget,
  councilStatus,
  councilSummary,
  effectivePlanning,
  isAutoCouncil,
  openPoints,
  outlineRun,
  stoppedOnRepeat,
  withdrawnPoints,
  type CouncilPreview,
  type CriticPort,
  type Finding
} from "@collab/contracts";
import { EventStore, councilOrigin, councilPacket, criticReply } from "@collab/kernel";
import { Coordinator } from "../src/coordinator.ts";
import type { PlanningCall } from "../src/planning-runner.ts";
import { changedBody, councilFixture, criticText, fakeCritic, finding, originalBody, type Scenario } from "./council-fixture.ts";

const point = (id: string, change: Partial<Finding> = {}): Finding => ({ ...finding, id, ...change });
const all = (packet: CouncilPreview, verdict: string, reason = "Because of the text.") =>
  JSON.parse(packet.message.split("\n").at(-1)!).findings.map(({ id }: Finding) => ({ id, verdict, reason }));
const says = (verdicts: object[], concerns: Finding[] = []) => ({ verdicts, concerns });

interface Setup extends Scenario {
  rounds?: number | null;
  critique?: Finding[];
  /** What Gemini answers to its first, second and third check. */
  check?: (packet: CouncilPreview, round: number) => object;
  critic?: (port: CriticPort) => CriticPort;
}
async function setup({ rounds = COUNCIL_ROUNDS, critique = [finding], check, critic, ...scenario }: Setup = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duet-rounds-")));
  const calls: PlanningCall[] = [];
  const sent: CouncilPreview[] = [];
  const port = fakeCritic([]);
  port.call = async (packet) => {
    sent.push(packet);
    const reply = packet.phase === "critique" ? { findings: critique } : check!(packet, sent.length - 1);
    return { output: criticText(packet, reply), identity: { model: packet.model, effort: packet.effort } };
  };
  // Every correction differs from the one before, as a real one has to.
  const alter: Scenario["alter"] = (input, output) => {
    if (input.key === "reconcile" && output.document)
      output.document.body = `${changedBody} Correction ${calls.filter((c) => c.key === "reconcile").length}.`;
    scenario.alter?.(input, output);
  };
  const file = join(root, "test.sqlite");
  const options = {
    codexBinary: "/unused",
    critic: critic?.(port) ?? port,
    planning: { portFactory: () => councilFixture(calls, { ...scenario, alter }) }
  };
  let store = new EventStore(file);
  let coordinator = new Coordinator(store, options);
  onTestFinished(async () => {
    await coordinator.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const source = coordinator.createRun({
    goal: "Check the task",
    workspace: root,
    planningProfile: "deep",
    autoCouncil: { version: 1, effort: "high", ...(rounds ? { rounds } : {}) }
  });
  await vi.waitFor(() => expect(store.projection(source).state).toBe("completed_consensus"));
  const id = councilOrigin(store.projection(source), "fixture").goal.runId;
  const current = () => store.projection(id);
  const wait = () =>
    vi.waitFor(() => expect(["waiting_user", "completed_consensus", "failed", "cancelled"]).toContain(current().state),
      { timeout: 5000, interval: 10 });
  return {
    id, source, calls, sent, current, wait,
    council: () => current().council!,
    keys: () => calls.map((c) => c.key),
    answer: () => effectivePlanning(current())!.documents[0]!,
    task: (index: number) => JSON.parse(calls[index]!.prompt.split("\n\n").at(-1)!),
    get store() { return store; },
    get coordinator() { return coordinator; },
    async restart() {
      await coordinator.shutdown();
      store.close();
      store = new EventStore(file);
      coordinator = new Coordinator(store, options);
    }
  };
}
const round = ["respond:codex", "respond:claude", "reconcile", "confirm:codex", "confirm:claude"];

it("stops as soon as all three agree", async () => {
  const f = await setup({ check: (packet) => says(all(packet, "addressed")) });
  await f.wait();
  expect(f.keys()).toEqual(round);
  expect(f.sent).toHaveLength(2);
  expect(withdrawnPoints(f.council())).toEqual([]);
  expect(f.council().earlier).toBeUndefined();
  expect(councilStatus(f.council())).toBe("Gemini marked all addressed");
  expect(f.current().state).toBe("completed_consensus");
});

it("asks to keep what was decided for an absent person marked, only where the plan has it", async () => {
  const kept = "starting with exactly those words";
  const check = (packet: CouncilPreview) => says(all(packet, "addressed"));
  const f = await setup({ check, assumptions: ["Decided for you: Hire professional movers.", "The calendar is 2027."] });
  await f.wait();
  expect(f.calls.map((c) => c.prompt.includes(kept))).toEqual([false, false, true, false, false]);
  const plain = await setup({ check });
  await plain.wait();
  expect(plain.calls.some((c) => c.prompt.includes(kept))).toBe(false);
});

it("goes around again until Gemini accepts the correction", async () => {
  const f = await setup({
    check: (packet, n) => says(all(packet, n === 1 ? "disputed" : "addressed", "The password is still untested."))
  });
  await f.wait();
  expect(f.keys()).toEqual([...round, ...round]);
  expect(f.sent.map((p) => p.phase)).toEqual(["critique", "final", "final"]);
  expect(f.answer()).toMatchObject({ number: 3, body: `${changedBody} Correction 2.` });
  expect(councilStatus(f.council())).toBe("Gemini marked all addressed after 2 rounds");
  expect(openPoints(f.council())).toEqual([]);
  // The second round starts from the first correction and knows why it fell short.
  const task = f.task(5);
  expect(task.answer.body).toBe(`${changedBody} Correction 1.`);
  expect(task.findings).toEqual([{ ...finding, followUp: "The password is still untested.\nThe password is still untested." }]);
  expect(task.earlierRounds).toEqual([{ decisions: f.council().earlier![0]!.outcome!.rows, refusals: [] }]);
  expect(f.calls[5]!.prompt).toContain("Do not agree only to end the discussion");
  expect(f.calls[0]!.prompt).not.toContain("earlierRounds");
  expect(f.calls[5]!.sessionTitle).toBe("Council · round 2 · respond:codex");
  // Gemini judges the new text in a fresh session, without names or internal debate.
  expect(f.sent[2]!.message).toContain("Correction 2.");
  expect(f.sent[2]!.message).toContain("Judge only the answer as it stands now");
  expect(f.sent[1]!.message).not.toContain("Judge only the answer as it stands now");
  expect(f.sent[2]!.message).not.toMatch(/codex|claude|refusals|earlierRounds/i);
  // Nor is it told that both agreed, or how many rounds there are.
  for (const { message } of f.sent) expect(message).not.toMatch(/confirmed|last agreed|round/i);
});

it("ends after the last round if Gemini never agrees, and says what is left", async () => {
  const f = await setup({ check: (packet) => says(all(packet, "disputed", "I still see the defect.")) });
  await f.wait();
  expect(f.keys()).toEqual([...round, ...round]);
  expect(f.sent).toHaveLength(1 + COUNCIL_ROUNDS);
  // The version both approved last is the answer, and the disagreement stays visible.
  expect(f.current()).toMatchObject({ state: "completed_consensus" });
  expect(f.answer()).toMatchObject({ number: 3, body: `${changedBody} Correction 2.` });
  expect(councilStatus(f.council())).toBe("Gemini left 1 open after 2 rounds");
  expect(openPoints(f.council())).toEqual([{ id: "F1", severity: "material", verdict: "disputed", reason: "I still see the defect.", newReason: "I still see the defect." }]);
  expect(stoppedOnRepeat(f.council())).toBe(false);
  expect(f.council().attempts).toHaveLength(13);
  expect(councilStatus(outlineRun(f.current()).council!)).toBe(councilStatus(f.council()));
  const summary = councilSummary(f.current());
  expect(summary).toContain("13 of 15 calls");
  expect(summary.match(/^Round \d$/gm)).toEqual(["Round 1", "Round 2"]);
  // Nothing goes on by itself afterwards, not even after a restart.
  const before = [f.calls.length, f.sent.length];
  await f.restart();
  await new Promise((done) => setTimeout(done, 100));
  expect([f.calls.length, f.sent.length]).toEqual(before);
  expect(f.store.verifyHashChain(f.id).ok).toBe(true);
});

it("does not start a round for minor points alone", async () => {
  const minor = point("F2", { severity: "minor", issue: "A small slip" });
  const f = await setup({
    critique: [finding, minor],
    check: () => says([
      { id: "F1", verdict: "addressed", reason: "Fixed." }, { id: "F2", verdict: "disputed", reason: "Still there." }
    ], [point("N1", { severity: "minor" })])
  });
  await f.wait();
  expect(f.keys()).toEqual(round);
  // They were asked about the minor one all the same.
  expect(f.council().outcome!.rows.map((r) => r.id)).toEqual(["F1", "F2"]);
  expect(councilStatus(f.council())).toBe("Gemini left 2 minor");
});

it("takes up new concerns under numbers of their own", async () => {
  const f = await setup({
    critique: [finding, point("F2")],
    check: (packet, n) => n === 1
      ? says([{ id: "F1", verdict: "addressed", reason: "Fixed." }, { id: "F2", verdict: "uncertain", reason: "Not shown." }],
          [point("N1", { issue: "A new race" }), point("N2", { severity: "minor", issue: "A typo" })])
      : says(all(packet, "addressed"), [point("N1", { issue: "Another race" })])
  });
  await f.wait();
  const rounds = [...f.council().earlier!, f.council()];
  expect(rounds.map((r) => r.findings!.map((x) => [x.id, x.issue]))).toEqual([
    [["F1", finding.issue], ["F2", finding.issue]],
    [["F2", finding.issue], ["F3", "A new race"], ["F4", "A typo"]]
  ]);
  expect(openPoints(f.council()).map((p) => [p.id, p.verdict, p.reason])).toEqual([["N1", "new", "Another race"]]);
  expect(councilStatus(f.council())).toBe("Gemini left 1 open after 2 rounds");
});

it("tries again when Codex and Claude do not agree on the response", async () => {
  const f = await setup({
    check: (packet) => says(all(packet, "addressed")),
    alter: (input, output) => {
      if (input.key !== "confirm:claude" || input.prompt.includes("earlierRounds")) return;
      Object.assign(output, { confirmed: false, verdict: "disagreement", rationale: "The fix misses restarts." });
    }
  });
  await f.wait();
  expect(f.keys()).toEqual([...round, ...round]);
  // Gemini is only asked about a version both approved.
  expect(f.sent).toHaveLength(2);
  expect(f.task(5).answer.body).toBe(originalBody);
  expect(f.task(5).earlierRounds[0].refusals).toEqual([{ rationale: "The fix misses restarts.", objections: [] }]);
  expect(f.answer()).toMatchObject({ number: 2, body: `${changedBody} Correction 2.` });
  expect(councilStatus(f.council())).toBe("Gemini marked all addressed after 2 rounds");
});

it("keeps the last version both approved when a later round ends in a refusal", async () => {
  const f = await setup({
    check: (packet) => says(all(packet, "disputed", "Not yet.")),
    alter: (input, output) => {
      if (input.key === "confirm:claude" && input.prompt.includes("earlierRounds"))
        Object.assign(output, { confirmed: false, verdict: "disagreement" });
    }
  });
  await f.wait();
  expect(f.keys()).toHaveLength(10);
  expect(f.sent).toHaveLength(2);
  expect(f.current().state).toBe("failed");
  expect(f.answer()).toMatchObject({ number: 2, body: `${changedBody} Correction 1.` });
  expect(councilStatus(f.council())).toBe("The reviewers did not agree. The last agreed answer stands.");
  expect(openPoints(f.council()).map((p) => [p.id, p.reason])).toEqual([["F1", "Not yet."]]);
  expect(openPoints(outlineRun(f.current()).council!)).toHaveLength(1);
});

it("lets both reject a point each round, and Gemini concede", async () => {
  const f = await setup({ reject: true, check: (packet, n) => says(all(packet, n < 2 ? "disputed" : "addressed", `Reason ${n}.`)) });
  await f.wait();
  expect(f.keys()).toEqual(["respond:codex", "respond:claude", "respond:codex", "respond:claude"]);
  expect(f.answer()).toMatchObject({ number: 1, body: originalBody });
  expect(councilStatus(f.council())).toBe("Gemini marked all addressed after 2 rounds");
  // It gave the point up, which is not the same as a correction.
  expect(withdrawnPoints(f.council())).toEqual([{ id: "F1", reason: "Reason 2." }]);
});

const again = (packet: CouncilPreview) => all(packet, "disputed", "I still see it.").map((v: object) => ({ ...v, newReason: "" }));

it("stops when Gemini only repeats a point both rejected", async () => {
  const f = await setup({ reject: true, check: (packet) => says(again(packet)) });
  await f.wait();
  expect(f.keys()).toEqual(["respond:codex", "respond:claude"]);
  expect(f.sent).toHaveLength(2);
  expect(f.current().state).toBe("completed_consensus");
  // It ends in disagreement, not as if Gemini had been convinced.
  expect(openPoints(f.council())).toEqual([
    { id: "F1", severity: "material", verdict: "disputed", reason: "I still see it.", repeated: true }
  ]);
  expect(withdrawnPoints(f.council())).toEqual([]);
  expect(councilStatus(f.council())).toBe("Gemini left 1 open");
  expect(stoppedOnRepeat(f.council())).toBe(true);
  expect(stoppedOnRepeat(outlineRun(f.current()).council!)).toBe(true);
  expect(councilSummary(f.current())).toContain("Gemini repeated its objection without a new reason");
  // It is asked what is new, but not told what its answer leads to.
  expect(f.sent[1]!.message).toContain("Put in newReason only what they do not say yet");
  expect(f.sent[1]!.message).not.toMatch(/another round|review ends|stops/i);
  await f.restart();
  await new Promise((done) => setTimeout(done, 100));
  expect([f.calls.length, f.sent.length]).toEqual([2, 2]);
  expect(f.store.verifyHashChain(f.id).ok).toBe(true);
});

it("stops when Gemini cannot say what a correction still misses", async () => {
  const f = await setup({ check: (packet) => says(again(packet)) });
  await f.wait();
  expect(f.keys()).toEqual(round);
  expect(f.answer()).toMatchObject({ number: 2, body: `${changedBody} Correction 1.` });
  expect(stoppedOnRepeat(f.council())).toBe(true);
});

it("goes on while Codex and Claude are split, whoever repeats", async () => {
  const f = await setup({ unchanged: true, check: (packet) => says(again(packet)) });
  await f.wait();
  expect(f.council().earlier![0]!.outcome!.rows.map((r) => r.decision)).toEqual(["unresolved"]);
  expect(f.sent).toHaveLength(3);
  expect(openPoints(f.council())[0]).not.toHaveProperty("repeated");
});

it("goes on for one point with something new, and takes the repeated one along", async () => {
  const f = await setup({
    reject: true, critique: [finding, point("F2")],
    check: (packet) => says([
      { id: "F1", verdict: "disputed", reason: "Same.", newReason: "" },
      { id: "F2", verdict: "uncertain", reason: "Open.", newReason: "The reply overlooks a power cut." }
    ])
  });
  await f.wait();
  expect(f.sent).toHaveLength(3);
  expect(f.task(2).findings.map((x: Finding) => x.followUp)).toEqual(["Same.", "Open.\nThe reply overlooks a power cut."]);
  // After the last round there was none left to save.
  expect(stoppedOnRepeat(f.council())).toBe(false);
});

it("goes on for a new serious concern, but not for a minor one, beside a repeat", async () => {
  for (const [severity, checks] of [["material", 3], ["minor", 2]] as const) {
    const f = await setup({ reject: true, check: (packet) => says(again(packet), [point("N1", { severity })]) });
    await f.wait();
    expect(f.sent).toHaveLength(checks);
  }
});

it("takes a verdict from before new reasons were asked for as worth a round", async () => {
  const f = await setup({ reject: true, check: (packet) => says(again(packet)) });
  await f.wait();
  const run = structuredClone(f.current());
  const current = run.council!.packets.final!;
  const verdict = { id: "F1", verdict: "disputed", reason: "Still there." };
  const reply = (packet: CouncilPreview, row: object) => JSON.stringify({ version: 1, phase: "final", reference: packet.reference, ...says([row]) });
  const older = councilPacket(run, "final", current, current.readiness, 3);
  expect(older.message).not.toContain("newReason");
  expect(criticReply(reply(older, verdict), older, ["F1"])).toMatchObject({ verdicts: [verdict] });
  expect(() => criticReply(reply(older, { ...verdict, newReason: "" }), older, ["F1"])).toThrow();
  expect(() => criticReply(reply(current, verdict), current, ["F1"])).toThrow();
  for (const newReason of [" ", null, 1, "x".repeat(2001)])
    expect(() => criticReply(reply(current, { ...verdict, newReason }), current, ["F1"])).toThrow();
  delete run.council!.final!.verdicts[0]!.newReason;
  expect(openPoints(run.council!)[0]).not.toHaveProperty("repeated");
});

it("keeps one repair for each reviewer over all rounds", async () => {
  let broken = 0;
  const f = await setup({
    check: (packet) => says(all(packet, "disputed")),
    // Once in the first round, then again in the second.
    alter: (input, output) => {
      if (input.key === "respond:claude" && broken++ !== 1) delete output.rows;
    }
  });
  await f.wait();
  expect(f.council().attempts.filter((a) => a.status !== "ok").map((a) => a.stage)).toEqual(["respond:claude", "respond:claude"]);
  expect(f.current().state).toBe("failed");
  expect(f.answer().number).toBe(2);
  // The repair was announced as one; the first try of a later round is not.
  const claude = f.calls.filter((c) => c.key === "respond:claude").map((c) => c.prompt.includes("only recovery"));
  expect(claude).toEqual([false, true, false]);
});

it("continues a paused review in the round it was in, without repeating a call", async () => {
  let admit = true;
  const f = await setup({
    check: (packet, n) => says(all(packet, n === 1 ? "disputed" : "addressed")),
    before: async (input) => {
      if (input.key === "reconcile" && input.prompt.includes("earlierRounds") && admit) {
        admit = false;
        // The service goes away while Codex is answering.
        await new Promise((_, reject) => input.signal!.addEventListener("abort", () => reject(new Error("gone")), { once: true }));
      }
    }
  });
  await vi.waitFor(() => expect(admit).toBe(false), { timeout: 5000 });
  await f.restart();
  await vi.waitFor(() => expect(f.council().stage).toBe("recover"));
  expect(f.council().earlier).toHaveLength(1);
  const before = f.calls.length;
  await new Promise((done) => setTimeout(done, 100));
  expect(f.calls).toHaveLength(before);
  f.coordinator.council.authorize(f.id, f.current().seq);
  await vi.waitFor(() => expect(f.current().completedAt).toBeTruthy(), { timeout: 5000 });
  expect(f.keys()).toEqual([...round, "respond:codex", "respond:claude", "reconcile", "reconcile", "confirm:codex", "confirm:claude"]);
  expect(f.sent).toHaveLength(3);
  expect(councilStatus(f.council())).toBe("Gemini marked all addressed after 2 rounds");
});

it("can be cancelled between rounds, and keeps what was agreed", async () => {
  const f = await setup({
    check: (packet) => says(all(packet, "disputed")),
    before: async (input) => {
      if (input.prompt.includes("earlierRounds"))
        await new Promise((_, reject) => input.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    }
  });
  await vi.waitFor(() => expect(f.council()?.earlier).toHaveLength(1), { timeout: 5000 });
  await vi.waitFor(() => expect(f.calls).toHaveLength(6));
  expect(councilStatus(f.council())).toBe("Round 2 of 2 · Codex is reviewing Gemini’s findings");
  await f.coordinator.cancelRun(f.id);
  expect(f.current().state).toBe("cancelled");
  expect(f.answer().body).toBe(`${changedBody} Correction 1.`);
  await new Promise((done) => setTimeout(done, 100));
  expect(f.calls).toHaveLength(6);
});

it("starts no round there is no time for", async () => {
  const real = Date.now;
  let ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const f = await setup({
    check: (packet) => says(all(packet, "disputed")),
    // Seven answers of almost ten minutes' worth use up the hour in the first round.
    before: async () => { ahead += 355_000; },
    critic: (port) => ({ ...port, call: async (...args) => { ahead += 355_000; return port.call(...args); } })
  });
  await f.wait();
  expect(f.council().usedMs).toBeGreaterThan(55 * 60_000);
  expect(f.council().attempts.length).toBeLessThan(13);
  expect(f.answer().number).toBeGreaterThan(1);
});

it("reads a review without the setting as the single round it was", async () => {
  const minor = point("F2", { severity: "minor" });
  const f = await setup({
    rounds: null, critique: [finding, minor], check: (packet) => says(all(packet, "disputed"), [point("N1")])
  });
  await f.wait();
  expect(f.keys()).toEqual(round);
  expect(f.council()).not.toHaveProperty("rounds");
  expect(f.council()).not.toHaveProperty("earlier");
  expect(f.current().goal!.usefulWorkBudget).toEqual({ perMaterialChallenge: 0, perProvider: 4, combined: 9 });
  expect(f.task(0).materialFindings.map((x: Finding) => x.id)).toEqual(["F1"]);
  expect(councilStatus(f.council())).toBe("Gemini left 3 open");
});

it("accepts only a sensible number of rounds", () => {
  const settings = { version: 1, effort: "high" };
  for (const rounds of [1, COUNCIL_ROUNDS]) expect(isAutoCouncil({ ...settings, rounds })).toBe(true);
  expect(isAutoCouncil(settings)).toBe(true);
  for (const rounds of [0, -1, 1.5, COUNCIL_ROUNDS + 1, "3", null, undefined]) expect(isAutoCouncil({ ...settings, rounds })).toBe(false);
  expect(isAutoCouncil({ ...settings, other: 1 })).toBe(false);
  expect(councilBudget()).toEqual({ gemini: 2, codex: 4, claude: 3, combined: 9 });
  expect(councilBudget(COUNCIL_ROUNDS)).toEqual({ gemini: 3, codex: 7, claude: 5, combined: 15 });
});
