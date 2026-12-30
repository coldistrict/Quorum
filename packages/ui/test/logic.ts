// What the page works out from a saved review, checked without a browser.
//
//   node --import tsx packages/ui/test/logic.ts
import assert from "node:assert/strict";
import type { ProviderRole, RunProjection } from "@collab/contracts";
import { callHistory, type Step } from "../src/history.ts";
import { outlineRun, planningElapsedMs } from "@collab/contracts";
import { openingWords } from "../src/document-field.tsx";
import { DraftKeeper, type SavedState } from "../src/drafts.ts";
import { bodyText } from "../src/actions.tsx";
import { joinWrapped } from "../src/planning-view.tsx";
import { projectName, taskTitle } from "../src/projects.tsx";
import { mergeHistory, mergeRun } from "../src/runs.ts";
import { runStatus } from "../src/ui.tsx";
import { challengeLabel, completedRounds, planningStages, stillFinishing } from "../src/stages.ts";
import { bothDrafting, callSteps, draft, finishedRun, planningRun, review, roles, step, waitingRun, working } from "./projections.ts";

const checks: Array<[string, () => void | Promise<void>]> = [];
const check = (name: string, run: () => void | Promise<void>) => checks.push([name, run]);

/** Every way two sequences can interleave while each keeps its own order. */
function merges<T>(a: T[], b: T[]): T[][] {
  if (!a.length || !b.length) return [[...a, ...b]];
  return [...merges(a.slice(1), b).map((rest) => [a[0]!, ...rest]), ...merges(a, b.slice(1)).map((rest) => [b[0]!, ...rest])];
}
const summary = (steps: Step[]) => callHistory(steps).map((call) => ({
  role: call.step.role, title: (call.step.output as { title?: string }).title,
  model: (call.identity?.output as { model?: string } | undefined)?.model, time: call.time,
})).sort((a, b) => a.role.localeCompare(b.role));

check("lines broken at a fixed width read as one, and short lines stay apart", () => {
  assert.equal(joinWrapped(["The learner states the central model in their own words (terminology-", "  lenient) and supports one prediction, pre- and post-lesson, with it."]),
    "The learner states the central model in their own words (terminology-lenient) and supports one prediction, pre- and post-lesson, with it.");
  assert.equal(joinWrapped(["The beds are dug in March when the ground is soft", "and planted in April."]), "The beds are dug in March when the ground is soft and planted in April.");
  assert.equal(joinWrapped(["Owner: Ana", "Date: 4 May"]), null);
  assert.equal(joinWrapped(["This line ends with a break that was asked for.  ", "Next."]), null);
  assert.equal(joinWrapped(["One line."]), null);
});

check("documents without a name are told apart by their opening words", () => {
  assert.equal(openingWords("\n---\n\n# Garden plan\n\nDig."), "Garden plan");
  assert.equal(openingWords("x".repeat(80)), "x".repeat(60) + "…");
});

check("an unsent document is kept, also without an instruction", async () => {
  const sent: SavedState[] = [];
  const keeper = new DraftKeeper(async (state) => { sent.push(structuredClone(state)); return new Response("{}"); }, () => {});
  keeper.loaded = true;
  keeper.change({ goal: "", fields: { start: "document", documentText: "# Garden plan" } });
  await keeper.flush();
  assert.equal(sent.at(-1)!.fields!.documentText, "# Garden plan");
  // With nothing written the defaults return.
  keeper.change({ goal: " ", fields: { start: "document", documentText: " ", planningProfile: "deep" } });
  await keeper.flush();
  assert.deepEqual(sent.at(-1)!.fields, {});
});

check("two calls at once keep their own model, answer and time in every order of records", () => {
  const one = callSteps("codex", "proposal", "0|proposal:codex", "a1", draft("Codex draft"), { durationMs: 10 });
  const two = callSteps("claude", "proposal", "0|proposal:claude", "a2", draft("Claude draft"), { durationMs: 20 });
  const orders = merges(one, two);
  assert.equal(orders.length, 70);
  for (const order of orders) {
    assert.deepEqual(summary(order), [
      { role: "claude", title: "Claude draft", model: "claude-model-a2", time: 20 },
      { role: "codex", title: "Codex draft", model: "codex-model-a1", time: 10 },
    ], order.map((record) => record.key).join(" "));
  }
});

