import type {
  DocumentRevision,
  PlanningCallIdentity,
  PlanningProjection,
  PlanningReview,
  ProviderRole,
  RunProjection
} from "./index.ts";

/** Change only new admissions on rollback. Saved goals always select their own policy. */
export type CouncilPolicy = 1 | 2 | 3;
export const NEW_COUNCIL_POLICY: CouncilPolicy = 3;
export const COUNCIL_DISCLOSURE_HEADER = "x-quorum-council-policy";
/** A new preview on a historical Deep review must not silently upgrade its budget. */
export function previewPolicy(goal: RunProjection["goal"], latest: CouncilPolicy): CouncilPolicy {
  return goal?.council?.version ?? (latest === 3 && goal?.councilPolicy !== 3 ? 2 : latest);
}
export const COUNCIL_MINUTES = 60;
export const PRIMARY_MINUTES = 6;
export const CONNECTION_TEST_MINUTES = 6;
export function geminiMinutes(policy: CouncilPolicy) {
  return policy === 2 ? 15 : 6;
}

export interface CouncilSource {
  version: CouncilPolicy;
  runId: string;
  revision: string;
  contextVersion: number;
}
export type CriticPhase = "critique" | "final";
export type CouncilStage =
  | CriticPhase
  | "respond:codex"
  | "respond:claude"
  | "reconcile"
  | "confirm:codex"
  | "confirm:claude";
export interface CouncilSelection {
  route: "manual" | "automatic";
  effort: "high" | "xhigh";
  evidence: string[];
}
/**
 * How often Codex and Claude answer Gemini before the rest stays open. A second
 * round answers what the first correction got wrong. More would mostly repeat
 * arguments, at four to five minutes each, and press someone to give in.
 */
export const COUNCIL_ROUNDS = 2;
export interface AutoCouncil {
  version: 1;
  effort: CouncilSelection["effort"];
  /** Missing on reviews from before rounds existed. Those have one, and replay as they ran. */
  rounds?: number;
}
export function isAutoCouncil(value: unknown): value is AutoCouncil {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<AutoCouncil>;
  return (
    Object.keys(v).length === (Object.hasOwn(v, "rounds") ? 3 : 2) &&
    (!Object.hasOwn(v, "rounds") ||
      (Number.isInteger(v.rounds) && v.rounds! >= 1 && v.rounds! <= COUNCIL_ROUNDS)) &&
    Object.hasOwn(v, "version") &&
    Object.hasOwn(v, "effort") &&
    v.version === 1 &&
    (v.effort === "high" || v.effort === "xhigh")
  );
}
/** Calls for the critique, each round's five answers and final check, and one repair for each reviewer. */
export function councilBudget(rounds = 1) {
  return { gemini: 1 + rounds, codex: 1 + 3 * rounds, claude: 1 + 2 * rounds, combined: 3 + 6 * rounds };
}
export interface CouncilPreview extends CouncilSelection {
  /** Missing on the original packet format. Older disclosures replay byte-for-byte. */
  format?: 2 | 3 | 4;
  phase: CriticPhase;
  model: string;
  readiness: string;
  reference: string;
  message: string;
  approval: string;
  withheld: string[];
  warnings: string[];
}
export interface Finding {
  id: string;
  severity: "minor" | "material";
  issue: string;
  consequence: string;
  correction: string;
  references: Array<{ id: string; quote: string; omission: string }>;
  /** Why Gemini still held it open after an earlier round. */
  followUp?: string;
}
export interface CriticVerdict {
  id: string;
  verdict: "addressed" | "disputed" | "uncertain";
  reason: string;
  /** What a finding kept open adds to what was said before, "" if nothing. Missing before format 4. */
  newReason?: string;
}
export interface Disposition {
  id: string;
  decision: "accept" | "reject" | "unresolved";
  reason: string;
}
export interface PrimaryResponse {
  reaffirm: boolean;
  rows: Disposition[];
}
export interface CouncilAttempt {
  id: string;
  stage: CouncilStage;
  role: ProviderRole | "gemini";
  started: number;
  /** Legacy attempts used a wall-clock deadline. Policy 3 uses review-wide active time. */
  deadline: number | null;
  activeMs?: number;
  durationMs?: number;
  status: "active" | "ok" | "invalid" | "interrupted" | "blocked" | "timeout" | "failed" | "cancelled";
  identity?: PlanningCallIdentity;
  usage?: { input: number; cachedInput: number; output: number; reasoning: number };
  usageComplete?: boolean;
}
/** What one round came to, kept when the next one starts. */
export type CouncilRound = Pick<CouncilProjection, "from" | "findings" | "responses" | "proposal" | "checks" | "outcome" | "final"> & {
  /** The final check of this round, if it got that far. */
  packet?: CouncilPreview;
};
export interface CouncilProjection {
  /** The most rounds this review may take. Missing on older ones, which have one. */
  rounds?: number;
  /** Rounds before the current one, whose findings and answers are the fields below. */
  earlier?: CouncilRound[];
  /** Where the current round begins in `attempts`. */
  from?: number;
  automatic?: true;
  checkingConnection?: true;
  original: PlanningProjection;
  packets: Partial<Record<CriticPhase, CouncilPreview>>;
  findings?: Finding[];
  final?: { verdicts: CriticVerdict[]; concerns: Finding[] };
  responses: Partial<Record<ProviderRole, PrimaryResponse>>;
  proposal?: { rows: Disposition[]; candidate: DocumentRevision | null };
  checks: Partial<Record<ProviderRole, { confirmed: boolean; review: PlanningReview }>>;
  outcome?: { confirmed: boolean; rows: Disposition[] };
  attempts: CouncilAttempt[];
  usedMs: number;
  /** Absent for the old one-hour budget. Null is an explicit unlimited review. */
  allowanceMs?: number | null;
  primaryAuthorized: boolean;
  recoveryFor?: string;
  paused?: boolean;
  subscriptionPause?: { resetAt: number | null };
  stage: CouncilStage | "authorize" | "recover" | "finish";
  reason?: string;
}

