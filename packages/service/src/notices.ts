/**
 * What someone away from the window would want to know about a review: that it
 * finished, waits for them, or stopped. Only the brief's first words are used.
 */
import type { RunProjection } from "@collab/contracts";
import { redactSecrets } from "@collab/security";

export interface Notice {
  runId: string;
  kind: "finished" | "needs_input" | "stopped" | "waiting";
  title: string;
}

const TITLE_LENGTH = 60;

export function shortTitle(goal: string): string {
  const line = redactSecrets(goal).trim().split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim();
  // By character, so an emoji is never cut in half.
  const letters = [...line];
  return letters.length > TITLE_LENGTH ? letters.slice(0, TITLE_LENGTH - 1).join("").trimEnd() + "…" : line;
}

/**
 * Whether a review that has its turn is getting anything done. Codex can ask in
 * the middle of its call and wait there, while Claude's own call goes on.
 */
export function isWorking(run: RunProjection): boolean {
  return run.actions.length === 0 || Object.values(run.workers).some((worker) => worker.state === "working");
}

/** Null while a review is working, continues by itself, or was cancelled. */
export function noticeKind(run: RunProjection): Notice["kind"] | null {
  if (run.completedAt) return run.state === "cancelled" ? null : run.state === "failed" ? "stopped" : "finished";
  if (run.waitingForMemory || run.queued) return null;
  const card = run.actions.at(-1);
  if (card) {
    // A card that asks nothing, only whether to try again, follows a failure.
    const asks = Boolean(card.questions?.length || card.requiresDetailsFor?.length) || card.kind !== "needs_input";
    return asks ? "needs_input" : "stopped";
  }
  if (run.waitingCalls?.some(c => !c.stopping && (c.quiet || c.long))) return "waiting";
  return run.council?.paused ? "stopped" : run.state === "waiting_user" ? "needs_input" : null;
}
