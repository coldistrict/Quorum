import type { RunProjection } from "@collab/contracts";
import { runStatus } from "./ui.tsx";

// HTTP replies and live events can arrive in either order. Accept same-sequence
// sidecar updates, but never let a delayed reply roll recorded progress back.
export function mergeRun(runs: RunProjection[], incoming: RunProjection): RunProjection[] {
  const known = runs.find((run) => run.runId === incoming.runId);
  if (!known) return [incoming, ...runs];
  if (incoming.seq < known.seq) return runs;
  return runs.map((run) => run === known ? incoming : run);
}

/** What the service last said about the Mac it runs on. */
export interface SystemState {
  degraded: boolean;
  /** False while no new call may start. */
  admitHeavyWork?: boolean;
  legacyTasksEnabled: boolean;
  lastSample?: { memoryPressure: "green" | "yellow" | "red" | "unknown" } | null;
}

/**
 * Why work is slow, while there is work to slow down. A review that waits for
 * an answer is not held up by memory, and one already paused for memory says
 * so itself.
 */
export function pressureNote(system: SystemState, runs: RunProjection[], selected: RunProjection | null): string | null {
  if (!system.degraded || selected?.waitingForMemory) return null;
  const affected = runs.some((run) => !run.completedAt &&
    (run.queued || run.waitingForMemory || runStatus(run).tone === "working"));
  if (!affected) return null;
  const low = ["yellow", "red"].includes(system.lastSample?.memoryPressure ?? "");
  return `Your Mac is ${low ? "low on memory" : "under heavy load"}. ` + (system.admitHeavyWork
    ? "Codex and Claude take turns until there is room again."
    : "Steps already running will finish. New ones wait until there is room, then continue by themselves.");
}
