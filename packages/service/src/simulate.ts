/**
 * Simulated providers for verifying the packaged app. No process is started and
 * nothing leaves this machine. The desktop entry point refuses to combine this
 * with a real history directory, and every billing record says it is simulated.
 */
import { appendFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, sep } from "node:path";
import type { CriticPort, PlanningDocument, ProviderRole } from "@collab/contracts";
import { digest } from "@collab/kernel";
import type { PlanningCall, PlanningPort } from "./planning-runner.ts";

function inside(parent: string, child: string) {
  const a = parent.toLowerCase();
  const b = child.toLowerCase();
  return b === a || b.startsWith(a + sep);
}

/** Simulated reviews must never be written beside real ones. */
export function assertDisposable(stateDir: string) {
  for (const home of new Set([homedir(), userInfo().homedir])) {
    for (const name of ["Collaboration", "Quorum"]) {
      if (inside(join(home, "Library", "Application Support", name), stateDir)) {
        throw new Error("SIMULATION_REFUSES_REAL_HISTORY");
      }
    }
  }
}

export interface SimulationOptions {
  /**
   * One line per provider dispatch, so tests can prove nothing was repeated.
   * `during` lists the calls already running then, which proves an overlap.
   */
  log: string;
  delayMs: number;
}

/** A brief that starts with one of these makes a simulated review end that way. */
export const SIMULATED = { question: "Ask me first:", failure: "Fail this:" };

const usage = { input: 100, cachedInput: 0, output: 50, reasoning: 0 };
const finding = {
  id: "F1",
  severity: "material" as const,
  issue: "No recovery exercise",
  consequence: "An interrupted task could be lost",
  correction: "Replay the last saved task",
  references: [{ id: "document", quote: "", omission: "Restart handling" }]
};

function sampleDocument(body: string, conditions: string[]): PlanningDocument {
  return {
    title: "Simulated plan",
    body,
    assumptions: ["This answer is simulated."],
    nextSteps: ["Connect real providers before relying on any answer."],
    claims: [{ text: "Simulated output is not advice.", evidenceIds: ["E1"], status: "inference" }],
    conditions: conditions.map((condition) => ({ condition, status: "met", reason: "Simulated." })),
    dispositions: [],
    changes: [],
    unresolved: []
  };
}
const original = "Simulated answer. Choose a small goal, practise on weekdays and review after two weeks.";
const revised = "Simulated revision. Replay the last saved task and test recovery after a restart.";

function record(options: SimulationOptions, entry: Record<string, unknown>) {
  appendFileSync(options.log, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Simulated call interrupted"));
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Simulated call interrupted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function simulatedPort(options: SimulationOptions): PlanningPort {
  const running = new Set<string>();
  return {
    async preflight() {
      const result = (provider: ProviderRole) => ({
        ok: true,
        provider,
        trace: ["simulated provider; zero model calls"],
        billing: {
          provider,
          route: "subscription_allowance" as const,
          authenticatedBy: provider === "codex" ? ("chatgpt" as const) : ("claude.ai" as const),
          plan: "simulated",
          simulated: true,
          proof: ["SIMULATED; not live billing"],
          checkedAt: new Date().toISOString()
        }
      });
      return { codex: result("codex"), claude: result("claude") };
    },
    async call(input: PlanningCall) {
      record(options, { runId: input.runId, role: input.role, key: input.key, during: [...running] });
      running.add(input.key);
      // Present only when a packaged check has loaded one.
      const helper = (globalThis as { standInProvider?: () => { kill(signal: string): void } }).standInProvider?.();
      try {
        await pause(options.delayMs, input.signal);
      } finally {
        running.delete(input.key);
        helper?.kill("SIGKILL");
      }
      const task = JSON.parse(input.prompt.slice(input.prompt.lastIndexOf("\n\n") + 2));
      if (input.authorization.kind === "council") {
        const conditions: string[] = task.requiredConditions ?? [];
        const document = sampleDocument(revised, conditions);
        const rows = (task.findings ?? task.materialFindings).map(({ id }: { id: string }) => ({
          id,
          decision: "accept",
          reason: "Simulated acceptance of " + id
        }));
        const output =
          input.key === "reconcile"
            ? { rows, document }
            : input.key.startsWith("respond:")
              ? { reaffirm: false, rows }
              : {
                  revision: task.document.revision,
                  responseDigest: task.responseDigest,
                  confirmed: true,
                  verdict: "approved",
                  objections: [],
                  conditions: document.conditions,
                  rationale: "Simulated confirmation."
                };
        return { output, usage, usageComplete: true };
      }
      if (task.brief.startsWith(SIMULATED.failure)) throw new Error("Simulated provider failure");
      if (task.brief.startsWith(SIMULATED.question) && !task.userAnswers.length) {
        return { output: { question: "Simulated question: how long should it be?", result: null }, usage, usageComplete: true };
      }
      const conditions: string[] = task.requiredConditions;
      let result: unknown = sampleDocument(original, conditions);
      if (input.phase === "review" || input.phase === "cross_review") {
        result = {
          verdict: "approved",
          rationale: "Simulated approval.",
          objections: [],
          conditions: conditions.map((condition) => ({ condition, status: "met", reason: "Simulated." }))
        };
      }
      return { output: { question: "", result }, usage, usageComplete: true };
    },
    async close() {}
  };
}

export function simulatedCritic(options: SimulationOptions): CriticPort {
  return {
    async inspect(effort) {
      return {
        fingerprint: digest(effort),
        blockers: [],
        synthetic: { at: "simulated", runtime: "simulated", passed: true, model: "gemini-4-neon-" + effort }
      };
    },
    async synthetic() {
      throw new Error("Not used by the simulation");
    },
    async call(packet, _attempt, signal) {
      record(options, { role: "gemini", key: packet.phase, reference: packet.reference });
      await pause(options.delayMs, signal);
      const { reference, phase } = packet;
      return {
        output: JSON.stringify({
          version: 1,
          phase,
          reference,
          ...(phase === "critique"
            ? { findings: [finding] }
            : { verdicts: [{ id: "F1", verdict: "addressed", reason: "Simulated.", newReason: "" }], concerns: [] })
        }),
        identity: { model: packet.model, effort: packet.effort }
      };
    }
  };
}