/** Only a mutually confirmed, reapproved correction may replace the original. */
export function effectivePlanning(run: RunProjection): PlanningProjection | undefined {
  const c = run.council;
  if (!c) return run.planning;
  const round = [...(c.earlier ?? []), c].findLast((r) => r.outcome?.confirmed && r.proposal?.candidate);
  if (!round) return c.original;
  const doc = round.proposal!.candidate!;
  return {
    ...c.original,
    documents: [doc],
    reviews: [round.checks.codex!.review, round.checks.claude!.review],
    issues: doc.unresolved,
    evidenceStatus: doc.claims.some((x) => x.status === "unsupported")
      ? "unsupported_claims"
      : "supplied_context"
  };
}

/** What Codex and Claude answer. Minor findings were only noted before there were rounds. */
export function askedFindings(c: CouncilProjection): Finding[] {
  return (c.findings ?? []).filter((f) => c.rounds || f.severity === "material");
}

/** Calls of the current round. A repair repeats a stage, and so does the next round. */
export function roundAttempts(c: CouncilProjection): CouncilAttempt[] {
  return c.attempts.slice(c.from ?? 0);
}

export interface OpenPoint {
  id: string;
  severity: Finding["severity"] | undefined;
  verdict: string;
  reason: string;
  newReason?: string;
  /** Gemini kept it open without anything new. Going around again would only repeat it. */
  repeated?: true;
}

/** What Gemini's latest final check left open: findings it still disputes, then new ones. */
export function openPoints(c: CouncilProjection): OpenPoint[] {
  const round = [...(c.earlier ?? []), c].findLast((r) => r.final);
  return [
    ...(round?.final?.verdicts ?? [])
      .filter((v) => v.verdict !== "addressed")
      .map(({ id, verdict, reason, newReason }) => {
        // Where Codex and Claude are split, one of them still shares Gemini's view.
        const split = round?.outcome?.rows.find((r) => r.id === id)?.decision === "unresolved";
        return {
          id,
          severity: round?.findings?.find((f) => f.id === id)?.severity,
          verdict,
          reason,
          ...(newReason ? { newReason } : {}),
          ...(newReason === "" && !split ? { repeated: true as const } : {})
        };
      }),
    ...(round?.final?.concerns ?? []).map((f) => ({ id: f.id, severity: f.severity, verdict: "new", reason: f.issue }))
  ];
}

