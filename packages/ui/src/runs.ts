import type { RunProjection } from "@collab/contracts";
import { runStatus } from "./ui.tsx";

/** The history lists finished reviews without their text. One already read keeps it. */
const lacksText = (incoming: RunProjection, known: RunProjection) =>
  Boolean(incoming.outline && !known.outline && incoming.seq === known.seq);

/** The history as it was just read, with what this page knows better. */
export function mergeHistory(runs: RunProjection[], history: RunProjection[]): RunProjection[] {
  const known = new Map(runs.map((run) => [run.runId, run]));
  const listed = new Set(history.map((run) => run.runId));
  return [...runs.filter((run) => !listed.has(run.runId)), ...history.map((run) => {
    const saved = known.get(run.runId);
    if (!saved || saved.seq < run.seq) return run;
    // An unchanged review keeps its object, so nothing about it renders again.
    return saved.seq > run.seq || lacksText(run, saved) || (saved.completedAt && (saved.planning || saved.outline)) ? saved : run;
  })];
}

// HTTP replies and live events can arrive in either order. Accept same-sequence
// sidecar updates, but never let a delayed reply roll recorded progress back.
export function mergeRun(runs: RunProjection[], incoming: RunProjection): RunProjection[] {
  const known = runs.find((run) => run.runId === incoming.runId);
  if (!known) return [incoming, ...runs];
  if (incoming.seq < known.seq || lacksText(incoming, known)) return runs;
  return runs.map((run) => run === known ? incoming : run);
}

/** What the service last said about the Mac it runs on. */
export interface SystemState {
  degraded: boolean;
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
  return `Your Mac is ${low ? "low on memory" : "under heavy load"}. Steps already running will finish. ` +
    "New ones wait until there is room, then continue by themselves.";
}
