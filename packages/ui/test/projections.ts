// Hand-made projections, for states that the service's own fixtures cannot
// hold still: two calls at once, interleaved records, and long histories.
import type {
  PlanningProjection,
  PlanningReview,
  ProviderRole,
  RunProjection,
  WorkerProjection,
} from "@collab/contracts";

type Step = PlanningProjection["steps"][number];
export const roles: ProviderRole[] = ["codex", "claude"];
export const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();

const words = (seed: string, count: number) =>
  Array.from({ length: count }, (_, i) => (i % 13 === 0 ? seed : "consider")).join(" ");

export const longBody = (seed: string, sections = 6) =>
  Array.from({ length: sections }, (_, n) =>
    [
      `## ${seed} ${n + 1}`,
      words(`**${seed}**`, 70),
      "",
      `- ${words("first", 12)}`,
      `- ${words("`second`", 12)}`,
      "",
      "| Step | Owner | When |",
      "| --- | --- | --- |",
      "| Draft | Codex | Monday |",
      "| Review | Claude | Tuesday |",
    ].join("\n"),
  ).join("\n\n");

export const worker = (role: ProviderRole, change: Partial<WorkerProjection> = {}): WorkerProjection => ({
  role, state: "idle", activity: null, sessionId: null, incarnation: 1, startedAt: null, lastRuntimeActivity: null,
  ...change,
} as WorkerProjection);

const usage = { input: 1200, cachedInput: 300, output: 400, reasoning: 100 };

export function step(role: ProviderRole, phase: string, key: string, output: unknown, change: Partial<Step> = {}): Step {
  return { key, role, phase, output, durationMs: 0, usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 },
    usageComplete: true, ...change } as Step;
}

/** What one finished call leaves behind, in the order the service records it. */
export function callSteps(role: ProviderRole, phase: string, key: string, attemptId: string | undefined, output: unknown,
  change: { durationMs?: number; model?: string } = {}): Step[] {
  const own = attemptId ? { attemptId } : {};
  const tag = attemptId ?? "legacy";
  return [
    step(role, "model_identity", `identity:${key}:${tag}`,
      { model: change.model ?? `${role}-model-${tag}`, effort: "high" }, { ...own, session: { id: `session-${tag}`, title: "" } }),
    step(role, "usage", `usage:${key}:${tag}`, null,
      { ...own, durationMs: change.durationMs ?? 42_000, responseReceived: true, usage }),
    step(role, "provider_response", `response:${key}:${tag}`, output, own),
    step(role, phase, key, output, own),
  ];
}

export const draft = (title: string, body = `${title} body.`) => ({
  title, body, assumptions: ["The team has two hours a week."], nextSteps: ["Book the first session."],
  claims: [{ text: "This is a proposal.", evidenceIds: ["E1"], status: "inference" as const }],
  conditions: [], dispositions: [], changes: [], unresolved: [],
});

export const review = (role: ProviderRole, revision = "rev1", rationale = "It meets the brief."): PlanningReview => ({
  reviewer: role, revision, verdict: "approved", rationale, objections: [], conditions: [], contextVersion: 0,
});

export function planningRun(id: string, change: {
  goal?: string;
  projectName?: string | null;
  profile?: "quick" | "standard" | "deep";
  workers?: Partial<Record<ProviderRole, Partial<WorkerProjection>>>;
  planning?: Partial<PlanningProjection>;
  consumed?: Partial<Record<ProviderRole, number>>;
  run?: Partial<RunProjection>;
} = {}): RunProjection {
  const goal = change.goal ?? `Plan ${id}`;
  return {
    runId: id,
    seq: 10,
    state: "investigating",
    goal: {
      goal, workflow: "planning", workspace: `/projects/${id}`, projectContext: null,
      projectName: change.projectName ?? goal.split("\n")[0]!.slice(0, 56),
      planningProfile: change.profile ?? "standard",
      planningModels: { codex: { model: "gpt-6.3-astra", effort: "high" }, claude: { model: "claude-opus-5-6", effort: "high" } },
      usefulWorkBudget: { perProvider: 9, combined: 16, perMaterialChallenge: 4 },
      stopConditions: { maxDurationMinutes: 12 },
      completionEvidence: [], constraints: [], attachments: [],
      authority: { permissionPreset: "read_only" }, resourceMode: "serialized", createdAt: at(300),
    },
    workers: { codex: worker("codex", change.workers?.codex), claude: worker("claude", change.workers?.claude) },
    openings: { codex: null, claude: null },
    barrierReleased: false,
    packets: [], candidate: null, signoffs: {}, materialChallenges: {}, actions: [],
    budgets: {
      provider: {
        codex: { consumed: change.consumed?.codex ?? 0, limit: 9 },
        claude: { consumed: change.consumed?.claude ?? 0, limit: 9 },
      },
      issues: {},
    },
    billing: {},
    completedAt: null,
    planning: {
      context: [{ id: "E1", source: "Your brief", content: goal, sha256: "0".repeat(64), status: "supplied" }],
      contextNotes: [], steps: [], attempts: [], documents: [], reviews: [], answers: [], extensionFocus: null,
      status: "working", agreement: "pending", fulfillment: "pending", evidenceStatus: "not_assessed", issues: [],
      ...change.planning,
    },
    ...change.run,
  } as unknown as RunProjection;
}

