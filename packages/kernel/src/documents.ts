import type { DocumentEdit, PlanningProjection, DocumentRevision, PlanningDocument, PlanningReview, PlanningObjection, SuppliedDocument } from '@collab/contracts';
import { assessConditions, DISPOSITION_LABEL, handledObjections, MAX_DOCUMENT_CHARACTERS, reviewsForDocument, effectivePlanning, councilSummary, type RunProjection } from '@collab/contracts';
import { digest } from './canonical.ts';

export function initialPlanning(): PlanningProjection {
  return { context: [], contextNotes: [], steps: [], documents: [], reviews: [], answers: [], extensionFocus: null, status: 'working', agreement: 'pending', fulfillment: 'pending', evidenceStatus: 'not_assessed', issues: [] };
}
export function documentDigest(document: PlanningDocument): string {
  const { title, body, assumptions, nextSteps, claims, conditions, dispositions, changes, unresolved } = document;
  return digest({ title, body, assumptions, nextSteps, claims, conditions, dispositions, changes, unresolved });
}

/**
 * Challenge rounds started, as `context:round`. The two replies of a round are
 * independent and can be recorded in either order, so a round that one provider
 * has answered counts once, whichever provider it was.
 */
export function debateRounds(planning: Pick<PlanningProjection, 'steps'>): Set<string> {
  return new Set(planning.steps.filter(s => s.phase === 'cross_review').map(s => {
    const [context, reply] = s.key.split('|');
    return `${context}:${reply?.split(':')[2] ?? 1}`;
  }));
}

/** A deep review must synthesize the fresh debate after a clarification.
 * Document numbers are unique within a run, including across clarifications. */
export function draftPredatesAnswer(planning: PlanningProjection): boolean {
  const previous = planning.documents.at(-1);
  if (!previous || !planning.answers.length) return false;
  const key = `${planning.answers.length}|document:${previous.number}`;
  return !planning.steps.some(s => s.key === key || s.key === key + ':retry');
}

/** Drops the closing marks of a heading, by hand: a pattern for them can take minutes on a long run of spaces. */
function headingText(line = ''): string | undefined {
  const text = line.trim();
  let end = text.length;
  while (end && text[end - 1] === '#') end--;
  return (end && end < text.length && /\s/.test(text[end - 1]!) ? text.slice(0, end).trimEnd() : text) || undefined;
}

