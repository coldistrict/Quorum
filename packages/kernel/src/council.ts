import {
  COUNCIL_MINUTES,
  PRIMARY_MINUTES,
  GEMINI_GATES,
  PROVIDER_ROLES,
  askedFindings,
  councilBudget,
  effectivePlanning,
  geminiMinutes,
  openPoints,
  planningElapsedMs,
  reviewsForDocument,
  roundAttempts,
  type CouncilAttempt,
  type CouncilPolicy,
  type CouncilPreview,
  type CouncilProjection,
  type CouncilStage,
  type Disposition,
  type DocumentRevision,
  type Finding,
  type GoalPacket,
  type PlanningCallIdentity,
  type PlanningProjection,
  type PlanningReview,
  type ProviderRole,
  type RunProjection,
  type StoredEvent
} from "@collab/contracts";
import { canonicalJson, digest } from "./canonical.ts";
import { assessDocument, documentDigest, validateDocument, validateReview } from "./documents.ts";
import {
  bounded,
  councilPacket,
  councilSource,
  criticReply,
  exactRows,
  fields,
  requireCouncil as check,
  safeText
} from "./council-packet.ts";

export const COUNCIL_MS = COUNCIL_MINUTES * 60_000;
const LEGACY_ATTEMPT_MS = 6 * 60_000;

/** Use the immutable policy and stage, never a provider-supplied timeout. */
export function councilDeadline(policy: CouncilPolicy, stage: CouncilStage, started: number, usedMs: number) {
  check(policy === 1 || policy === 2 || policy === 3, "Invalid Council policy");
  check(Object.hasOwn(reserve, stage) && Number.isSafeInteger(started), "Invalid Council attempt");
  if (policy === 3) return null;
  check(Number.isSafeInteger(usedMs) && usedMs >= 0 && usedMs < COUNCIL_MS, "Council time allowance exhausted");
  const minutes = councilRole(stage) === "gemini" ? geminiMinutes(policy) : PRIMARY_MINUTES;
  const cap = policy === 1 ? LEGACY_ATTEMPT_MS : minutes * 60_000;
  const deadline = started + Math.min(cap, COUNCIL_MS - usedMs);
  check(Number.isSafeInteger(deadline), "Invalid Council deadline");
  return deadline;
}

export function withinDeadline(policy: CouncilPolicy, now: number, deadline: number | null) {
  if (deadline === null) return policy === 3;
  return policy === 1 ? now <= deadline : now < deadline;
}
export const councilId = (runId: string, revision: string) =>
  "run_" + digest({ runId, revision, workflow: "council" });

