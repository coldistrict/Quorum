import { getPlanningLimits, reviewsForDocument, type ProviderRole, type RunProjection } from "@collab/contracts";
import { PROVIDER_NAME } from "./ui.tsx";

export type StageStatus = "done" | "active" | "pending" | "partial";
interface StageItem {
  role: ProviderRole;
  status: StageStatus;
}
export interface Stage {
  key: string;
  label: string;
  items: StageItem[];
  status: StageStatus;
}
/** One provider call that is running now. */
export interface RunningCall {
  role: ProviderRole;
  stage: string;
  startedAt: string | null;
}

export const ROLES: ProviderRole[] = ["codex", "claude"];

/** One name for each kind of call, wherever it is shown. */
export const PHASE_NAME: Record<string, string> = {
  proposal: "Independent draft",
  cross_review: "Cross-review",
  synthesis: "Combined draft",
  review: "Final review",
  revision: "Revision",
};

/** The steps of a review of the person's own document. */
export const suppliedLabel = (review: boolean, version: number) =>
  !review ? "Suggested changes" : version > 1 ? "Check of the changes" : "First review";

function challengeRound(key: string) {
  return Number(key.match(/(?:^|\|)cross:(?:codex|claude):(\d+)$/)?.[1] ?? 1);
}

/** Who answered each challenge round. Both write at once, so either can be first. */
function challengeRounds(run: RunProjection): Array<{ context: number; answered: Set<ProviderRole> }> {
  const rounds = new Map<string, { context: number; answered: Set<ProviderRole> }>();
  for (const step of run.planning!.steps) {
    if (step.phase !== "cross_review") continue;
    const context = Number(step.key.split("|")[0]);
    const id = `${context}:${challengeRound(step.key)}`;
    if (!rounds.has(id)) rounds.set(id, { context, answered: new Set() });
    rounds.get(id)!.answered.add(step.role);
  }
  return [...rounds.values()];
}
export const completedRounds = (run: RunProjection) =>
  challengeRounds(run).filter(({ answered }) => answered.size === ROLES.length).length;

// A clarification restarts the local round keys. As in the runner, a round
// that either provider answered was started, even if the other was interrupted.
const priorRounds = (run: RunProjection, before: number) =>
  challengeRounds(run).filter(({ context }) => context < before).length;

export function challengeLabel(run: RunProjection, key: string) {
  if (run.goal?.planningProfile !== "deep") return PHASE_NAME.cross_review!;
  return `Challenge round ${priorRounds(run, Number(key.split("|")[0])) + challengeRound(key)}`;
}

const STOPPED = ["paused", "cancelled", "failed", "preflight_blocked", "billing_integrity_unknown"];

/**
 * What is finished, what is running and what is still to come. Codex and
 * Claude can each have one call running, usually on the same stage; after a
 * shortage of memory they take turns. A clarification restarts drafts and
 * reviews, but a posted document is reused for the new reviews.
 */
