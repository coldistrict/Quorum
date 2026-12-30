import { appName } from "./desktop.ts";
import { Copy, Check, FileText } from "lucide-preact";
import {
  answerMarkdown, assessConditions, DECIDED_FOR_YOU, DISPOSITION_LABEL, handledObjections, planningElapsedMs, reviewsForDocument,
  type DocumentEdit, type HandledObjection, type PlanningReview, type ProviderRole, type RunProjection,
} from "@collab/contracts";
import { StartBuilding } from "./build-plan.tsx";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { memo } from "./render.tsx";
import { ROLES, challengeLabel, completedRounds, planningStages, type StageStatus } from "./stages.ts";
import { councilLabel, Icon, PROVIDER_NAME, ProviderMark, ReportedSettings, effortLabel, formatClock, humanize, planningModelInfo, seconds } from "./ui.tsx";

// Other packages' tests read the stages from here.
export { planningStages };

/** Safe Markdown subset: all source text remains Preact text nodes, never innerHTML. */
function inline(text: string) {
  // An asterisk beside a space is a multiplication sign or a footnote, not emphasis.
  return text.split(/(\*\*[^*]+\*\*|(?<![\w*])\*[^\s*](?:[^*]*[^\s*])?\*(?![\w*])|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g).map((part, i) => {
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) return <em key={i}>{part.slice(1, -1)}</em>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) {
      return (
        <a key={i} href={link[2]} target="_blank" rel="noopener noreferrer">
          {link[1]}
        </a>
      );
    }
    return part;
  });
}

/** Parsed again only when the text changes. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div class="document-markdown">{markdownBlocks(text.split(/\r?\n/), 0)}</div>;
});

/** Text files are often broken at a fixed width. Such lines read as one; short lines of their own stay apart. */
export function joinWrapped(lines: string[]): string | null {
  const wrapped = lines.length > 1 && lines.slice(0, -1).every((line) => line.length >= 40 && line.length <= 100 && !/(?: {2}|\\)$/.test(line));
  return wrapped ? lines.map((line) => line.trim()).reduce((text, line) => text + (/[a-z]-$/.test(text) && /^[a-z]/.test(line) ? "" : " ") + line) : null;
}

const listMarker = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;