export function councilOrigin(source: RunProjection, createdAt: string) {
  const p = source.planning;
  const parent = source.goal;
  const doc = p?.documents.at(-1);
  check(
    p &&
      parent?.workflow === "planning" &&
      parent.planningProfile === "deep" &&
      source.completedAt &&
      source.state === "completed_consensus" &&
      p.debateStop &&
      doc &&
      assessDocument(p, parent.completionEvidence).status === "ready" &&
      documentDigest(doc) === doc.revision,
    "Council requires a completed, approved Deep review"
  );
  const reviews = reviewsForDocument(p, doc);
  check(
    reviews.length === 2 &&
      reviews.every((r) => r.verdict === "approved" && !r.objections.some((o) => o.severity === "material")),
    "Two current approvals required"
  );
  // Older automatic sources may have repeated the same required line.
  const required = parent.autoCouncil ? [...new Set(parent.completionEvidence)] : parent.completionEvidence;
  for (const row of [doc, ...reviews]) {
    exactRows(row.conditions, required, "condition");
    check(
      row.conditions.every((c) => c.status === "met"),
      "Every requirement must be met"
    );
  }
  const runId = councilId(source.runId, doc.revision);
  const models = { ...parent.planningModels };
  for (const role of PROVIDER_ROLES) {
    const identity = p.steps.findLast((s) => s.phase === "model_identity" && s.role === role)?.output as
      | PlanningCallIdentity
      | undefined;
    if (identity) {
      check(
        ["high", "medium", "xhigh"].includes(identity.effort) && identity.model && identity.model !== "default"
      );
      models[role] = { model: identity.model, effort: identity.effort as "high" | "medium" | "xhigh" };
    }
  }
  const calls = councilBudget(parent.autoCouncil?.rounds);
  const council = councilSource(parent, doc.revision, p.answers.length);
  // Manual Council on an old result is a fresh disclosure. Do not turn its old
  // planning default into a user-selected whole-review limit.
  const cap = parent.councilPolicy === 3 ? parent.stopConditions?.maxDurationMinutes : null;
  const remaining = cap == null ? null : Math.max(0,
    Math.round((cap + (p.extraMinutes ?? 0)) * 60_000) - planningElapsedMs(p));
  const base = {
    workflow: "council" as const,
    council,
    planningProfile: "deep" as const,
    planningModels: models,
    ...(parent.autoCouncil ? { autoCouncil: parent.autoCouncil } : {}),
    goal: parent.goal,
    workspace: parent.workspace,
    projectContext: parent.projectContext ?? null,
    ...(parent.projectName ? { projectName: parent.projectName } : {}),
    constraints: parent.constraints,
    completionEvidence: required,
    authority: {
      writableRoots: [],
      readableRoots: [],
      network: "off" as const,
      permissionPreset: "read_only" as const
    },
    stopConditions: { maxDurationMinutes: council.version !== 3 ? COUNCIL_MINUTES
      : remaining === null ? null : remaining / 60_000 },
    usefulWorkBudget: { perMaterialChallenge: 0, perProvider: calls.codex, combined: calls.combined }
  };
  const goal: GoalPacket = { ...base, runId, id: "goal_" + runId, createdAt, digest: digest(base) };
  const original: PlanningProjection = {
    context: p.context,
    contextNotes: [],
    answers: p.answers,
    documents: [doc],
    reviews,
    steps: [],
    extensionFocus: null,
    ...assessDocument(p, parent.completionEvidence)
  };
  return { goal, original };
}

export function councilRole(stage: CouncilStage) {
  return stage === "critique" || stage === "final" ? "gemini" : stage.endsWith(":claude") ? "claude" : "codex";
}
const reserve: Record<CouncilStage, number> = {
  critique: 7,
  "respond:codex": 6,
  "respond:claude": 5,
  reconcile: 4,
  "confirm:codex": 3,
  "confirm:claude": 2,
  final: 1
};
export function capacity(c: CouncilProjection, stage: CouncilStage) {
  const calls = councilBudget(c.rounds);
  if (c.attempts.length + reserve[stage] > calls.combined) return "Insufficient calls for the remaining stages";
  if (c.allowanceMs !== null && c.usedMs >= (c.allowanceMs ?? COUNCIL_MS)) return "Council time allowance exhausted";
  const role = councilRole(stage);
  if (c.attempts.filter((a) => a.role === role).length >= calls[role])
    return "Provider call limit reached";
  return "";
}

/**
 * Goes around once more with what is still open, if anything material is that
 * Gemini did not just repeat, and the review has a round, calls and time left for
 * it. Everything here follows from saved events alone, so a replay takes the same turns.
 */
function nextRound(c: CouncilProjection, open: Finding[]) {
  const done = (c.earlier?.length ?? 0) + 1;
  const repeated = c.final ? openPoints(c).filter((p) => p.repeated).map((p) => p.id) : [];
  if (
    done >= (c.rounds ?? 1) ||
    !open.some((f) => f.severity === "material" && !repeated.includes(f.id)) ||
    capacity(c, "respond:codex")
  )
    return false;
  const { findings, responses, proposal, checks, outcome, final, packets } = c;
  c.earlier = [
    ...(c.earlier ?? []),
    {
      from: c.from ?? 0,
      responses,
      checks,
      ...(findings ? { findings } : {}),
      ...(outcome ? { outcome } : {}),
      ...(proposal ? { proposal } : {}),
      ...(final ? { final } : {}),
      ...(packets.final ? { packet: packets.final } : {})
    }
  ];
  c.from = c.attempts.length;
  c.packets = { critique: packets.critique! };
  c.findings = open;
  c.responses = {};
  c.checks = {};
  delete c.proposal;
  delete c.outcome;
  delete c.final;
  c.stage = "respond:codex";
  return true;
}
/** What Gemini still disputes, with its reason, and its new concerns under numbers of their own. */
function stillOpen(c: CouncilProjection): Finding[] {
  const known = [...(c.earlier ?? []), c].flatMap((r) => r.findings ?? []);
  let last = Math.max(0, ...known.map((f) => Number(f.id.slice(1))));
  return openPoints(c).map(({ id, verdict, reason, newReason }) =>
    verdict === "new"
      ? { ...c.final!.concerns.find((f) => f.id === id)!, id: "F" + ++last }
      : { ...c.findings!.find((f) => f.id === id)!, followUp: [reason, newReason].filter(Boolean).join("\n") }
  );
}