export function planningStages(run: RunProjection): { stages: Stage[]; running: RunningCall[]; now: string | null } {
  const p = run.planning!;
  const prefix = `${p.answers.length}|`;
  const done = new Set(
    p.steps
      .filter((s) => s.key.startsWith(prefix) && !["usage", "provider_response"].includes(s.phase))
      .map((s) => s.key.slice(prefix.length)),
  );
  for (const doc of p.documents) {
    done.add(`document:${doc.number}`);
    for (const review of reviewsForDocument(p, doc)) done.add(`review:${doc.number}:${review.reviewer}`);
  }
  // A worker can be left "working" by a crash or a question, so a stopped
  // review never counts one as running.
  const stopped = run.actions.length > 0 || Boolean(run.completedAt) || STOPPED.includes(run.state);
  const waiting = new Set(stopped ? [] : ROLES.filter((role) => run.workers[role].state === "working"));
  const activity = (role: ProviderRole) => run.workers[role].activity ?? "";

  const running: Array<RunningCall & { one: string; both: string }> = [];
  const start = (role: ProviderRole, stage: string, one: string, both = one.replace(/^is /, "are ")) => {
    waiting.delete(role);
    running.push({ role, stage, startedAt: run.workers[role].startedAt, one, both });
  };
  const stages: Stage[] = [];
  const push = (key: string, label: string, phase: string, items: Array<[ProviderRole, string]>, one: string, both?: string) => {
    const entries = items.map(([role, step]): StageItem => {
      if (done.has(step)) return { role, status: "done" };
      if (!waiting.has(role) || activity(role) !== phase) return { role, status: "pending" };
      start(role, label, one, both);
      return { role, status: "active" };
    });
    const some = (status: StageStatus) => entries.some((entry) => entry.status === status);
    const status = entries.every((entry) => entry.status === "done") ? "done"
      : some("active") ? "active" : some("done") ? "partial" : "pending";
    stages.push({ key, label, items: entries, status });
  };

  const supplied = Boolean(run.goal?.document);
  if (!supplied) push("proposal", "Independent drafts", "proposal", ROLES.map((role) => [role, `proposal:${role}`]),
    "is writing an independent draft", "are writing independent drafts");

  const deep = run.goal?.planningProfile === "deep";
  const previous = deep ? priorRounds(run, p.answers.length) : 0;
  const activeRounds = [...waiting].map((role) => Number(activity(role).match(/^cross_review:(\d+)$/)?.[1] ?? 1));
  const rounds = Math.min(
    getPlanningLimits(run.goal?.planningProfile).maxRounds - previous,
    Math.max(1, ...activeRounds, ...Array.from(done, challengeRound)),
  );
  for (let round = 1; !supplied && round <= rounds; round++) {
    const suffix = round > 1 ? `:${round}` : "";
    const label = deep ? `Challenge round ${previous + round}` : PHASE_NAME.cross_review!;
    const where = deep ? ` in ${label.toLowerCase()}` : "";
    push(`cross${suffix}`, label, `cross_review${suffix}`, ROLES.map((role) => [role, `cross:${role}${suffix}`]),
      (round > 1 ? "is answering objections" : "is reviewing the other draft") + where,
      (round > 1 ? "are answering objections" : "are reviewing each other’s drafts") + where);
  }

  const documents = p.documents;
  const writer = (n: number) => { const by = documents[n - 1]?.author; return by === "owner" ? undefined : by; };
  const author = writer(1) ?? ROLES.find((role) => activity(role) === "synthesis") ?? "codex";
  if (!supplied) push("synthesis", PHASE_NAME.synthesis!, "synthesis", [[author, "document:1"]], "is combining the drafts");
  // A revision is posted only when it is finished, so the next one shows as
  // soon as its author starts on it.
  const revising = documents.length ? [...waiting].find((role) => activity(role) === "revision") : undefined;
  const count = Math.max(documents.length, 1) + (revising ? 1 : 0);
  for (let n = 1; n <= count; n++) {
    if (n > 1) {
      push(`revision:${n}`, supplied ? suppliedLabel(false, n) : `${PHASE_NAME.revision} · v${n}`, "revision",
        [[writer(n) ?? revising ?? author, `document:${n}`]], supplied ? "is changing what the reviews objected to" : `is preparing version ${n}`);
    }
    const label = supplied ? suppliedLabel(true, n)
      : count > 1 ? `${PHASE_NAME.review} · v${n}` : PHASE_NAME.review!;
    push(`review:${n}`, label, "review", ROLES.map((role) => [role, `review:${n}:${role}`]),
      supplied ? n > 1 ? "is checking the changes" : "is reviewing your document" : `is reviewing version ${n}`);
  }
  for (const role of [...waiting]) start(role, "Working", "is working");

  running.sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
  const [first, second] = running;
  const now = !first ? null
    : !second ? `${PROVIDER_NAME[first.role]} ${first.one}`
    : first.one === second.one ? `${PROVIDER_NAME[first.role]} and ${PROVIDER_NAME[second.role]} ${first.both}`
    : `${PROVIDER_NAME[first.role]} ${first.one}. ${PROVIDER_NAME[second.role]} ${second.one}`;
  return { stages, running: running.map(({ role, stage, startedAt }) => ({ role, stage, startedAt })), now };
}

/**
 * The provider whose call may still be finishing while the other one asks for
 * something. Its answer is kept, but the review waits either way.
 */
export function stillFinishing(run: RunProjection): ProviderRole | undefined {
  const asker = run.actions.find((action) => action.agent)?.agent;
  return asker && !run.completedAt ? ROLES.find((role) => role !== asker && run.workers[role].state === "working") : undefined;
}