export const working = (activity: string, secondsAgo = 5): Partial<WorkerProjection> => ({
  state: "working", activity, startedAt: at(secondsAgo), lastRuntimeActivity: at(secondsAgo),
} as Partial<WorkerProjection>);

/** Both providers writing their first draft at the same time. */
export const bothDrafting = (id = "run_both") => planningRun(id, {
  goal: "Plan the wiki move\nKeep old links working",
  workers: { codex: working("proposal", 75), claude: working("proposal", 12) },
  consumed: { codex: 1, claude: 1 },
  planning: { attempts: [
    { id: "a1", role: "codex", key: "0|proposal:codex" },
    { id: "a2", role: "claude", key: "0|proposal:claude" },
  ] },
});

/** A finished review as large as real ones: about 300 KB of JSON. */
export function finishedRun(id: string, change: { goal?: string; secondsAgo?: number; heavy?: boolean } = {}): RunProjection {
  const heavy = change.heavy ?? true;
  const body = heavy ? longBody("Plan") : "A short plan.";
  const document = { ...draft("A practical starting plan", body), schemaVersion: 1 as const, number: 1, revision: "rev1",
    author: "codex" as const, createdAt: at(change.secondsAgo ?? 3600) };
  const steps = [
    ...callSteps("codex", "proposal", "0|proposal:codex", id + "1", draft("Codex draft", body)),
    ...callSteps("claude", "proposal", "0|proposal:claude", id + "2", draft("Claude draft", body)),
    ...callSteps("codex", "cross_review", "0|cross:codex", id + "3", review("codex")),
    ...callSteps("claude", "cross_review", "0|cross:claude", id + "4", review("claude")),
    ...callSteps("codex", "synthesis", "0|document:1", id + "5", draft("A practical starting plan", body)),
    ...callSteps("codex", "review", "0|review:1:codex", id + "6", review("codex")),
    ...callSteps("claude", "review", "0|review:1:claude", id + "7", review("claude")),
  ];
  const run = planningRun(id, {
    goal: change.goal ?? `Task ${id}: plan the next step\n${words("constraint", 60)}`,
    consumed: { codex: 4, claude: 3 },
    planning: {
      steps, documents: [document], reviews: [review("codex"), review("claude")],
      status: "ready", agreement: "agreed", fulfillment: "met",
      context: heavy ? [
        { id: "E1", source: "README.md", content: words("readme", 9000), sha256: "1".repeat(64), status: "observed" },
        { id: "E2", source: "notes.md", content: words("notes", 14000), sha256: "2".repeat(64), status: "observed" },
      ] : [],
    },
    run: { state: "completed_consensus", completedAt: at(change.secondsAgo ?? 3600) },
  });
  run.goal!.createdAt = at((change.secondsAgo ?? 3600) + 600);
  return run;
}

/** A review that stopped to ask something, which is a steady state. */
export const waitingRun = (id = "run_waiting") => planningRun(id, {
  goal: "Choose a practice schedule",
  consumed: { codex: 1 },
  run: {
    state: "waiting_user",
    actions: [{ id: "clarify_1", kind: "needs_input", agent: "codex", title: "A decision needs your input",
      body: "How many hours a week?", requiresDetailsFor: ["Answer"], detailsLabel: "Your answer", actions: ["Answer", "Cancel"] }],
  } as unknown as Partial<RunProjection>,
});