function markdownBlocks(lines: string[], depth: number): ComponentChildren[] {
  const blocks: ComponentChildren[] = [];
  let i = 0;
  const row = (line: string) =>
    line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!);
      i++;
      blocks.push(
        <pre>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push(heading[1]!.length >= 3 ? <h4>{inline(heading[2]!)}</h4> : <h3>{inline(heading[2]!)}</h3>);
      i++;
      continue;
    }
    if (line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "")) {
      const headers = row(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(row(lines[i++]!));
      blocks.push(
        <div class="document-table" role="group" aria-label="Table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {headers.map((h) => (
                  <th scope="col">{inline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((cells) => (
                <tr>
                  {headers.map((_, index) => (
                    <td>{inline(cells[index] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const first = line.match(listMarker);
    if (first && depth < 12) {
      const indent = first[1]!.length;
      const ordered = first[3] !== undefined;
      const entries: ComponentChildren[] = [];
      while (i < lines.length) {
        const marker = lines[i]!.match(listMarker);
        if (!marker || marker[1]!.length !== indent || (marker[3] !== undefined) !== ordered) break;
        const opening = lines[i++]!;
        const column = opening.length - marker[4]!.length;
        const children: string[] = [];
        // Only indented blocks belong to this item. Strip one level so a
        // nested list or code fence is parsed in its own scope.
        while (i < lines.length) {
          const next = lines[i]!;
          const spaces = next.length - next.trimStart().length;
          if (next.trim() && spaces <= indent) break;
          children.push(next.slice(Math.min(column, spaces)));
          i++;
        }
        const own = children.findIndex((next) => !next.trim() || /^\s*(?:#|```|\|)/.test(next) || listMarker.test(next));
        const continued = children.slice(0, own < 0 ? children.length : own);
        const text = joinWrapped([opening, ...continued]);
        entries.push(
          <li value={ordered ? Number(marker[3]) : undefined}>
            {inline(text ? text.replace(/^(?:[-*+]|\d{1,9}[.)])\s+/, "") : marker[4]!)}
            {markdownBlocks(text ? children.slice(continued.length) : children, depth + 1)}
          </li>,
        );
      }
      blocks.push(ordered ? <ol start={Number(first[3])}>{entries}</ol> : <ul>{entries}</ul>);
      continue;
    }
    const paragraph = [line];
    i++;
    while (i < lines.length && lines[i]!.trim() && !/^(?:#|```)/.test(lines[i]!) && !listMarker.test(lines[i]!)) {
      paragraph.push(lines[i++]!);
    }
    blocks.push(<p>{inline(joinWrapped(paragraph) ?? paragraph.join("\n"))}</p>);
  }
  return blocks;
}

/* ---------- workflow timeline ---------- */

const STAGE_WORD: Record<StageStatus, string> = {
  done: "completed", active: "in progress", partial: "partially complete", pending: "not started",
};

/** How a finished review got there, folded away under its call history. */
export function PhaseTimeline({ run }: { run: RunProjection }) {
  const { stages } = planningStages(run);
  const versions = run.planning!.documents.length;
  return (
    <details class="timeline-history">
      <summary>
        <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
        <span>Workflow history</span>
        <small>{stages.filter((stage) => stage.status === "done").length} of {stages.length} stages completed · {versions} document {versions === 1 ? "version" : "versions"}</small>
      </summary>
      <ol class="timeline" aria-label="Workflow progress">
        {stages.map((stage, index) => (
          <li key={stage.key} class={`stage stage-${stage.status}`}>
            <span class="stage-icon" aria-hidden="true">
              {stage.status === "done" ? Icon.check({ size: 12 }) : index + 1}
            </span>
            <span class="stage-label">{stage.label}</span>
            <span class="stage-roles" aria-hidden="true">
              {stage.items.map((entry) => (
                <span key={entry.role} class={`mini mini-${entry.role} mini-${entry.status}`}>
                  <ProviderMark role={entry.role} size="sm"/>
                </span>
              ))}
            </span>
            <span class="sr-only">
              {STAGE_WORD[stage.status]}: {stage.items.map((entry) => `${PROVIDER_NAME[entry.role]} ${STAGE_WORD[entry.status]}`).join(", ")}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

/* ---------- document ---------- */

function Section({ title, items, empty = "None recorded." }: { title: string; items: string[]; empty?: string }) {
  return (
    <section class="doc-section">
      <h3>{title}</h3>
      {items.length ? (
        <ul>
          {items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      ) : (
        <p class="doc-empty">{empty}</p>
      )}
    </section>
  );
}

export const VERDICT: Record<PlanningReview["verdict"], { label: string; tone: string }> = {
  approved: { label: "Approved", tone: "ok" },
  revision_requested: { label: "Revision requested", tone: "warn" },
  disagreement: { label: "Disagreement", tone: "bad" },
  needs_input: { label: "Needs input", tone: "accent" },
};

function ReviewCard({ role, review }: { role: ProviderRole; review: PlanningReview | undefined }) {
  const verdict = review ? VERDICT[review.verdict] : null;
  return (
    <article class={`review review-${role}`}>
      <header class="review-head">
        <ProviderMark role={role} size="sm" />
        <h4>{PROVIDER_NAME[role]}</h4>
        <span class={`badge badge-${verdict?.tone ?? "muted"}`}>{verdict?.label ?? "Pending"}</span>
      </header>
      {review ? (
        <>
          <Markdown text={review.rationale} />
          {review.objections.length ? (
            <ul class="objections">
              {review.objections.map((objection) => (
                <li key={objection.id} class={`objection objection-${objection.severity}`}>
                  <span class={`badge badge-${objection.severity === "material" ? "warn" : "muted"}`}>
                    {objection.severity}
                  </span>
                  <div>
                    {objection.quote && <blockquote class="objection-quote">{objection.quote}</blockquote>}
                    <p>{inline(objection.issue)}</p>
                    {objection.missing && <p class="objection-fix"><strong>Missing</strong> {inline(objection.missing)}</p>}
                    <p class="objection-fix">
                      <strong>Suggested correction</strong> {inline(objection.correction)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p class="doc-empty">No approval recorded for this revision yet.</p>
      )}
    </article>
  );
}

const sentence = (text: string) => text.trim().replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
/** The person's document starts with its title, which the page already shows. */
const withoutTitle = (body: string, title: string) => {
  const [first = "", ...rest] = body.trimStart().split("\n");
  return first.replace(/^#{1,2}\s+|\s*#*\s*$/g, "") === title && /^#{1,2}\s/.test(first) ? rest.join("\n") : body;
};

const DISPOSITION_TONE = { addressed: "ok", retained: "warn", withdrawn: "muted" } as const;

/** What the reviewers objected to on the way here, and what became of it. */
function Handled({ items }: { items: HandledObjection[] }) {
  const kept = items.filter((item) => item.disposition === "retained").length;
  const summary = [
    `${items.length} raised`,
    kept ? `${kept} kept as it was` : "all settled",
  ].join(" · ");
  return (
    <details class={items.length > 4 ? "doc-section handled handled-long" : "doc-section handled"} open={items.length <= 4}>
      <summary>
        <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
        <h3>How objections were handled</h3> <small>{summary}</small>
      </summary>
      <ul class="objections">
        {items.map((item) => (
          <li key={item.id} class="objection">
            <span class={`badge badge-${DISPOSITION_TONE[item.disposition]}`}>{DISPOSITION_LABEL[item.disposition]}</span>
            <div>
              <p>{inline(item.issue ?? "An objection from an earlier review.")}</p>
              <p class="objection-fix">
                {item.raisedBy && <><strong>Raised by {PROVIDER_NAME[item.raisedBy]}</strong> </>}{inline(item.reason)}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Each passage that was changed in the person's own document. Nothing else was. */
function Edits({ edits }: { edits: DocumentEdit[] }) {
  return (
    <section class="doc-section edits">
      <h3>What changed in your document</h3>
      <ul>
        {edits.map((edit, i) => (
          <li key={i}>
            <p class="edit-reason">{inline(edit.reason)}</p>
            <p class="edit-before"><span>Before</span> <del>{edit.find}</del></p>
            <p class="edit-after"><span>After</span> {edit.replace ? <ins>{edit.replace}</ins> : <em>Removed</em>}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Fact({ label, tone, children }: { label: string; tone: string; children: ComponentChildren }) {
  return (
    <span class={`fact fact-${tone}`}>
      <span class="fact-dot" aria-hidden="true" />
      <span class="fact-label">{label}</span>
      {children}
    </span>
  );
}

/** Folded content, built only while it is open: evidence alone can be 160 KB. */
function Folded({ summary, class: klass, children }: { summary: ComponentChildren; class: string; children: () => ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <details class={klass} onToggle={e => { if (e.target === e.currentTarget) setOpen(e.currentTarget.open); }}>
      <summary>{summary}</summary>
      {open && children()}
    </details>
  );
}

function Diagnostic({ summary, children }: { summary: ComponentChildren; children: () => ComponentChildren }) {
  return <Folded class="diag" summary={summary}>{children}</Folded>;
}

export function PlanningView({ run, onExport, connected, council, post }: {
  council?: ComponentChildren; connected: boolean; run: RunProjection; onExport: () => void;
  post?: (path: string, payload?: unknown) => Promise<Response>;
}) {
  const p = run.planning!;
  const [copy, setCopy] = useState<{ revision: string; label: string } | null>(null);
  const copyRequest = useRef(0);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(null), 2200);
    return () => clearTimeout(timer);
  }, [copy]);
  const [revisionNumber, setRevisionNumber] = useState<number | null>(null);
  const current = p.documents.at(-1);
  const { stages, running, now } = planningStages(run);
  const rounds = completedRounds(run);
  const revisions = Math.max(0, p.documents.length - 1);
  const active = stages.find(stage => stage.status === "active");
  const latestChallenge = stages.findLast(stage => stage.key.startsWith("cross"));
  const progress = stages.filter(stage => !stage.key.startsWith("cross") || stage === latestChallenge);
  const stageCopy: Record<string, string> = {
    review: "Codex and Claude are each reviewing your document as you wrote it.",
    proposal: "Each provider writes a draft from your brief before seeing the other’s answer.",
    cross: "Each provider checks the other’s draft for missing details and weak assumptions.",
    synthesis: "The drafts and feedback are being combined into one document.",
  };
  const heading = !connected ? "Waiting for updates"
    : !active ? "Checking readiness"
    : active.key === "proposal" ? "Writing independent drafts"
    : active.key === "cross" ? "Comparing the two drafts"
    : active.key.startsWith("cross:") ? active.label
    : active.key.startsWith("review:") ? "Reviewing your document" : "Combining the best ideas";
  const doc = p.documents.find((d) => d.number === revisionNumber) ?? current;
  const historical = Boolean(doc && current && doc.number !== current.number);
  const copyLabel = copy && copy.revision === doc?.revision ? copy.label : "";
  const reviews = doc ? reviewsForDocument(p, doc) : [];
  const supplied = Boolean(run.goal?.document);
  const decided = (doc?.assumptions ?? []).filter((line) => line.startsWith(DECIDED_FOR_YOU));
  const handled = historical ? [] : handledObjections(p);
  // A change to the person's own text can leave or cause a problem. They need to see that before they use it.
  const openIssues = run.goal?.document && run.completedAt && !historical && doc?.edits?.length
    ? [...new Set([...doc.unresolved, ...p.issues])].map((line) => line.replace(/^(codex|claude): /, (_, role: ProviderRole) => `${PROVIDER_NAME[role]}: `))
    : [];
  const usage = p.steps.filter((s) => s.phase === "usage");
  const rejected = p.steps.filter((s) => s.phase === "output_rejected");
  const repairs = p.attempts?.filter(a => a.repairOf).length;
  const noResponse = usage.filter(s => s.responseReceived === false).length;
  const attempts = Object.values(run.budgets.provider).reduce((n, b) => n + b.consumed, 0);
  const total = usage.reduce((n, s) => n + s.usage.input + s.usage.cachedInput + s.usage.output, 0);
  const worked = seconds(planningElapsedMs(p));
  const resultLabel =
    historical
      ? "Earlier revision"
      : p.status === "ready"
      ? "Ready for your consideration"
      : doc
        ? run.completedAt
          ? supplied ? "Objections remain" : "Partial result"
          : supplied ? "Under review" : "Draft under review"
        : run.completedAt ? "No document produced" : "Pending";
  const resultTone = historical ? "muted" : p.status === "ready" ? "ok" : doc ? (run.completedAt ? "warn" : "working") : "muted";
  const agreement = historical
    ? ROLES.every((role) => reviews.some((review) => review.reviewer === role && review.verdict === "approved"))
      ? "agreed" : reviews.some((review) => review.verdict !== "approved") ? "disagreed" : "pending"
    : p.agreement;
  const agreementLabel =
    agreement === "agreed"
      ? "Both approved"
      : agreement === "disagreed"
        ? reviews.some((r) => r.verdict === "revision_requested") && (historical || !run.completedAt)
          ? "Revision requested"
          : "Disagreement recorded"
        : run.completedAt ? (reviews.length ? "Not approved" : "Not reviewed") : "Pending";
  const agreementTone = agreement === "agreed" ? "ok" : agreement === "disagreed" ? "warn" : "muted";
  const conditions = assessConditions(run.goal?.completionEvidence ?? [], doc, reviews, historical || !!run.completedAt);
  const fulfillment = conditions.some(c => c.status === "unmet") ? "unmet"
    : conditions.every(c => c.status === "met") ? "met"
    : conditions.some(c => c.status === "pending") ? "pending" : "unconfirmed";
  const fulfillmentLabel = !conditions.length
    ? "None required"
    : fulfillment === "met"
      ? "All met"
      : fulfillment === "unmet"
        ? "Unmet"
        : fulfillment === "pending" ? "Pending" : "Not confirmed";
  const fulfillmentTone = !conditions.length
    ? "muted"
    : fulfillment === "met"
      ? "ok"
      : fulfillment === "unmet"
        ? "bad"
        : "muted";
  const list = (items: string[]) =>
    items.length ? (
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    ) : (
      <p class="doc-empty">None recorded.</p>
    );

  return (
    <>
      {run.council && council}
      <section class="card document" aria-labelledby="document-heading">
        <header class="document-head">
          <p class="eyebrow">
            <FileText size={15}/> Shared document
            {doc && <small class="document-meta">{doc.author === "owner" ? "Written by you" : supplied ? `Your document, changed by ${PROVIDER_NAME[doc.author]}` : `Written by ${PROVIDER_NAME[doc.author]}`} · {formatClock(doc.createdAt)}</small>}
          </p>
          <h2 id="document-heading">
            {doc?.title ?? (run.completedAt ? "No completed document" : run.waitingForMemory ? "Waiting for memory" : run.actions.length ? "Waiting for your input" : heading)}
          </h2>
          {!doc && !run.completedAt ? null : <div class="planning-status" aria-label="Document status">
            <Fact label="Result" tone={resultTone}>
              <strong>{resultLabel}</strong>
            </Fact>
            <Fact label="Provider agreement" tone={agreementTone}>
              {agreementLabel}
            </Fact>
            <Fact label="Required conditions" tone={fulfillmentTone}>
              {fulfillmentLabel}
            </Fact>
          </div>}
          {decided.length > 0 && (
            <div class="decided">
              <strong>Decided without you</strong>
              <ul>{decided.map((line) => <li key={line}>{inline(sentence(line.slice(DECIDED_FOR_YOU.length)))}</li>)}</ul>
              <p>To change one, choose Continue in project and say what you want instead.</p>
            </div>
          )}
          {run.goal?.document?.text.includes("[REDACTED]") && !historical && (
            <p class="document-redacted">Something in your document looked like a password or a key. It shows as [REDACTED] here, and the models did not see it. Your own file is unchanged.</p>
          )}
          {openIssues.length > 0 && (
            <div class="decided still-open">
              <strong>Still open after these changes</strong>
              <ul>{openIssues.map((line) => <li key={line}>{inline(line)}</li>)}</ul>
            </div>
          )}
          {!historical && !run.council && council}
          {!historical && (p.debateStop || p.revisionStop) && (
            <div class="review-outcome">
              <strong>{!supplied && `${rounds} challenge ${rounds === 1 ? "round" : "rounds"} · `}{revisions} {revisions === 1 ? "revision" : "revisions"}</strong>
              {p.debateStop && <p>{p.debateStop}</p>}
              {p.revisionStop && <p>{p.revisionStop}</p>}
            </div>
          )}
        </header>
        {doc ? (
          <>
            <div class="document-toolbar">
              <label class="select-field">
                <span class="sr-only">Document revision</span>{" "}
                <select value={doc.number} onChange={(e) => {
                  const number = Number(e.currentTarget.value);
                  setRevisionNumber(number === current?.number ? null : number);
                }}>
                  {p.documents.map((d) => (
                    <option value={d.number}>
                      Version {d.number}
                      {d.number === current?.number ? " (current)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              {!run.council && (!run.completedAt || historical) && (
                <button type="button" class="btn btn-sm"
                  onClick={() => setRevisionNumber(revisionNumber === doc.number ? null : doc.number)}>
                  {historical ? "Back to latest" : revisionNumber === doc.number ? "Follow latest" : "Stay on this version"}
                </button>
              )}
              <div class="document-actions">
              <button type="button" class="btn btn-sm" onClick={async () => {
                const request = ++copyRequest.current;
                let label = "Copied";
                try { await navigator.clipboard.writeText(answerMarkdown(run, doc).trimEnd() +
                  (run.council ? "\n\nVersion " + doc.number + " · Both approved · " + fulfillmentLabel + " · Council · " + councilLabel(run.council) +
                  (Object.values(run.council.packets).some(p=>p.route==="manual") ? " · Manual exchange unverified":"") : "")); }
                catch { label = "Copy failed"; }
                if (request === copyRequest.current) setCopy({ revision: doc.revision, label });
              }}>{copyLabel === "Copied" ? <Check size={14}/> : <Copy size={14}/>} {copyLabel || "Copy answer"}</button>
              <button type="button" class="btn btn-sm" onClick={onExport}>
                {Icon.download({ size: 15 })} {historical ? "Export latest Markdown" : "Export Markdown"}
              </button>
              {post && run.completedAt && !historical && <StartBuilding key={doc.revision} run={run} post={post} />}
              </div>
            </div>
            <div role="status" class={historical ? "revision-notice" : "sr-only"}>
              {historical && <p>Viewing version {doc.number}. Version {current?.number} is available. Feedback below applies to this version. Exports include the latest document and the full review history.</p>}
            </div>
            <Markdown text={supplied ? withoutTitle(doc.body, doc.title) : doc.body} />
            <div class={supplied ? "doc-sections doc-sections-wide" : "doc-sections"}>
              {doc.edits && doc.edits.length > 0 && <Edits edits={doc.edits} />}
              {!supplied && <>
                <Section title="Practical next steps" items={doc.nextSteps} />
                <Section title="Assumptions" items={doc.assumptions.filter((line) => !decided.includes(line))} />
                <Section title="Changes caused by review" items={doc.changes} empty="No review-driven changes in this revision." />
              </>}
              {handled.length > 0 && <Handled items={handled} />}
              {!openIssues.length && <Section
                title="Remaining questions and disagreements"
                items={[...new Set([...doc.unresolved, ...(historical ? [] : p.issues)])]}
                empty="None recorded."
              />}
              {conditions.length ? (
                <section class="doc-section">
                  <h3>Required conditions</h3>
                  <ul class="conditions">
                    {conditions.map(({ condition, status, reason }) => (
                      <li key={condition} class={`condition condition-${status}`}>
                        <span class={`badge badge-${status === "met" ? "ok" : status === "unmet" ? "bad" : "muted"}`}>
                          {status}
                        </span>
                        <div>
                          <p>{condition}</p>
                          <p class="condition-reason">{reason}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
            <section class="reviews-block" aria-labelledby="reviews-heading">
              <h3 id="reviews-heading">Review of this revision</h3>
              <div class="reviews">
                {ROLES.map((role) => (
                  <ReviewCard key={role} role={role} review={reviews.find((r) => r.reviewer === role)} />
                ))}
              </div>
            </section>
          </>
        ) : (
          <div class="document-pending">
            {run.completedAt ? (
              <p>This collaboration ended before a document was produced. Its messages and diagnostics are available below. Start a new collaboration to try again.</p>
            ) : run.actions.length || run.state === "paused" ? (
              <p>The document will appear here after collaboration resumes. {run.waitingForMemory ? "It continues once your Mac has memory free." : run.actions.length ? "Resolve the request above to continue." : "The collaboration is currently paused."}</p>
            ) : !connected ? (
              <p>{appName} will refresh the latest activity when the connection returns.</p>
            ) : run.state === "preflight_blocked" ? (
              <p>
                Provider readiness must be resolved before collaboration can start. No second-provider
                approval has been inferred.
              </p>
            ) : (
              <>
                <p>{!active ? "Waiting for the next step."
                  : active.key.startsWith("cross:") ? "Both models respond to objections from the previous round."
                  : stageCopy[active.key]}</p>
                <div class="phase-progress" aria-label="Plan progress">
                  {progress.map(s => <div key={s.key} class={s.status}>
                    <span>{s.label}</span>
                    <div>{s.items.map(entry => <i key={entry.role} class={entry.status}/>)}</div>
                  </div>)}
                </div>
                {now && <p class="now-line">{running.map(({ role }) => <ProviderMark key={role} role={role} size="sm"/>)} {now}…</p>}
              </>
            )}
          </div>
        )}
        {!doc && <>

          <div class="early-drafts">{ROLES.map(role => {
            const proposal = p.steps.find(s => s.key === p.answers.length + "|proposal:" + role)?.output as { title?: string; body?: string } | undefined;
            return proposal?.body && <details class="draft-preview">
              <summary><ProviderMark role={role} size="sm"/>{PROVIDER_NAME[role]} · {proposal.title || "Draft"} {Icon.chevron()}</summary>
              <Markdown text={proposal.body}/>
            </details>;
          })}</div>
        </>}
        <p class="document-caveat">
          {Icon.info({ size: 14 })}
          <span>Agreement reflects the supplied evidence. Check important claims before acting on the plan.</span>
        </p>
      </section>

      <Folded class="card disclosure" summary={<>
          <span class="disclosure-title">Evidence and claim support</span>
          <span class="disclosure-hint">
            {p.context.length} source{p.context.length === 1 ? "" : "s"} ·{" "}
            {doc ? `${doc.claims.length} claim${doc.claims.length === 1 ? "" : "s"}` : "no document yet"}
          </span>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 16 })}</span>
        </>}>
        {() => <div class="disclosure-body">
          {doc ? (
            <>
              <h3>Claims in this revision</h3>
              {doc.claims.length ? (
                <ul class="claims">
                  {doc.claims.map((claim, i) => (
                    <li key={i}>
                      <span
                        class={`badge badge-${claim.status === "supported" ? "ok" : claim.status === "unsupported" ? "bad" : "muted"}`}
                      >
                        {claim.status}
                      </span>
                      <div>
                        <p>{claim.text}</p>
                        <p class="claim-refs">References: {claim.evidenceIds.join(", ") || "none"}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="doc-empty">No claims were recorded.</p>
              )}
            </>
          ) : null}
          <h3>Context notes</h3>
          {list(p.contextNotes)}
          <h3>Evidence packet</h3>
          {p.context.length ? (
            p.context.map((e) => (
              <Folded key={e.id} class="evidence" summary={<>
                  <code>{e.id}</code> {e.source} <span class="badge badge-muted">{e.status}</span>
                </>}>
                {() => <>
                  <pre>{e.content}</pre>
                  <small>Snapshot SHA-256: {e.sha256}</small>
                </>}
              </Folded>
            ))
          ) : (
            <p class="doc-empty">No evidence packet was recorded.</p>
          )}
        </div>}
      </Folded>

      {!run.council && <Folded class="card disclosure" summary={<>
          <span class="disclosure-title">Messages, provider activity, usage, and diagnostics</span>
          <span class="disclosure-hint">
            {attempts} attempt{attempts === 1 ? "" : "s"} · {total.toLocaleString()} reported tokens · {worked}
          </span>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 16 })}</span>
        </>}>
        {() => <div class="disclosure-body">
          <p>
            {appName} recorded {worked} of work and {total.toLocaleString()} input, cached input and output
            tokens. Output includes reported reasoning tokens.
            {noResponse > 0 && <strong> {noResponse} {noResponse === 1 ? "attempt ended" : "attempts ended"} without a response.</strong>}
          </p>
          <p>
            Usage coverage:{" "}
            {!attempts ? "No calls started."
              : !connected && !run.completedAt ? "Waiting for updates."
              : usage.some(s => !s.usageComplete) ? "Incomplete. Missing usage is unknown."
              : usage.length === attempts ? "Complete for recorded attempts."
              : running.length && attempts - usage.length === running.length
                ? running.length === 1 ? "One call is in progress." : "Two calls are in progress."
              : "Incomplete. Some attempts have no usage record."}
          </p>
          {rejected.length ? (
            <p>
              {rejected.length === 1 ? "One response failed" : `${rejected.length} responses failed`} validation.{" "}
              {rejected.map((s) => `${PROVIDER_NAME[s.role]} (${(s.output as { code?: string })?.code ?? "unknown"})`).join(", ")}.
              {repairs !== undefined && <> {appName} started {repairs} automatic {repairs === 1 ? "correction" : "corrections"}.</>}
            </p>
          ) : null}
          <h3>Models for this run</h3>
          {ROLES.map((role) => {
            const { requested, lastResponse } = planningModelInfo(run, role);
            return <p key={role}>
              <strong>{PROVIDER_NAME[role]}</strong><br/>
              Requested · {requested
                ? <><code>{requested.model === "default" ? "Provider default" : requested.model}</code> · {effortLabel(requested.effort)} effort</>
                : "No selection recorded"}<br/>
              {lastResponse
                ? <>Sent for last response · <code>{lastResponse.model}</code> · {effortLabel(lastResponse.effort)} effort<br/>
                    <ReportedSettings identity={lastResponse}/></>
                : "No response settings recorded yet"}
            </p>;
          })}
          <p>These settings describe what {appName} sent. Providers may omit the applied effort from their replies.</p>
          <h3>Providers</h3>
          {ROLES.map((role) => (
            <Diagnostic key={role} summary={<>
                <ProviderMark role={role} size="sm" /> {PROVIDER_NAME[role]}:{" "}
                {humanize(run.workers[role].activity ?? run.workers[role].state)} · billing{" "}
                {run.billing[role]?.simulated
                  ? "simulated fixture"
                  : run.billing[role]?.route
                    ? humanize(run.billing[role]!.route)
                    : "unchecked"}
            </>}>
              {() => <pre>{JSON.stringify(run.billing[role], null, 2)}</pre>}
            </Diagnostic>
          ))}
          {p.answers.length ? (
            <>
              <h3>Your clarifications</h3>
              {p.answers.map((a, i) => (
                <article key={i} class="clarification">
                  <p class="clarification-q">{a.question}</p>
                  <p class="clarification-a">{a.answer}</p>
                </article>
              ))}
            </>
          ) : null}
          <h3>Validated steps</h3>
          {p.steps
            .filter((s) => !["usage", "provider_response", "model_identity", "output_rejected"].includes(s.phase))
            .map((s) => (
              <Diagnostic key={s.key} summary={<>
                  <ProviderMark role={s.role} size="sm" /> {PROVIDER_NAME[s.role]} · {s.phase === "cross_review" ? challengeLabel(run, s.key) : humanize(s.phase)}{" "}
                  <code>{s.key}</code>
              </>}>
                {() => <pre>{JSON.stringify(s.output, null, 2)}</pre>}
              </Diagnostic>
            ))}
          <Diagnostic summary="Original provider responses before validation">
            {() => p.steps
              .filter((s) => s.phase === "provider_response")
              .map((s) => (
                <pre key={s.key}>{JSON.stringify(s.output, null, 2)}</pre>
              ))}
          </Diagnostic>
          <h3>Reviews</h3>
          {p.reviews.map((r, i) => (
            <Diagnostic key={i} summary={<>
                <ProviderMark role={r.reviewer} size="sm" /> {PROVIDER_NAME[r.reviewer]}: {VERDICT[r.verdict].label} ·{" "}
                <code>{r.revision.slice(0, 12)}</code>
            </>}>
              {() => <pre>{JSON.stringify(r, null, 2)}</pre>}
            </Diagnostic>
          ))}
        </div>}
      </Folded>}
    </>
  );
}