check("a rejected answer and its correction stay apart while the other provider works", () => {
  const rejected = callSteps("codex", "review", "0|review:1:codex", "a1", null, { durationMs: 10 }).slice(0, 3);
  rejected.push(step("codex", "output_rejected", "rejected:0|review:1:codex:a1", { code: "REVIEW_INVALID" }, { attemptId: "a1" }));
  const corrected = callSteps("codex", "review", "0|review:1:codex", "a3", { ...review("codex"), title: "Codex review" }, { durationMs: 30 });
  const other = callSteps("claude", "review", "0|review:1:claude", "a2", { ...review("claude"), title: "Claude review" }, { durationMs: 20 });
  for (const order of merges([...rejected, ...corrected], other)) {
    const calls = callHistory(order, [{ id: "a3", role: "codex", key: "0|review:1:codex", repairOf: "a1" }]);
    assert.equal(calls.length, 3);
    const byId = new Map(calls.map((call) => [call.id, call]));
    const text = (id: string) => byId.get(id)!.step.output as { title: string; body: string };
    assert.equal(text("a1").title, "Response rejected");
    assert.match(text("a1").body, /started a correction/);
    assert.equal(text("a2").title, "Claude review");
    assert.equal(text("a3").title, "Codex review");
    assert.deepEqual(["a1", "a2", "a3"].map((id) => byId.get(id)!.time), [10, 20, 30]);
  }
});

check("a call that ended without an answer does not borrow one from the other provider", () => {
  const lost = [step("codex", "usage", "usage:k:a1", null, { attemptId: "a1", durationMs: 5, responseReceived: false, usageComplete: false })];
  const answered = callSteps("claude", "proposal", "0|proposal:claude", "a2", draft("Claude draft"));
  for (const order of merges(lost, answered)) {
    const calls = new Map(callHistory(order).map((call) => [call.id, call]));
    assert.equal((calls.get("a1")!.step.output as { title: string }).title, "No response recorded");
    assert.equal(calls.get("a1")!.identity, undefined);
    assert.equal((calls.get("a2")!.step.output as { title: string }).title, "Claude draft");
  }
});

check("histories saved before attempts were named stay readable", () => {
  const steps = [
    ...callSteps("codex", "proposal", "0|proposal:codex", undefined, draft("Codex draft"), { model: "old-codex" }),
    ...callSteps("claude", "proposal", "0|proposal:claude", undefined, draft("Claude draft"), { model: "old-claude" }),
    // A crash can leave a model without a result; the next call must not inherit it.
    step("codex", "model_identity", "identity:lost", { model: "never-answered", effort: "high" }),
    ...callSteps("claude", "cross_review", "0|cross:claude", undefined, { ...review("claude"), title: "Claude review" }, { model: "old-claude" }),
    step("codex", "usage", "usage:late", null, { responseReceived: false, durationMs: 3 }),
    step("codex", "synthesis", "0|document:1", draft("Older still, without usage")),
  ];
  assert.deepEqual(callHistory(steps).reverse().map((call) => [
    (call.step.output as { title?: string }).title, (call.identity?.output as { model?: string } | undefined)?.model,
  ]), [["Codex draft", "old-codex"], ["Claude draft", "old-claude"], ["Claude review", "old-claude"], ["Older still, without usage", undefined]]);
});

/** The document a review is about, in the shape the service posts it. */
const posted = (number: number, revision = `rev${number}`) =>
  ({ ...draft(`Plan ${number}`), schemaVersion: 1 as const, number, revision, author: "codex" as const, createdAt: "2026-01-01T00:00:00Z" });
const drafts = roles.map((role) => step(role, "proposal", `0|proposal:${role}`, draft(role)));
const crossed = roles.map((role) => step(role, "cross_review", `0|cross:${role}`, review(role)));
const running = (run: RunProjection) => planningStages(run).running.map(({ role, stage }) => `${role}: ${stage}`);

check("both providers show as working on every stage they share", () => {
  const cases: Array<[string, Partial<RunProjection["planning"] & object>, "standard" | "deep", string, string]> = [
    ["proposal", {}, "standard", "Independent drafts", "Codex and Claude are writing independent drafts"],
    ["cross_review", { steps: drafts }, "standard", "Cross-review", "Codex and Claude are reviewing each other’s drafts"],
    ["cross_review", { steps: drafts }, "deep", "Challenge round 1", "Codex and Claude are reviewing each other’s drafts in challenge round 1"],
    ["cross_review:2", { steps: [...drafts, ...crossed] }, "deep", "Challenge round 2", "Codex and Claude are answering objections in challenge round 2"],
    ["review", { steps: [...drafts, ...crossed], documents: [posted(1)] }, "standard", "Final review", "Codex and Claude are reviewing version 1"],
  ];
  for (const [activity, planning, profile, label, now] of cases) {
    const run = planningRun("run", { profile, planning, workers: { codex: working(activity, 9), claude: working(activity, 2) } });
    const progress = planningStages(run);
    assert.equal(progress.now, now);
    assert.deepEqual(running(run), [`codex: ${label}`, `claude: ${label}`]);
    assert.deepEqual(progress.running.map((call) => call.startedAt), roles.map((role) => run.workers[role].startedAt));
    const active = progress.stages.filter((stage) => stage.status === "active");
    assert.deepEqual(active.map((stage) => stage.label), [label]);
    assert.deepEqual(active[0]!.items.map((item) => item.status), ["active", "active"]);
  }
});

