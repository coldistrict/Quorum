import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PlanningCall, PlanningPort } from "../src/planning-runner.ts";
import { flawedText, plannedReviews, reviewPrompt, runReviews, score, type Case, type Finding } from "../../../tools/planted-mistakes.ts";

const cases: Case[] = [{
  id: "p1", source: "made up", text: "# Plan\n\nThree workshops of eight people need 24 seats.\n\nBook the room first.\n",
  mistakes: [
    { id: "seats", kind: "arithmetic", what: "3 × 8 is 24, not 32.", find: "need 24 seats", replace: "need 32 seats" },
    { id: "room", kind: "wrong order", what: "The room is booked too late.", find: "Book the room first.", replace: "Book the room afterwards." },
  ],
}];

function port(sent: PlanningCall[], fail?: string): PlanningPort {
  return {
    preflight: async () => { throw new Error("not used"); },
    async call(input) {
      sent.push(input);
      if (fail) throw new Error(fail);
      return { output: { question: "", result: { verdict: "approved", objections: [] } }, usage: { input: 1, cachedInput: 0, output: 1, reasoning: 0 } };
    },
    async close() {},
  };
}
const folder = () => mkdtempSync(join(tmpdir(), "planted-test-"));

describe("planted-mistake test", () => {
  it("shows the planted mistakes in one copy only and never says that they were planted", () => {
    expect(flawedText(cases[0]!)).toBe("# Plan\n\nThree workshops of eight people need 32 seats.\n\nBook the room afterwards.\n");
    const reviews = plannedReviews(cases);
    expect(reviews).toHaveLength(8);
    for (const review of reviews) {
      const prompt = reviewPrompt(cases[0]!, review);
      expect(prompt.includes("need 32 seats")).toBe(review.flawed);
      expect(prompt).not.toMatch(/planted|3 × 8/);
    }
    const of = (checklist: boolean) => reviewPrompt(cases[0]!, reviews.find((r) => r.role === "codex" && !r.flawed && r.checklist === checklist)!);
    expect(of(true).length).toBeGreaterThan(of(false).length);
  });

  it("never makes more calls than allowed, also after it is started again", async () => {
    const dir = folder();
    const sent: PlanningCall[] = [];
    await runReviews(cases, dir, 3, () => port(sent));
    expect(sent).toHaveLength(3);
    await runReviews(cases, dir, 3, () => port(sent));
    expect(sent).toHaveLength(3);
    await runReviews(cases, dir, 8, () => port(sent));
    expect(sent).toHaveLength(8);
    expect(new Set(sent.map((call) => call.key)).size).toBe(8);
  });

  it("counts a failed call, does not repeat it, and stops when an allowance is used up", async () => {
    const dir = folder();
    const sent: PlanningCall[] = [];
    await runReviews(cases, dir, 8, () => port(sent, "CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL"));
    expect(sent.length).toBeLessThanOrEqual(2);
    const before = sent.length;
    await runReviews(cases, dir, before, () => port(sent));
    expect(sent).toHaveLength(before);
    // Any other failure ends that provider's part after two in a row.
    const other = folder();
    const failed: PlanningCall[] = [];
    await runReviews(cases, other, 8, () => port(failed, "PLANNING_PROJECT_UNAVAILABLE"), ["codex"]);
    expect(failed).toHaveLength(2);
    // One that never left the Mac can be sent after all; the other one stays counted.
    appendFileSync(join(other, "sent.jsonl"), JSON.stringify({ id: failed[0]!.key, neverSent: "the folder was refused" }) + "\n");
    await runReviews(cases, other, 8, () => port(failed), ["codex"]);
    expect(failed.map((call) => call.key).filter((key) => key === failed[0]!.key)).toHaveLength(2);
    expect(failed.map((call) => call.key).filter((key) => key === failed[1]!.key)).toHaveLength(1);
    expect(failed).toHaveLength(5);
    expect(readFileSync(join(dir, "answers.jsonl"), "utf8")).toContain("CODEX_SUBSCRIPTION_LIMIT");
  });

  it("scores what each arm and each pair found, and false alarms only on the plan as it was", () => {
    const finding = (key: string): Finding => ({ key, severity: "material", issue: "", correction: "" });
    const findings = new Map(plannedReviews(cases).map((review) => [review.id, [] as Finding[]]));
    findings.set("p1.flawed.codex.plain", [finding("a"), finding("b")]);
    findings.set("p1.flawed.claude.checklist", [finding("c")]);
    findings.set("p1.clean.claude.plain", [finding("d")]);
    const result = score(cases, findings, { a: { mistake: "seats" }, b: {}, c: { mistake: "room" }, d: {} });
    expect(result.planted).toBe(2);
    expect(result.arms["codex plain"]).toMatchObject({ found: 1, falseAlarms: 0 });
    expect(result.arms["claude plain"]).toMatchObject({ found: 0, falseAlarms: 1 });
    expect(result.pair).toEqual({ found: 1, falseAlarms: 0.5 });
    expect(result.codexTwice.found).toBe(1);
    expect(result.missedByAll).toEqual([]);
  });
});
