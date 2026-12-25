import { describe, expect, it } from "vitest";
import { debateRounds } from "../src/documents.ts";

const reply = (key: string) => ({
  key, role: key.includes("codex") ? "codex" as const : "claude" as const, phase: "cross_review", output: null, durationMs: 1,
  usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 }, usageComplete: true
});
const rounds = (...keys: string[]) => [...debateRounds({ steps: keys.map(reply) })];

describe("challenge rounds", () => {
  it("count once per pair, whichever provider answers first", () => {
    expect(rounds("0|cross:codex", "0|cross:claude", "0|cross:claude:2", "0|cross:codex:2")).toEqual(["0:1", "0:2"]);
    expect(rounds("0|cross:claude")).toEqual(["0:1"]);
    expect(rounds("0|cross:codex")).toEqual(["0:1"]);
  });

  it("are separate before and after an answer, and past the ninth", () => {
    expect(rounds("0|cross:codex", "0|cross:claude", "1|cross:claude", "1|cross:codex:10")).toEqual(["0:1", "1:1", "1:10"]);
  });

  it("ignore everything that is not a challenge", () => {
    expect(debateRounds({ steps: [{ ...reply("0|proposal:codex"), phase: "proposal" }] }).size).toBe(0);
  });
});
