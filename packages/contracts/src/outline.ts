import type { CouncilPreview, CouncilProjection, Finding } from "./council.ts";
import type { DocumentRevision, PlanningProjection, RunProjection } from "./index.ts";

const titleOnly = (doc: DocumentRevision): DocumentRevision => ({
  ...doc, body: "", assumptions: [], nextSteps: [], claims: [], conditions: [], dispositions: [], changes: [], unresolved: [],
});
const planningOutline = (p: PlanningProjection): PlanningProjection => ({
  ...p, context: [], contextNotes: [], attempts: [], steps: [], reviews: [], answers: [], issues: [],
  documents: p.documents.map(titleOnly),
});
/** How many there are and how serious they are, without what they say. */
const counted = (findings: Finding[]): Finding[] =>
  findings.map(({ id, severity }) => ({ id, severity, issue: "", consequence: "", correction: "", references: [] }));
const withoutReasons = <T extends { reason: string }>(rows: T[]): T[] => rows.map((row) => ({ ...row, reason: "" }));

const finalOutline = (final: NonNullable<CouncilProjection["final"]>) => ({
  // Whether there was a new reason still counts, so an empty one stays empty.
  verdicts: withoutReasons(final.verdicts).map((v) => (v.newReason ? { ...v, newReason: "…" } : v)), concerns: counted(final.concerns),
});

function councilOutline(c: CouncilProjection): CouncilProjection {
  const { proposal: _proposal, earlier, ...rest } = c;
  return {
    ...rest,
    original: planningOutline(c.original),
    packets: Object.fromEntries(Object.entries(c.packets).map(([phase, packet]) =>
      [phase, { ...packet, message: "", evidence: [], withheld: [], warnings: [] } satisfies CouncilPreview])),
    responses: {},
    checks: {},
    ...(c.findings ? { findings: counted(c.findings) } : {}),
    ...(c.final ? { final: finalOutline(c.final) } : {}),
    ...(c.outcome ? { outcome: { ...c.outcome, rows: withoutReasons(c.outcome.rows) } } : {}),
    // How many there were, and what Gemini left open if it was not asked again.
    ...(earlier ? { earlier: earlier.map((r) => ({
      from: r.from!,
      responses: {},
      checks: {},
      ...(r.findings ? { findings: counted(r.findings) } : {}),
      ...(r.final ? { final: finalOutline(r.final) } : {}),
    })) } : {}),
  };
}

/**
 * What a list of reviews shows: the brief, the project, the answer's title and
 * how it ended. A finished review can hold half a megabyte of drafts, calls and
 * evidence, and a history has many, so those are read when one is opened.
 *
 * It keeps the shape of a review, so a list needs no second way to read it. A
 * review that is still open is returned as it is: it is live, and there are few.
 */
export function outlineRun(run: RunProjection): RunProjection {
  if (!run.completedAt || !run.goal) return run;
  const { attachments: _attachments, ...goal } = run.goal;
  return {
    ...run,
    outline: true,
    goal,
    packets: [],
    candidate: null,
    signoffs: {},
    materialChallenges: {},
    billing: {},
    ...(run.goal?.document ? { goal: { ...run.goal, document: { ...run.goal.document, text: "" } } } : {}),
    ...(run.planning ? { planning: planningOutline(run.planning) } : {}),
    ...(run.council ? { council: councilOutline(run.council) } : {}),
  };
}