check("whichever provider finishes first, the other one stays visible", () => {
  for (const done of roles) {
    const left = roles.find((role) => role !== done)! as ProviderRole;
    const run = planningRun("run", {
      planning: { steps: drafts.filter((record) => record.role === done) },
      workers: { [done]: { state: "waiting_handoff", activity: "proposal" }, [left]: working("proposal") },
    });
    assert.deepEqual(running(run), [`${left}: Independent drafts`]);
    assert.equal(planningStages(run).stages[0]!.items.find((item) => item.role === done)!.status, "done");
    assert.equal(planningStages(run).now, `${left === "codex" ? "Codex" : "Claude"} is writing an independent draft`);
  }
});

check("taking turns shows one provider working and the other still to come", () => {
  const run = planningRun("run", { workers: { codex: working("proposal") } });
  const progress = planningStages(run);
  assert.deepEqual(running(run), ["codex: Independent drafts"]);
  assert.deepEqual(progress.stages[0]!.items.map((item) => item.status), ["active", "pending"]);
});

check("calls on different stages are described separately", () => {
  const run = planningRun("run", { planning: { steps: [drafts[0]!] }, workers: { codex: working("cross_review"), claude: working("proposal") } });
  assert.equal(planningStages(run).now, "Codex is reviewing the other draft. Claude is writing an independent draft");
  assert.equal(planningStages(run).stages.filter((stage) => stage.status === "active").length, 2);
});

check("a revision appears as soon as its author starts, with both reviews after it", () => {
  const run = planningRun("run", {
    planning: { steps: [...drafts, ...crossed], documents: [posted(1)], reviews: roles.map((role) => review(role)) },
    workers: { codex: working("revision") },
  });
  const progress = planningStages(run);
  assert.equal(progress.now, "Codex is preparing version 2");
  assert.deepEqual(progress.stages.slice(-2).map((stage) => [stage.label, stage.status]), [["Revision · v2", "active"], ["Final review · v2", "pending"]]);
});

check("a review that stopped never shows a call as running", () => {
  const asked = waitingRun();
  Object.assign(asked.workers.claude, working("proposal"));
  assert.deepEqual([planningStages(asked).running, planningStages(asked).now], [[], null]);
  // Codex asked, so Claude's call may still be on its way.
  assert.equal(stillFinishing(asked), "claude");
  const both = bothDrafting();
  assert.equal(stillFinishing(both), undefined);
  both.completedAt = new Date().toISOString();
  assert.deepEqual(planningStages(both).running, []);
  const done = planningStages(finishedRun("run", { heavy: false }));
  assert.deepEqual(done.stages.map((stage) => stage.status), ["done", "done", "done", "done"]);
});

check("a round counts as done when both answered, and as started when either did", () => {
  for (const first of roles) {
    const run = planningRun("run", { profile: "deep", planning: { steps: [step(first, "cross_review", `0|cross:${first}`, review(first))] } });
    assert.equal(completedRounds(run), 0);
    // After a clarification the next round is the second one, whoever had answered.
    run.planning!.answers = [{ question: "?", answer: "!" }] as NonNullable<RunProjection["planning"]>["answers"];
    assert.equal(challengeLabel(run, "1|cross:codex"), "Challenge round 2");
    const other = roles.find((role) => role !== first)!;
    run.planning!.steps.push(step(other, "cross_review", `0|cross:${other}`, review(other)));
    assert.equal(completedRounds(run), 1);
    assert.equal(challengeLabel(run, "1|cross:codex"), "Challenge round 2");
  }
});

check("time in which both work counts once, and old histories add up", () => {
  const usage = (role: ProviderRole, change: Partial<Step>) => step(role, "usage", `usage:${role}`, null, change);
  assert.equal(planningElapsedMs({ steps: [usage("codex", { durationMs: 60_000 }), usage("claude", { durationMs: 40_000, elapsedMs: 5_000 })] }), 65_000);
  assert.equal(planningElapsedMs({ steps: [usage("codex", { durationMs: 60_000 }), usage("claude", { durationMs: 40_000 })] }), 100_000);
});