function checkRows(rows: Disposition[], ids: string[]) {
  exactRows(rows, ids);
  for (const r of rows) {
    fields(r, "id decision reason");
    check(["accept", "reject", "unresolved"].includes(r.decision));
    bounded(r.reason, 900);
    check(
      !/\b(?:codex|claude|gpt-\d|opus|anthropic|openai)\b|\/(?:Users|home|private|tmp)\//i.test(r.reason),
      "Remove private attribution from public reasons"
    );
  }
}
function paired(c: CouncilProjection) {
  return c.responses.codex!.rows.map((a) => {
    const b = c.responses.claude!.rows.find((row) => row.id === a.id)!;
    const decision =
      a.decision === "reject" && b.decision === "reject" ? ("reject" as const) : ("unresolved" as const);
    return { id: a.id, decision, reason: [...new Set([a.reason, b.reason])].sort().join(" / ") };
  });
}
function validateContent(doc: any, required: string[]) {
  fields(doc, "title body assumptions nextSteps claims conditions dispositions changes unresolved");
  for (const key of [
    "assumptions",
    "nextSteps",
    "changes",
    "unresolved",
    "claims",
    "conditions",
    "dispositions"
  ]) {
    check(Array.isArray(doc[key]) && doc[key].length <= 256);
  }
  for (const item of doc.claims) fields(item, "text evidenceIds status");
  for (const item of doc.conditions) fields(item, "condition status reason");
  for (const item of doc.dispositions) fields(item, "objectionId disposition reason");
  exactRows(doc.conditions, required, "condition");
}

/** The same reducer checks fresh and replayed results. Raw provider envelopes are never persisted. */
function primaryResult(run: RunProjection, a: CouncilAttempt, output: any, ts: string) {
  const c = run.council!;
  const role = a.role as ProviderRole;
  const ids = askedFindings(c).map((f) => f.id);
  // The answer both last agreed on, which an earlier round may have changed.
  const original = effectivePlanning(run)!.documents[0]!;
  const required = run.goal!.completionEvidence;
  const evidence = c.original.context.map((e) => e.id);
  check(Buffer.byteLength(canonicalJson(output)) <= 384 * 1024, "Primary reply exceeds document limits");
  safeText(output, c.packets.critique?.format ?? 1);
  if (a.stage.startsWith("respond:")) {
    fields(output, "reaffirm rows");
    check(typeof output.reaffirm === "boolean");
    checkRows(output.rows, ids);
    c.responses[role] = output;
    if (role === "codex") {
      c.stage = "respond:claude";
      return;
    }
    const rows = paired(c);
    if (rows.every((row) => row.decision === "reject") && c.responses.codex!.reaffirm && output.reaffirm) {
      c.outcome = { confirmed: true, rows };
      c.stage = "final";
    } else c.stage = "reconcile";
    return;
  }
  if (a.stage === "reconcile") {
    fields(output, "rows document");
    checkRows(output.rows, ids);
    const changed = output.rows.some((r: Disposition) => r.decision === "accept");
    check(changed === (output.document !== null), "An accepted correction requires a changed document");
    let candidate: DocumentRevision | null = null;
    if (changed) {
      validateContent(output.document, required);
      candidate = {
        ...output.document,
        schemaVersion: 1,
        revision: documentDigest(output.document),
        author: "codex",
        number: original.number + 1,
        createdAt: ts
      } as DocumentRevision;
      validateDocument(candidate, required, evidence);
      check(
        candidate.body.trim() !== original.body.trim() && candidate.revision !== original.revision,
        "An accepted correction must change the body"
      );
    }
    c.proposal = { candidate, rows: output.rows };
    c.stage = "confirm:codex";
    return;
  }
  fields(output, "revision responseDigest confirmed verdict conditions objections rationale");
  const { confirmed, revision, responseDigest, verdict, conditions, objections, rationale } = output;
  const doc = c.proposal!.candidate ?? original;
  check(
    typeof confirmed === "boolean" && revision === doc.revision && responseDigest === digest(c.proposal!.rows),
    "Confirmation does not match the candidate and public response"
  );
  const review: PlanningReview = {
    reviewer: role,
    contextVersion: c.original.answers.length,
    revision,
    verdict,
    conditions,
    objections,
    rationale
  };
  validateReview(review, doc, required, evidence);
  exactRows(conditions, required, "condition");
  for (const item of conditions) fields(item, "condition status reason");
  check(objections.length <= 64);
  for (const item of objections) fields(item, "id severity issue correction evidenceIds");
  check(
    verdict !== "needs_input" &&
      (!confirmed ||
        (verdict === "approved" &&
          conditions.every((r: any) => r.status === "met") &&
          doc.conditions.every((r) => r.status === "met"))),
    "Full approval required to confirm"
  );
  c.checks[role] = { confirmed, review };
  if (role === "codex") {
    c.stage = "confirm:claude";
    return;
  }
  c.outcome =
    confirmed && c.checks.codex!.confirmed
      ? { confirmed: true, rows: c.proposal!.rows }
      : { confirmed: false, rows: paired(c) };
  if (c.automatic && !c.outcome.confirmed) {
    if (nextRound(c, c.findings!)) return;
    c.stage = "finish";
    c.reason = c.rounds
      ? "The reviewers did not agree. The last agreed answer stands."
      : "The reviewers did not agree. The original answer stands and Gemini received no final response.";
  } else c.stage = "final";
}

