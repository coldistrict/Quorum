import type { CouncilPreview, CriticPort, Finding, ProviderRole } from "@collab/contracts";
import { digest } from "@collab/kernel";
import { fixtureDocument, fixturePort } from "./planning-fixture.ts";
import type { PlanningCall, PlanningPort } from "../src/planning-runner.ts";

export const finding: Finding = {
  id: "F1",
  severity: "material",
  issue: "No recovery exercise",
  consequence: "An interrupted task could be lost",
  correction: "Replay the last saved task",
  references: [{ id: "document", quote: "", omission: "Restart handling" }]
};
export const originalBody = "Codex should inspect src/recovery.ts and test the proposed plan.";
export const changedBody = "Replay the last saved task and test recovery after a restart.";
/** A verdict counts as having something new unless the test says otherwise. */
export function criticText(packet: CouncilPreview, extra: object = {}) {
  const { reference, phase } = packet;
  const reply: any = {
    version: 1,
    phase,
    reference,
    ...(phase === "critique"
      ? { findings: [finding] }
      : {
          verdicts: JSON.parse(packet.message.split("\n").at(-1)!).findings.map(({ id }: Finding) => ({
            id, verdict: "disputed", reason: "Check the restart timing."
          })),
          concerns: [{ ...finding, id: "N1", issue: "The revision introduces a new race" }]
        }),
    ...extra
  };
  if (packet.format! >= 4) reply.verdicts = reply.verdicts?.map((v: any) => ({ ...v, newReason: v.newReason ?? v.reason }));
  return JSON.stringify(reply);
}
export interface Scenario {
  reject?: boolean;
  refuse?: boolean;
  unchanged?: boolean;
  fail?: ProviderRole;
  recover?: boolean;
  conditions?: string[];
  alter?: (input: PlanningCall, output: any) => void;
  before?: (input: PlanningCall) => Promise<void>;
  body?: string;
  assumptions?: string[];
}
export function councilFixture(calls: PlanningCall[], scenario: Scenario = {}): PlanningPort {
  const base = fixturePort({ conditions: scenario.conditions ?? [] });
  return {
    ...base,
    async call(input) {
      if (input.authorization.kind !== "council") {
        const response = await base.call(input);
        if (input.phase === "synthesis") {
          const { result } = response.output as any;
          result.body = scenario.body ?? originalBody;
          if (scenario.assumptions) result.assumptions = scenario.assumptions;
        }
        return response;
      }
      calls.push(input);
      await scenario.before?.(input);
      const usage = { input: 5, cachedInput: 1, output: 4, reasoning: 0 };
      if (
        scenario.fail === input.role ||
        (scenario.recover && calls.filter((c) => c.role === input.role).length === 1)
      )
        return { output: "{", usage };
      const task = JSON.parse(input.prompt.split("\n\n").at(-1)!);
      // A later round has to change the text again.
      const round = task.earlierRounds ? ` Round ${task.earlierRounds.length + 1}.` : "";
      const document = fixtureDocument(changedBody + round, scenario.conditions);
      const rows = (task.findings ?? task.materialFindings).map(({ id }: { id: string }) => ({
        id,
        decision: scenario.reject ? "reject" : scenario.unchanged ? "unresolved" : "accept",
        reason: "A publishable explanation for " + id
      }));
      const refused = scenario.refuse && input.role === "claude";
      const output =
        input.key === "reconcile"
          ? { rows, document: scenario.unchanged ? null : document }
          : input.key.startsWith("respond:")
            ? { reaffirm: scenario.reject === true, rows }
            : {
                revision: task.document.revision,
                responseDigest: task.responseDigest,
                confirmed: !refused,
                verdict: refused ? "disagreement" : "approved",
                objections: [],
                conditions: document.conditions,
                rationale: "Checked the exact candidate"
              };
      scenario.alter?.(input, output);
      return { output, usage, usageComplete: true };
    }
  };
}

export function fakeCritic(sent: CouncilPreview[], extra = {}): CriticPort {
  return {
    async inspect(effort) {
      return {
        fingerprint: digest(effort),
        blockers: [],
        synthetic: { at: "fixture", runtime: "fixture", passed: true, model: "gemini-4-neon-" + effort }
      };
    },
    async synthetic() {
      throw new Error("Not used");
    },
    async call(packet) {
      sent.push(packet);
      return { output: criticText(packet, extra), identity: { model: packet.model, effort: packet.effort } };
    }
  };
}
