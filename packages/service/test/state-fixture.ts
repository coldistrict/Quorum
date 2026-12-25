import type { EventStore } from "@collab/kernel";
import { digest } from "@collab/kernel";

export function addRun(store: EventStore, runId: string) {
  const base = {
    goal: "Saved question " + runId,
    workspace: "/tmp/fixture",
    constraints: [],
    authority: { writableRoots: ["/tmp/fixture"], network: "off" as const, permissionPreset: "default" as const },
    completionEvidence: ["tests"],
    usefulWorkBudget: { perMaterialChallenge: 4, perProvider: 24 }
  };
  store.append({
    runId,
    actor: "user",
    type: "goal_set",
    idempotencyKey: "goal",
    payload: { goal: { id: "goal_" + runId, runId, ...base, digest: digest(base), createdAt: "2026-07-26T00:00:00.000Z" } }
  });
}