function receive(run: RunProjection, raw: string) {
  const c = run.council!;
  check(c.stage === "critique" || c.stage === "final");
  const reply = criticReply(raw, c.packets[c.stage]!, c.findings?.map((f) => f.id) ?? []);
  if (reply.phase === "critique") {
    c.findings = reply.findings;
    c.stage = reply.findings.some((f) => f.severity === "material") ? "authorize" : "finish";
  } else {
    c.final = { verdicts: reply.verdicts, concerns: reply.concerns };
    if (!nextRound(c, stillOpen(c))) c.stage = "finish";
  }
}
function approve(run: RunProjection, packet: CouncilPreview) {
  const c = run.council!;
  check(
    (c.stage === "critique" || c.stage === "final") &&
      packet.phase === c.stage &&
      !c.packets[c.stage] &&
      !roundAttempts(c).some((a) => a.stage === c.stage),
    "This exchange is already reserved"
  );
  if (c.automatic) {
    check(
      [2, 3, 4].includes(packet.format!) &&
        packet.route === "automatic" &&
        packet.effort === run.goal!.autoCouncil!.effort &&
        packet.evidence.length === 0 &&
        (c.stage === "critique" ||
          (c.outcome?.confirmed && packet.readiness === c.packets.critique?.readiness)),
      "Outside the automatic review authorized at start"
    );
  }
  const expected = councilPacket(run, c.stage, packet, packet.readiness, packet.format ?? 1);
  check(digest(expected) === digest(packet), "Disclosure changed. Review a fresh preview.");
  c.packets[c.stage] = packet;
}

const criticIssues = {
  format: "Gemini did not return a single valid JSON object.",
  reference: "The Gemini reply did not match this packet or phase.",
  citation: "Gemini cited unavailable evidence or did not quote the supplied text exactly.",
  schema: "The Gemini reply did not match the required fields or limits."
} as const;