check("a question with its own fields is not asked twice", () => {
  const card = { id: "c", kind: "needs_input" as const, title: "Codex needs your input", actions: ["Answer"],
    questions: [{ id: "pace", question: "How fast?", options: ["Slow", "Fast"] }], body: "pace: How fast? Slow / Fast" };
  assert.equal(bodyText(card), "");
  // Codex stopped while its question was open: why it stopped still matters.
  assert.equal(bodyText({ ...card, body: `Codex stopped responding.\n\n${card.body}` }), "Codex stopped responding.");
  const { questions: _, ...plain } = card;
  assert.equal(bodyText({ ...plain, body: "How many hours?" }), "How many hours?");
});

check("a Council that ended early says so in a few words, and why in its panel", () => {
  const label = (reason: string) => runStatus({ ...finishedRun("c"), council: { reason } } as unknown as RunProjection).label;
  assert.equal(label("The reviewers did not agree. The original answer stands and Gemini received no final response."), "Reviewers did not agree");
  assert.equal(label("Cancelled by user · no further exchange"), "Cancelled");
  assert.equal(label("codex · respond:codex · invalid. No further calls."), "Stopped early");
});

check("only a material point that stays open marks a Council as unsettled", () => {
  const council = (severity: string, verdict: string, earlier = 0) => ({ ...finishedRun("c"), council: {
    rounds: 2, attempts: [], packets: {}, responses: {}, checks: {}, outcome: { confirmed: true, rows: [] },
    findings: [{ id: "F1", severity }], final: { verdicts: [{ id: "F1", verdict, reason: "" }], concerns: [] },
    ...(earlier ? { earlier: Array(earlier).fill({}) } : {}),
  } }) as unknown as RunProjection;
  assert.deepEqual(runStatus(council("material", "disputed", 1)), { label: "Gemini left 1 open after 2 rounds", tone: "warn" });
  assert.deepEqual(runStatus(council("minor", "disputed")), { label: "Gemini left 1 minor", tone: "ok" });
  assert.deepEqual(runStatus(council("material", "addressed", 1)), { label: "Gemini marked all addressed after 2 rounds", tone: "ok" });
});

check("a list shows the same of a review without its text", () => {
  const partial = finishedRun("run_partial");
  partial.planning!.status = "partial";
  const named = finishedRun("run_named");
  named.goal!.projectName = "A project";
  for (const run of [finishedRun("run_done"), partial, named, bothDrafting(), waitingRun()]) {
    const short = outlineRun(run);
    assert.deepEqual([runStatus(short), taskTitle(short), projectName(short)], [runStatus(run), taskTitle(run), projectName(run)]);
    assert.equal(Boolean(short.outline), Boolean(run.completedAt));
    assert.equal(short === run, !run.completedAt);
  }
});

check("a finished review is named by its answer, and an open one by its brief", () => {
  const run = finishedRun("run", { goal: "I have a question. You know me a bit." });
  assert.equal(taskTitle(run), "A practical starting plan");
  assert.equal(taskTitle({ ...run, completedAt: null }), "I have a question. You know me a bit.");
  const cancelled = { ...waitingRun(), completedAt: new Date().toISOString() };
  assert.equal(taskTitle(cancelled), cancelled.goal!.goal.split("\n")[0]);
});

check("a review that was read in full is not replaced by its place in the list", () => {
  const full = finishedRun("run_a");
  const short = outlineRun(full);
  assert.equal(mergeRun([full], short)[0], full);
  assert.equal(mergeRun([short], full)[0], full);
  assert.deepEqual(mergeHistory([full], [short]), [full]);
  assert.equal(mergeHistory([full], [short])[0], full);
  // One that changed since is read again, and one the list has not caught up with stays.
  const newer = { ...short, seq: full.seq + 1 };
  assert.equal(mergeHistory([full], [newer])[0], newer);
  assert.equal(mergeRun([full], newer)[0], newer);
  assert.equal(mergeHistory([{ ...full, seq: full.seq + 1 }], [short])[0]!.seq, full.seq + 1);
  const fresh = bothDrafting("run_new");
  assert.deepEqual(mergeHistory([fresh, full], [short]).map((run) => run.runId), ["run_new", "run_a"]);
  // An open review can change without a new event, such as when it waits its turn.
  const queued = { ...fresh, queued: true };
  assert.equal(mergeHistory([fresh], [queued])[0], queued);
});

for (const [name, run] of checks) {
  await run();
  console.log("PASS", name);
}
console.log(`RESULT ${JSON.stringify({ suite: "ui-logic", passed: true, checks: checks.length, modelStarts: 0 })}`);
