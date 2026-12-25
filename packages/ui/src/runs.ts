import type { RunProjection } from "@collab/contracts";

// HTTP replies and live events can arrive in either order. Accept same-sequence
// sidecar updates, but never let a delayed reply roll recorded progress back.
export function mergeRun(runs: RunProjection[], incoming: RunProjection): RunProjection[] {
  if (!runs.some((run) => run.runId === incoming.runId)) return [incoming, ...runs];
  return runs.map((run) => run.runId === incoming.runId && incoming.seq >= run.seq ? incoming : run);
}