export function criticIssue(error: unknown): keyof typeof criticIssues {
  const reason = error instanceof Error ? error.message : "";
  if (reason.startsWith("Incomplete or invalid JSON")) return "format";
  if (reason.startsWith("Wrong packet")) return "reference";
  if (/citation|document omission/i.test(reason)) return "citation";
  return "schema";
}
function result(run: RunProjection, event: StoredEvent, a: CouncilAttempt) {
  const c = run.council!;
  const p = event.payload as any;
  const hasIssue = Object.hasOwn(p, "issue");
  const timed = run.goal!.council!.version === 3;
  const held = Object.hasOwn(p, "resetAt");
  fields(p, "id status output identity usage usageComplete" + (timed ? " activeMs" : "") +
    (hasIssue ? " issue" : "") + (held ? " resetAt" : ""));
  if (held) {
    check(timed && a.role !== "gemini" && p.status === "blocked" && p.identity === null &&
      p.usage === null && p.usageComplete === false && (p.resetAt === null ||
        (Number.isSafeInteger(p.resetAt) && p.resetAt > 0 && p.resetAt < 8.64e15)));
  }
  if (hasIssue)
    check(
      a.role === "gemini" &&
        p.status === "invalid" &&
        typeof p.issue === "string" &&
        Object.hasOwn(criticIssues, p.issue)
    );
  check(
    p.id === a.id &&
      ["ok", "blocked", "invalid", "failed", "timeout", "interrupted", "cancelled"].includes(p.status)
  );
  a.status = p.status;
  const uncertain = a.status === "interrupted" || a.status === "timeout";
  if (timed) {
    check(Number.isSafeInteger(p.activeMs) && p.activeMs >= (a.activeMs ?? 0) &&
      Number.isSafeInteger(c.usedMs + p.activeMs) &&
      (c.allowanceMs === null || c.usedMs + p.activeMs <= c.allowanceMs!), "Invalid Council active time");
    check(p.status !== "ok" || c.allowanceMs === null || c.usedMs + p.activeMs < c.allowanceMs!,
      "Review time limit reached");
    a.durationMs = p.activeMs as number;
    delete a.activeMs;
  } else {
    a.durationMs = uncertain
      ? a.deadline! - a.started
      : Math.max(0, Math.min(Date.parse(event.ts), a.deadline!) - a.started);
  }
  c.usedMs += a.durationMs;
  if (p.identity) {
    fields(p.identity, p.identity.reported ? "model effort reported" : "model effort");
    const { model, effort, reported } = p.identity as PlanningCallIdentity;
    bounded(model, 120);
    bounded(effort, 20);
    if (reported) fields(reported, reported.effort === undefined ? "model" : "model effort");
    const expected =
      a.role === "gemini" ? c.packets[a.stage as "critique" | "final"] : run.goal!.planningModels?.[a.role];
    check(
      (!expected || (expected.model === model && expected.effort === effort)) &&
        (!reported ||
          (reported.model === model && (reported.effort === undefined || reported.effort === effort))),
      "Provider identity drift"
    );
    safeText(p.identity);
    a.identity = p.identity;
  }
  if (p.usage) {
    fields(p.usage, "input cachedInput output reasoning");
    check(Object.values(p.usage).every((n) => Number.isSafeInteger(n) && Number(n) >= 0));
    check(typeof p.usageComplete === "boolean");
    a.usage = p.usage;
    a.usageComplete = p.usageComplete;
  }
  if (p.status === "ok") {
    check(withinDeadline(run.goal!.council!.version, Date.parse(event.ts), a.deadline), "Council deadline elapsed");
    if (a.role === "gemini") receive(run, p.output);
    else primaryResult(run, a, p.output, event.ts);
    return;
  }
  check(p.output === null);
  if (held && !capacity(c, a.stage)) {
    c.subscriptionPause = { resetAt: p.resetAt };
    c.paused = true;
    return;
  }
  const repairable =
    a.role !== "gemini" &&
    ["invalid", "interrupted", "timeout"].includes(a.status) &&
    (!timed || a.status === "invalid") &&
    c.attempts.filter((x) => x.role === a.role && x.status !== "ok").length === 1 &&
    !capacity(c, a.stage);
  if (repairable) {
    if (uncertain) c.stage = "recover";
    return;
  }
  c.reason = hasIssue
    ? criticIssues[p.issue as keyof typeof criticIssues] + " No further calls."
    : a.status === "cancelled"
      ? timed ? "Call stopped. No replacement sent. The last approved answer is saved." : "Cancelled by user"
      : a.status === "blocked"
        ? a.role +
          " blocked. Check subscription allowance, frozen model availability and system resources. No further calls."
        : a.role + " · " + a.stage + " · " + a.status + ". No further calls.";
  c.stage = "finish";
}

