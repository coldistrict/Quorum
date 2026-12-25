import type { PlanningProjection, ProviderRole } from "@collab/contracts";
import { appName } from "./desktop.ts";
import { PHASE_NAME } from "./stages.ts";
import { humanize } from "./ui.tsx";

export type Step = PlanningProjection["steps"][number];
export interface Call {
  id: string;
  step: Step;
  identity: Step | undefined;
  time: number;
}

/**
 * One row for each provider call, newest first. A call leaves several records
 * behind: the model it ran on, its usage, and its answer or a rejection. Both
 * providers can be working, so their records interleave; the attempt named in
 * each record says which call it belongs to.
 *
 * Histories saved before attempts were named ran one call at a time, so there
 * the records of a call simply follow each other.
 */
export function callHistory(steps: Step[], attempts: PlanningProjection["attempts"] = []): Call[] {
  const repaired = new Set(attempts.flatMap((attempt) => attempt.repairOf ? [attempt.repairOf] : []));
  const calls: Call[] = [];
  const open = new Map<string, { identity?: Step | undefined; call?: Call }>();
  const slot = (role: ProviderRole, attemptId = "") => `${role}:${attemptId}`;
  for (const step of steps) {
    const key = slot(step.role, step.attemptId);
    // Without a name, a record from the other provider means that this call ended.
    if (!step.attemptId) open.delete(slot(step.role === "codex" ? "claude" : "codex"));
    const seen = open.get(key) ?? {};
    const add = (shown: Step) => {
      const call: Call = { id: step.attemptId ?? step.key, step: shown, identity: seen.identity, time: step.durationMs };
      calls.push(call);
      return call;
    };
    if (step.phase === "model_identity") {
      open.set(key, { identity: step });
    } else if (step.phase === "usage") {
      const received = step.responseReceived ?? (step.usageComplete || !!seen.identity);
      open.set(key, { call: add({ ...step, output: received
        ? { title: "Response received", body: "See the questions and diagnostics for this call." }
        : { title: "No response recorded", body: `${appName} has no saved response for this attempt. Usage may be incomplete.` } }) });
    } else if (PHASE_NAME[step.phase] || step.phase === "output_rejected") {
      const shown = step.phase === "output_rejected" ? rejection(step, repaired) : step;
      if (seen.call) seen.call.step = shown;
      else add(shown);
      open.delete(key);
    }
  }
  return calls.reverse();
}

function rejection(step: Step, repaired: Set<string>): Step {
  const code = (step.output as { code?: string } | null)?.code;
  const reason = code === "REVIEW_REJECTION_REQUIRES_SPECIFIC_ISSUE"
    ? "The reviewer asked for a revision without naming a material problem."
    : "The response failed validation. " + humanize(String(code ?? "").toLowerCase());
  const correction = step.attemptId && repaired.has(step.attemptId) ? ` ${appName} started a correction.` : "";
  return { ...step, output: { title: "Response rejected", body: reason + correction } };
}