/** A round was left, but everything material still open was only repeated. */
export function stoppedOnRepeat(c: CouncilProjection): boolean {
  const material = openPoints(c).filter((p) => p.severity === "material");
  return (
    c.stage === "finish" && !!c.final && (c.earlier?.length ?? 0) + 1 < (c.rounds ?? 1) &&
    material.length > 0 && material.every((p) => p.repeated)
  );
}

/**
 * What Gemini gave up without the answer being corrected for it. It may have been
 * convinced or have given in, so it is not shown as if it had been fixed.
 */
export function withdrawnPoints(c: CouncilProjection) {
  return [...(c.earlier ?? []), c].flatMap((round) =>
    (round.final?.verdicts ?? []).flatMap((v) => {
      const decision = round.outcome?.rows.find((r) => r.id === v.id)?.decision;
      return v.verdict === "addressed" && decision && decision !== "accept" ? [{ id: v.id, reason: v.reason }] : [];
    })
  );
}

export function councilStatus(c: CouncilProjection): string {
  if (c.reason) return c.reason;
  if (c.paused) return "Resume saved work";
  const round = (c.earlier?.length ?? 0) + 1;
  if (c.final) {
    const open = openPoints(c);
    const after = round > 1 ? ` after ${round} rounds` : "";
    const unresolved = c.outcome?.rows.filter((r) => r.decision === "unresolved").length;
    return [
      !c.outcome?.confirmed ? "Unconfirmed primary response" : unresolved ? unresolved + " unresolved" : "",
      (!open.length
        ? "Gemini marked all addressed"
        : `Gemini left ${open.length} ${open.some((p) => p.severity === "material") ? "open" : "minor"}`) + after
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return (round > 1 && c.stage !== "finish" ? `Round ${round} of ${c.rounds} · ` : "") + stageStatus(c);
}

function stageStatus(c: CouncilProjection) {
  if (c.stage === "finish") return c.findings?.length ? "Minor comments only" : "No findings";
  if (c.stage === "authorize")
    return c.automatic ? "Starting independent reviews" : "Awaiting primary approval";
  if (c.stage === "recover") return "Recovery decision required";
  if (c.stage === "critique" || c.stage === "final") {
    const name = c.stage === "critique" ? "critique" : "final check";
    const packet = c.packets[c.stage];
    if (!packet && c.automatic) return "Checking Gemini readiness for " + name;
    if (!packet) return "Preview " + name;
    if (packet.route === "manual") return "Import " + name;
    return c.stage === "critique" ? "Gemini is reviewing the answer" : `Gemini is checking the ${c.rounds ? "" : "final "}response`;
  }
  if (c.stage === "reconcile") return "Codex is reconciling the findings";
  const reviewer = c.stage.endsWith("codex") ? "Codex" : "Claude";
  return (
    reviewer +
    (c.stage.startsWith("respond:") ? " is reviewing Gemini’s findings" : " is checking the proposed response")
  );
}

function roundSummary(r: CouncilRound): string[] {
  return [
    ...(["codex", "claude"] as const).flatMap((role) => {
      const confirmation = r.checks[role];
      return confirmation
        ? [
            role +
              (confirmation.confirmed ? " confirmed " : " refused ") +
              confirmation.review.revision +
              " · " +
              confirmation.review.rationale
          ]
        : [];
    }),
    r.outcome
      ? r.outcome.confirmed
        ? "Primary responses confirmed"
        : "Unconfirmed response · original answer retained"
      : "",
    ...[...(r.findings ?? []), ...(r.final?.concerns ?? [])].map((f) => {
      const row = r.outcome?.rows.find((item) => item.id === f.id);
      const verdict = r.final?.verdicts.find((v) => v.id === f.id);
      return [
        f.id + " · " + f.severity + " · " + f.issue,
        f.consequence,
        f.correction,
        f.references.map((ref) => ref.id + " " + (ref.quote || ref.omission)).join(", "),
        ...(["codex", "claude"] as const).map((role) => {
          const reply = r.responses[role]?.rows.find((item) => item.id === f.id);
          return reply ? role + " · " + reply.decision + " · " + reply.reason : "";
        }),
        row ? row.decision + " · " + row.reason : f.severity === "material" ? "Open" : "",
        verdict ? "Gemini · " + verdict.verdict + " · " + verdict.reason : r.final ? "New open critic note" : "",
        verdict?.newReason && verdict.verdict !== "addressed" ? "New · " + verdict.newReason : ""
      ]
        .filter(Boolean)
        .join("\n");
    })
  ].filter(Boolean);
}

export function councilSummary(run: RunProjection): string {
  const c = run.council!;
  const manual = Object.values(c.packets).some((p) => p.route === "manual");
  return [
    "Council · " + councilStatus(c),
    "Source " + run.goal!.council!.runId + " · " + run.goal!.council!.revision,
    c.attempts.length + ` of ${councilBudget(c.rounds).combined} calls reserved · ` + c.usedMs + " ms of provider work",
    ...[...Object.values(c.packets), ...(c.earlier ?? []).flatMap((r) => r.packet ?? [])].map(
      (packet) => packet.phase + " · " + packet.route + " · requested " + packet.model
    ),
    c.automatic
      ? "Automatic Council enabled at the start of Deep review"
      : manual
        ? "Manual exchange. Origin, isolation, billing and model unverified."
        : "Automated critic",
    ...(c.earlier ?? []).flatMap((r, index) => [`Round ${index + 1}`, ...roundSummary(r)]),
    c.earlier ? "Round " + (c.earlier.length + 1) : "",
    ...roundSummary(c),
    stoppedOnRepeat(c) ? "No further round: Gemini repeated its objection without a new reason." : ""
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const GEMINI_GATES = {
  pinned: "The pinned Google-signed Antigravity CLI 1.6.4 for Apple silicon is missing or changed.",
  clean:
    "An environment override or an incompatible Antigravity preference prevents a subscription-only session.",
  native: "Native Google OAuth sign-in is unverified.",
  catalog: "Exact Gemini Neon selection is unavailable.",
  quota: "Positive Gemini weekly and five-hour allowance is unverified.",
  subscription: "The active Antigravity session has not confirmed Google AI Pro.",
  noCredits: "Could not verify that AI credit overages are off for this session.",
  isolation:
    "No proof of an empty agent context without prior history, global instructions, hooks, plugins or external tools.",
  deny: "The private Antigravity session did not load the required tool restrictions.",
  privacy: "Prompt logging and telemetry isolation are unverified."
};
export interface CriticReadiness {
  resetAt?: number;
  fingerprint: string;
  blockers: string[];
  synthetic?: { at: string; model: string; runtime: string; passed: boolean };
}
/** Local to a single live call. Never serialized into prompts or stored events. */
export interface CallWatch {
  check(): void;
  progress(): void;
  waitForInput?(): () => void;
}
export interface CriticPort {
  /** A previously tested binding can identify the packet. It never authorizes a send. */
  cachedProof?(effort: CouncilSelection["effort"]): CriticReadiness | undefined;
  inspect(effort: CouncilSelection["effort"], signal?: AbortSignal): Promise<CriticReadiness>;
  synthetic(
    effort: CouncilSelection["effort"],
    fingerprint: string,
    signal?: AbortSignal
  ): Promise<CriticReadiness>;
  call(
    packet: CouncilPreview,
    attemptId: string,
    signal: AbortSignal,
    deadline: number | null,
    watch?: CallWatch
  ): Promise<{ output: string; identity: PlanningCallIdentity }>;
}