export function applyCouncil(run: RunProjection, event: StoredEvent) {
  const p = event.payload as any;
  check(!run.completedAt && Number.isFinite(Date.parse(event.ts)));
  if (event.type === "goal_set") {
    const automatic = !!p.goal?.autoCouncil;
    fields(p, automatic ? "goal original" : "goal original packet");
    check(
      event.actor === (automatic ? "coordinator" : "user") &&
        !run.goal &&
        (p.goal.council.version === 1 || p.goal.council.version === 2 || p.goal.council.version === 3) &&
        p.goal.workflow === "council"
    );
    const { id, runId, createdAt, digest: savedDigest, ...base } = p.goal;
    check(digest(base) === savedDigest, "Invalid Council goal digest");
    const minutes = p.goal.stopConditions?.maxDurationMinutes;
    const active = p.goal.council.version === 3;
    if (active) check(minutes === null || (Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440));
    run.goal = p.goal;
    run.council = {
      ...(active ? { allowanceMs: minutes === null ? null : Math.round(minutes * 60_000) } : {}),
      ...(automatic ? { automatic: true as const } : {}),
      ...(p.goal.autoCouncil?.rounds ? { rounds: p.goal.autoCouncil.rounds } : {}),
      original: p.original,
      packets: {},
      responses: {},
      checks: {},
      attempts: [],
      usedMs: 0,
      primaryAuthorized: false,
      stage: "critique"
    };
    if (!automatic) approve(run, p.packet);
  } else {
    const c = run.council!;
    const a = c.attempts.at(-1);
    const active = a?.status === "active";
    if (event.type === "review_clock") {
      fields(p, "id activeMs");
      check(active && a.deadline === null && c.allowanceMs != null && p.id === a.id &&
        event.actor === "coordinator" && Number.isSafeInteger(p.activeMs) &&
        p.activeMs >= (a.activeMs ?? 0) && c.usedMs + p.activeMs <= c.allowanceMs);
      a.activeMs = p.activeMs;
      return run;
    }
    check(!active || event.type === "council_result", "Attempt is in flight");
    check(
      !c.paused || event.type === "council_authorized" || event.type === "council_finished",
      "Resume the saved Council review first"
    );
    const automaticReset = c.paused && c.subscriptionPause?.resetAt != null &&
      Date.parse(event.ts) >= c.subscriptionPause.resetAt && event.actor === "coordinator";
    const user =
      (event.type === "council_finished" && p.outcome === "cancelled") ||
      event.type === "council_import" ||
      (event.type === "council_consent" && !c.automatic) ||
      (event.type === "council_authorized" && !automaticReset && (!c.automatic || c.paused || c.stage !== "authorize"));
    check(event.actor === (user ? "user" : "coordinator"), "Council actor forbidden");
    switch (event.type) {
      case "council_check_started":
        fields(p, "stage");
        check(
          c.automatic &&
            !c.checkingConnection &&
            c.stage === p.stage &&
            (c.stage === "critique" || c.stage === "final") &&
            !c.packets[c.stage] &&
            !roundAttempts(c).some((x) => x.stage === c.stage)
        );
        c.checkingConnection = true;
        break;
      case "council_paused":
        if (Object.hasOwn(p, "resetAt")) {
          fields(p, "stage resetAt");
          check(run.goal?.council?.version === 3 && (p.resetAt === null ||
            (Number.isSafeInteger(p.resetAt) && p.resetAt > 0 && p.resetAt < 8.64e15)));
          c.subscriptionPause = { resetAt: p.resetAt };
        } else fields(p, "stage");
        check(!c.checkingConnection);
        check(c.stage === p.stage && !c.paused && !["recover", "finish"].includes(c.stage));
        check(c.stage !== "authorize" || c.automatic);
        if (c.stage === "critique" || c.stage === "final") {
          check(!roundAttempts(c).some((x) => x.stage === c.stage));
          check(c.automatic || c.packets[c.stage]?.route === "automatic");
          // No claim exists. Rebuild and validate the unsent packet on resume.
          delete c.packets[c.stage];
          if (c.automatic) c.paused = true;
        } else c.paused = true;
        break;
      case "council_consent":
        fields(p, "packet");
        approve(run, p.packet);
        delete c.checkingConnection;
        break;
      case "council_import":
        fields(p, "raw");
        check((c.stage === "critique" || c.stage === "final") && c.packets[c.stage]?.route === "manual");
        receive(run, p.raw);
        break;
      case "council_authorized":
        fields(p, "stage binding");
        check(
          p.stage === c.stage && p.binding === digest({ runId: run.runId, seq: event.seq - 1, stage: c.stage })
        );
        if (c.paused) { delete c.paused; delete c.subscriptionPause; }
        else if (c.stage === "authorize") {
          c.primaryAuthorized = true;
          c.stage = "respond:codex";
        } else {
          check(c.stage === "recover" && a && a.role !== "gemini");
          c.recoveryFor = a.id;
          c.stage = a.stage;
        }
        break;
      case "council_claimed": {
        fields(p, "stage role id started deadline status");
        const policy = run.goal!.council!.version;
        const claimed = Date.parse(event.ts);
        check(
          !c.paused &&
            c.stage !== "authorize" &&
            c.stage !== "finish" &&
            c.stage !== "recover" &&
            p.stage === c.stage &&
            p.role === councilRole(c.stage) &&
            Number.isSafeInteger(p.started) &&
            p.started <= claimed &&
            p.deadline === councilDeadline(policy, c.stage, p.started, c.usedMs) &&
            // V1 permitted claims after a shortened window, but never dispatched them.
            (policy === 1 ? claimed - p.started < LEGACY_ATTEMPT_MS : policy === 3 || claimed < p.deadline) &&
            p.status === "active" &&
            /^attempt_[a-f0-9-]{36}$/.test(p.id) &&
            !c.attempts.some((x) => x.id === p.id),
          "Invalid Council claim"
        );
        const reason = capacity(c, c.stage);
        check(!reason, reason);
        if (c.stage === "critique" || c.stage === "final")
          check(c.packets[c.stage]?.route === "automatic" && !roundAttempts(c).some((x) => x.stage === c.stage));
        else check(c.primaryAuthorized);
        c.attempts.push(p);
        break;
      }
      case "council_result":
        check(active, "Stale Council result");
        result(run, event, a);
        break;
      case "council_finished": {
        const stopped = Object.hasOwn(p, "issue");
        fields(p, stopped ? "outcome issue" : "outcome");
        if (stopped) {
          const reasons = {
            ...GEMINI_GATES,
            drift: "The Gemini session changed, so the final response was not sent.",
            resources: "System resources are low. The review stopped before contacting Gemini.",
            readiness:
              "Gemini unavailable. Check Antigravity, subscription allowance and the selected model. No further calls.",
            connection: "The Gemini connection check failed. No project content was sent.",
            disclosure: "The public packet failed privacy or size checks. No further exchange.",
            interrupted: "Automatic review interrupted before dispatch. No calls were repeated."
          };
          check(
            c.automatic &&
              p.outcome === "failed" &&
              typeof p.issue === "string" &&
              Object.hasOwn(reasons, p.issue) &&
              ["critique", "final", "authorize"].includes(c.stage)
          );
          c.reason = reasons[p.issue as keyof typeof reasons];
          c.stage = "finish";
        }
        if (
          c.stage !== "authorize" &&
          c.stage !== "recover" &&
          c.stage !== "finish" &&
          p.outcome === "failed"
        ) {
          const reason = capacity(c, c.stage);
          check(reason, "Capacity remains");
          c.reason = reason;
          c.stage = "finish";
        }
        const cancelled = p.outcome === "cancelled";
        check(
          cancelled || (c.stage === "finish" && p.outcome === (c.reason ? "failed" : "completed_consensus")),
          "Premature Council completion"
        );
        if (cancelled) c.reason = "Cancelled by user · no further exchange";
        c.stage = "finish";
        delete c.checkingConnection;
        delete c.paused;
        run.state = p.outcome;
        run.completedAt = event.ts;
        return run;
      }
      default:
        throw new Error("Council rejects non-Council events");
    }
  }
  const c = run.council!;
  run.state =
    c.paused ||
    c.stage === "recover" ||
    (!c.automatic &&
      (c.stage === "authorize" ||
        ((c.stage === "critique" || c.stage === "final") && c.packets[c.stage]?.route !== "automatic")))
      ? "waiting_user"
      : "verifying";
  return run;
}