/** The person's document, as the first version of its own review. */
export function suppliedDocument({ name, text }: SuppliedDocument, createdAt: string): DocumentRevision {
  const heading = headingText(text.match(/^ {0,3}#{1,2}[ \t]+(\S.*)$/m)?.[1]);
  const document: PlanningDocument = {
    title: (heading ?? name.replace(/\.[a-z0-9]{1,8}$/i, '')).trim().slice(0, 200) || 'Your document', body: text,
    assumptions: [], nextSteps: [], claims: [], conditions: [], dispositions: [], changes: [], unresolved: [],
  };
  return { ...document, schemaVersion: 1, number: 1, author: 'owner', revision: documentDigest(document), createdAt };
}

/**
 * Makes the replacements a model proposed. Each passage must be found exactly
 * once, so nothing outside the listed changes can differ from the original.
 */
export function applyEdits(body: string, edits: DocumentEdit[]): string {
  if (!Array.isArray(edits)) throw new Error('DOCUMENT_EDIT_INVALID');
  const spots = edits.map(edit => {
    if (!nonEmptyString(edit?.find) || typeof edit.replace !== 'string' || !nonEmptyString(edit.reason) || edit.find === edit.replace) {
      throw new Error('DOCUMENT_EDIT_INVALID');
    }
    const at = body.indexOf(edit.find);
    if (at < 0) throw new Error(`DOCUMENT_EDIT_NOT_FOUND:${edit.find.slice(0, 120)}`);
    if (body.indexOf(edit.find, at + 1) >= 0) throw new Error(`DOCUMENT_EDIT_AMBIGUOUS:${edit.find.slice(0, 120)}`);
    return { at, end: at + edit.find.length, replace: edit.replace };
  }).sort((a, b) => a.at - b.at);
  let result = '', from = 0;
  for (const { at, end, replace } of spots) {
    if (at < from) throw new Error('DOCUMENT_EDIT_OVERLAP');
    result += body.slice(from, at) + replace;
    from = end;
  }
  return result + body.slice(from);
}

// A model may tidy what it quotes: line breaks, typographic marks and Markdown emphasis.
const plainText = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, '-')
  .replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Findings about the person's document that do not say which passage they mean, or quote one it does not have. */
export function unanchoredFindings(objections: PlanningObjection[], body: string): PlanningObjection[] {
  const text = plainText(body);
  return objections.filter(({ quote, missing }) => quote?.trim() ? !text.includes(plainText(quote)) : !missing?.trim());
}

/** Check a candidate against the same review context the author received. */
export function validateRevisionContent(planning: PlanningProjection, doc: PlanningDocument): void {
  const previous = planning.documents.at(-1);
  const revision = documentDigest(doc);
  if (planning.documents.some(d => d.revision === revision) || previous?.body === doc.body) {
    throw new Error('DOCUMENT_REVISION_UNCHANGED');
  }
  validateDispositions(planning, doc);
}

/** Every material objection needs an answer, also from a writer who changes nothing. */
export function validateDispositions(planning: PlanningProjection, doc: PlanningDocument): void {
  const previous = planning.documents.at(-1);
  const context = planning.answers.length;
  const useReviews = previous && !(planning.debateStop && draftPredatesAnswer(planning));
  const objections = useReviews
    ? planning.reviews
        .filter(r => r.revision === previous.revision && (r.contextVersion ?? 0) === context)
        .flatMap(r => r.objections)
    : planning.steps
        .filter(s => s.phase === 'cross_review' && s.key.startsWith(`${context}|`))
        .flatMap(s => (s.output as { objections?: PlanningObjection[] }).objections ?? []);
  if (objections.some(o => o.severity === 'material' && !doc.dispositions.some(d => d.objectionId === o.id))) {
    throw new Error(useReviews ? 'DOCUMENT_DROPPED_OBJECTION' : 'DOCUMENT_DROPPED_CROSS_REVIEW');
  }
}

export function assessDocument(planning: PlanningProjection, required: string[]) {
  const doc = planning.documents.at(-1);
  const reviews = doc ? reviewsForDocument(planning, doc) : [];
  const issues: string[] = [];
  if (!doc?.body.trim()) issues.push('No readable answer or plan was returned.');
  const conditions = assessConditions(required, doc, reviews);
  let fulfillment: PlanningProjection['fulfillment'] = !doc?.body.trim() ? 'unmet'
    : conditions.some(c => c.status === 'pending') ? 'pending' : 'met';
  for (const {condition, status} of conditions) {
    if (status === 'unmet' || status === 'unconfirmed') {
      fulfillment = 'unmet';
      issues.push(`Required condition is unmet or unconfirmed: ${condition}`);
    }
  }
  const agreement = ['codex', 'claude'].every(role => reviews.some(r => r.reviewer === role && r.verdict === 'approved')) ? 'agreed' as const : reviews.length === 2 ? 'disagreed' as const : 'pending' as const;
  const material = reviews.flatMap(r => r.objections.filter(o => o.severity === 'material').map(o => `${r.reviewer}: ${o.issue}`));
  issues.push(...material);
  const unresolved = doc?.unresolved ?? [];
  issues.push(...unresolved);
  const evidenceStatus = doc?.claims.some(c => c.status === 'unsupported') ? 'unsupported_claims' as const : 'supplied_context' as const;
  return { agreement, fulfillment, evidenceStatus, issues, status: agreement === 'agreed' && fulfillment === 'met' && material.length === 0 ? 'ready' as const : 'partial' as const };
}
function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateDocument(doc: DocumentRevision, required: string[], evidenceIds: string[]): void {
  const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every(i => typeof i === 'string');
  if (doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.number) || doc.number < 1 ||
    typeof doc.title !== 'string' || typeof doc.body !== 'string' || !doc.body.trim() || doc.body.length > (doc.edits ? 2 : 1) * MAX_DOCUMENT_CHARACTERS ||
    !strings(doc.assumptions) || !strings(doc.nextSteps) || !strings(doc.changes) || !strings(doc.unresolved) ||
    !Array.isArray(doc.claims) || !Array.isArray(doc.conditions) || !Array.isArray(doc.dispositions)) throw new Error('DOCUMENT_INVALID_OR_EMPTY');
  for (const c of doc.claims) if (typeof c?.text !== 'string' || !strings(c.evidenceIds) || !['supported','unsupported','inference'].includes(c.status) || c.evidenceIds.some(id => !evidenceIds.includes(id)) || (c.status === 'supported' && !c.evidenceIds.length)) throw new Error('DOCUMENT_CLAIM_EVIDENCE_INVALID');
  for (const c of doc.conditions) if (!c || !required.includes(c.condition) || !['met','unmet','unknown'].includes(c.status) || typeof c.reason !== 'string') throw new Error('DOCUMENT_CONDITION_INVALID');
  for (const d of doc.dispositions) if (!nonEmptyString(d?.objectionId) || !['addressed','retained','withdrawn'].includes(d.disposition) || !nonEmptyString(d.reason)) throw new Error('DOCUMENT_DISPOSITION_INVALID');
  if (new Set(doc.dispositions.map(d => d.objectionId)).size !== doc.dispositions.length) throw new Error('DOCUMENT_DUPLICATE_DISPOSITION');
  if (doc.revision !== documentDigest(doc)) throw new Error('DOCUMENT_REVISION_MISMATCH');
}
export function validateReview(review: PlanningReview, doc: DocumentRevision, required: string[], evidenceIds: string[]): void {
  if (review.revision !== doc.revision || !['codex','claude'].includes(review.reviewer) || !['approved','revision_requested','disagreement','needs_input'].includes(review.verdict) || !nonEmptyString(review.rationale) || !Array.isArray(review.objections) || !Array.isArray(review.conditions)) throw new Error('REVIEW_INVALID');
  for (const o of review.objections) if (!nonEmptyString(o?.id) || !nonEmptyString(o.issue) || !nonEmptyString(o.correction) || !['material','minor'].includes(o.severity) || !Array.isArray(o.evidenceIds) || o.evidenceIds.some(id => !evidenceIds.includes(id))) throw new Error('REVIEW_OBJECTION_INVALID');
  if (new Set(review.objections.map(o => o.id)).size !== review.objections.length) throw new Error('REVIEW_DUPLICATE_OBJECTION');
  if (review.verdict === 'approved' && review.objections.some(o => o.severity === 'material')) throw new Error('REVIEW_APPROVAL_WITH_MATERIAL_OBJECTION');
  if (review.verdict === 'revision_requested' && !review.objections.some(o => o.severity === 'material')) throw new Error('REVIEW_REJECTION_REQUIRES_SPECIFIC_ISSUE');
  for (const c of review.conditions) if (!c || !required.includes(c.condition) || !['met','unmet','unknown'].includes(c.status) || typeof c.reason !== 'string') throw new Error('REVIEW_CONDITION_INVALID');
}
export function documentMarkdown(planning: PlanningProjection, required?: string[], finished = false): string {
  const doc = planning.documents.at(-1);
  if (!doc) return '# No document yet\n';
  const reviews = reviewsForDocument(planning, doc);
  const conditions = assessConditions(required ?? doc.conditions.map(c => c.condition), doc, reviews, finished);
  const list = (items: string[]) => items.length ? items.map(s => `- ${s}`).join('\n') : 'None recorded.';
  const stops = [planning.debateStop, planning.revisionStop].filter((s): s is string => !!s);
  const feedback = reviews.flatMap(r => r.objections.filter(o => o.severity === 'material')
    .map(o => `${r.reviewer} — ${o.issue} Suggested correction — ${o.correction}`));
  const handled = handledObjections(planning);
  const process = [
    ...(stops.length ? ['## Review process', list(stops)] : []),
    ...(feedback.length ? ['## Outstanding reviewer requests', list(feedback)] : []),
    ...(handled.length ? ['## How objections were handled',
      list(handled.map(o => `${o.issue ? `${o.raisedBy}: ${o.issue}` : o.id} — ${DISPOSITION_LABEL[o.disposition]}: ${o.reason}`))] : []),
  ];
  // The person's own document already has its title.
  const title = doc.author === 'owner' || doc.edits ? '' : `# ${doc.title}\n\n`;
  return `${title}${doc.body}\n\n## Next steps\n\n${list(doc.nextSteps)}\n\n## Assumptions\n\n${list(doc.assumptions)}\n\n## Review changes\n\n${list(doc.changes)}\n\n## Open questions and disagreements\n\n${list([...new Set([...doc.unresolved, ...planning.issues])])}\n\n## Required conditions\n\n${list(conditions.map(c => `${c.condition}: ${c.status} — ${c.reason}`))}\n\n## Claims and evidence\n\n${list(doc.claims.map(c => `${c.text} (${c.status}; ${c.evidenceIds.join(', ') || 'no supporting reference'})`))}\n\n${list(planning.context.map(e => `[${e.id}] ${e.source} (${e.status}, SHA-256 ${e.sha256})`))}\n\n## Reviewer verdicts\n\n${list(reviews.map(r => `${r.reviewer}: ${r.verdict} — ${r.rationale}`))}\n\nRevision ${doc.number}: ${doc.revision}\n\nAgreement: ${planning.agreement}. Fulfillment: ${planning.fulfillment}. Evidence: ${planning.evidenceStatus}. These are model judgments against supplied context, not independent fact verification.\n${process.length ? `\n${process.join('\n\n')}\n` : ''}`;
}

/** The audit contains provisional candidates. The readable document never promotes one. */
export function runMarkdown(run: RunProjection): string | undefined {
  const planning = effectivePlanning(run);
  if (!planning?.documents.length) return undefined;
  const markdown = documentMarkdown(planning, run.goal?.completionEvidence, !!run.completedAt);
  return run.council ? markdown + "\n## Council\n\n" + councilSummary(run) + "\n" : markdown;
}
