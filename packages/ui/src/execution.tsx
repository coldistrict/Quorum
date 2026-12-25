import type { AgentActivityEntry, AgentModelIdentity, ProviderRole, RunProjection } from "@collab/contracts";
import { useEffect, useState } from "preact/hooks";
import { BillingChip } from "./billing.tsx";
import { readWithSession } from "./session.ts";
import { Icon, PROVIDER_NAME, ProviderMark, formatClock, humanize } from "./ui.tsx";

interface AdvisorView {
  enabled: boolean;
  config?: {
    provider: ProviderRole;
    effort: "high" | "medium";
    reactiveWakeUnits: number;
    retrospectiveWakeUnits: number;
  };
  ledger?: Array<{
    seq: number;
    kind: string;
    wakeId: string | null;
    ts: string;
    payload: Record<string, unknown>;
  }>;
  accounting?: {
    workerOverhead: { ratio: number | null; passed: boolean } | null;
    advisorUsage: {
      wakeCount: number;
      totalTokens: number;
      usageCoverageComplete: boolean;
      uncausedWakes: number;
      byProvider: Record<
        string,
        { input: number; cachedInput: number; output: number; reasoning: number }
      >;
    };
    combinedModelUsage: {
      workerTokens: number;
      advisorTokens: number;
      totalTokens: number;
    };
    combinedCoordinationRatio: number | null;
  };
  files?: Array<{ name: string; path: string; sha256: string; size: number }>;
  projectionAdvisor?: {
    triggerCount: number;
    requestedCount: number;
    extendedReactiveWakeUnits: number;
  } | null;
}

function AgentLane({
  role,
  run,
  activity,
  identity,
}: {
  role: ProviderRole;
  run: RunProjection;
  activity: AgentActivityEntry[];
  identity: AgentModelIdentity | undefined;
}) {
  const worker = run.workers[role];
  const packets = run.packets.filter((packet) => packet.from === role);
  const feed = activity
    .filter((entry) => entry.runId === run.runId && entry.role === role)
    .slice(-80);
  const working = worker.state === "working" && !run.completedAt;
  return (
    <section class={`card lane lane-${role}`} aria-labelledby={`${role}-heading`}>
      <header class="lane-head">
        <div class="provider-heading">
          <ProviderMark role={role} size="lg" />
          <div>
            <p class="eyebrow">{role}</p>
            <h2 id={`${role}-heading`}>{PROVIDER_NAME[role]}</h2>
          </div>
        </div>
        <BillingChip status={run.billing[role]} />
      </header>
      <p class="state-line">
        <span class={`state-dot${working ? " state-dot-live" : ""}`} aria-hidden="true" />
        <span>
          {humanize(worker.state)}
          {worker.activity ? ` — ${worker.activity}` : ""}
        </span>
      </p>
      <p class="model-line">
        Model: {identity?.model ? <code>{identity.model}</code> : "not yet reported"}
        {" · reasoning "}
        {identity?.effort ?? "CLI default"}
      </p>
      {worker.waitingLease ? (
        <p class="notice">
          {worker.waitingLease.resources?.length
            ? `Waiting for exclusive ${worker.waitingLease.resources.join(", ")} held by `
            : "Waiting for lease held by "}
          {worker.waitingLease.holder}: {worker.waitingLease.reason}
        </p>
      ) : null}
      <details class="activity-feed" open>
        <summary>
          Live activity <span class="count">{feed.length}</span>
        </summary>
        {feed.length ? (
          <ol class="activity-list" aria-label={`${role} live activity`}>
            {feed.map((entry) => (
              <li key={entry.seq} class={`activity-${entry.kind}`}>
                <span class="activity-kind" aria-hidden="true">
                  {entry.kind === "tool" ? "⚙" : entry.kind === "text" ? "❝" : "·"}
                </span>
                <span class="activity-summary">{entry.summary}</span>
                <time dateTime={entry.ts}>{formatClock(entry.ts)}</time>
              </li>
            ))}
          </ol>
        ) : (
          <p class="empty-copy">
            Nothing yet this session. Tool calls and messages appear here the moment the provider acts.
          </p>
        )}
      </details>
      <details class="packet-feed">
        <summary>
          Work packets <span class="count">{packets.length}</span>
        </summary>
        <ol class="packet-list" aria-label={`${role} public work packets`}>
          {packets.map((packet) => (
            <li key={packet.id}>
              <strong class="packet-type">{packet.type}</strong>
              <p>{packet.rationale}</p>
              <small>{packet.provenance.join(" · ")}</small>
            </li>
          ))}
        </ol>
        {!packets.length ? (
          <p class="empty-copy">Waiting for this provider’s first public work packet.</p>
        ) : null}
      </details>
    </section>
  );
}

function AdvisorLane({
  run,
  advisorView,
  reactiveWakesUsed,
  ready,
  onAsk,
}: {
  run: RunProjection;
  advisorView: AdvisorView | null;
  reactiveWakesUsed: number;
  ready: boolean;
  onAsk: () => void;
}) {
  const lastObservation = (advisorView?.ledger ?? []).filter((row) => row.kind === "observation").at(-1);
  const payload = lastObservation?.payload as { model?: string; effort?: string } | undefined;
  return (
    <section class="card lane advisor-lane" aria-labelledby="advisor-heading">
      <header class="lane-head">
        <div>
          <p class="eyebrow">advisory supervisor · zero authority</p>
          <h2 id="advisor-heading">Adviser</h2>
        </div>
        <span class="chip chip-advisor">
          {run.goal?.advisor?.provider === "codex" ? "Codex" : "Claude"}
          {" · "}
          {run.goal?.advisor?.effort === "medium" ? "medium effort" : "strong (high effort)"}
        </span>
      </header>
      <p class="model-line">
        Model:{" "}
        {payload?.model ? (
          <>
            <code>{payload.model}</code>
            {" · reasoning "}
            {payload.effort ?? run.goal?.advisor?.effort ?? "high"}
            {" (provider default row, resolved per wake)"}
          </>
        ) : (
          "resolved from the provider's default row at the first wake"
        )}
      </p>
      <p class="state-line">
        Wakes used: {reactiveWakesUsed} of{" "}
        {(run.goal?.advisor?.reactiveWakeUnits ?? 2) + (run.advisor?.extendedReactiveWakeUnits ?? 0)} reactive
        + {run.goal?.advisor?.retrospectiveWakeUnits ?? 1} reserved retrospective · Triggers recorded:{" "}
        {run.advisor?.triggerCount ?? 0}
      </p>
      <p class="state-line">
        Adviser usage: {advisorView?.accounting?.advisorUsage.totalTokens ?? 0} tokens (separate bucket; never
        part of the worker-loop overhead gate) · Combined informational ratio:{" "}
        {advisorView?.accounting?.combinedCoordinationRatio != null
          ? `${advisorView.accounting.combinedCoordinationRatio.toFixed(4)}×`
          : "n/a"}
      </p>
      <button type="button" class="btn" onClick={onAsk} disabled={!ready || Boolean(run.completedAt)}>
        {Icon.message({ size: 15 })}
        <span>Ask the adviser</span>
      </button>
      <ol class="packet-list" aria-label="Adviser observations">
        {(advisorView?.ledger ?? [])
          .filter((row) => row.kind === "observation")
          .map((row) => {
            const output = (row.payload as any)?.output as
              | {
                  observations?: Array<{
                    severity: string;
                    summary: string;
                    eventIds: string[];
                    recommendationCode?: string;
                  }>;
                }
              | undefined;
            return (
              <li key={`${row.seq}`}>
                <strong class="packet-type">
                  wake {(row.wakeId ?? "").slice(0, 13)} · {String((row.payload as any)?.trigger?.kind ?? "observation")}
                </strong>
                {(output?.observations ?? []).map((observation, index) => (
                  <article key={`${row.seq}-${index}`} class="advisor-card">
                    <p>
                      [{observation.severity}] {observation.summary}
                    </p>
                    <small>
                      events: {observation.eventIds.join(", ") || "none"}
                      {observation.recommendationCode ? ` · suggestion code: ${observation.recommendationCode}` : ""}
                    </small>
                  </article>
                ))}
              </li>
            );
          })}
        {(advisorView?.ledger ?? [])
          .filter((row) => row.kind === "failure")
          .map((row) => (
            <li key={`failure-${row.seq}`}>
              <strong class="packet-type">adviser failure</strong>
              <p>{String((row.payload as any)?.code ?? "failure")} — the worker run was not affected.</p>
            </li>
          ))}
      </ol>
      {advisorView?.files?.length ? (
        <details class="diag">
          <summary>Adviser note files (untrusted model output)</summary>
          <ul>
            {advisorView.files.map((file) => (
              <li key={file.name}>
                <code>{file.path}</code> · {file.size} bytes · <code>{file.sha256}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

/** Messages about a working provider, which only this view shows. */
export type LiveMessage = { activity: AgentActivityEntry } | { identity: AgentModelIdentity };

export function ExecutionView({
  run,
  ready,
  listen,
  onAsk,
}: {
  run: RunProjection;
  ready: boolean;
  listen: (listener: (message: LiveMessage) => void) => () => void;
  onAsk: () => void;
}) {
  const [activity, setActivity] = useState<AgentActivityEntry[]>([]);
  const [identity, setIdentity] = useState<Record<string, AgentModelIdentity>>({});
  const [advisorView, setAdvisorView] = useState<AdvisorView | null>(null);
  const identify = (item: AgentModelIdentity) =>
    setIdentity((current) => ({ ...current, [`${item.runId}:${item.role}`]: item }));
  useEffect(() => listen((message) => {
    if ("identity" in message) return identify(message.identity);
    const entry = message.activity;
    setActivity((current) =>
      current.some((existing) => existing.seq === entry.seq) ? current : [...current.slice(-799), entry]);
  }), []);

  // Fill in what happened before this view opened; the entries dedupe by seq.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    readWithSession(`/api/runs/${encodeURIComponent(run.runId)}/activity`)
      .then(async (response) => (response.ok ? response.json() : {}))
      .then((body: { entries?: AgentActivityEntry[]; identity?: Partial<Record<ProviderRole, AgentModelIdentity>> }) => {
        if (cancelled) return;
        const entries = body.entries ?? [];
        if (entries.length) {
          setActivity((current) => {
            const seen = new Set(current.map((entry) => entry.seq));
            const merged = [...current, ...entries.filter((entry) => !seen.has(entry.seq))];
            merged.sort((left, right) => left.seq - right.seq);
            return merged.slice(-800);
          });
        }
        for (const item of Object.values(body.identity ?? {})) if (item) identify(item);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [run.runId, ready]);

  // Adviser ledger writes live in the sidecar, so their completion does not
  // advance the core projection sequence. The service still publishes a fresh
  // projection object after each wake; depending on that object ensures the
  // adviser view is refetched for same-sequence terminal outcomes.
  const advisorEnabled = run.goal?.advisor?.enabled === true;
  useEffect(() => {
    if (!advisorEnabled || !ready) {
      setAdvisorView(null);
      return;
    }
    let cancelled = false;
    readWithSession(`/api/runs/${encodeURIComponent(run.runId)}/advisor`)
      .then(async (response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!cancelled && body) setAdvisorView(body);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [run, advisorEnabled, ready]);

  // Consumed reactive wake units, mirroring AdvisorService.consumedWakeUnits:
  // only wakes that reached a guarded model start, and never the reserved
  // retrospective. advisorUsage.wakeCount counts every claimed wake (including
  // the retrospective and wakes that consumed no unit), so rendering it
  // against the reactive budget overstates consumption.
  const reactiveWakesUsed = (advisorView?.ledger ?? []).filter((row) => {
    const payload = row.payload as { modelStarted?: boolean; purpose?: string };
    return (
      row.kind === "wake_outcome" &&
      payload.modelStarted === true &&
      payload.purpose === "advisor_observation"
    );
  }).length;
  const verdictVerification = run.candidate?.manifest.verification ?? [];
  const verdictVerificationPassed = verdictVerification.filter((entry) => entry.outcome === "passed").length;
  const verdictSignedRoles = (["codex", "claude"] as const).filter((role) => run.signoffs?.[role]);
  return (
    <>
      {run.completedAt ? (
        <section class={`card verdict verdict-${run.state}`} aria-labelledby="verdict-heading">
          <p class="eyebrow">Conclusion</p>
          {run.state === "completed_consensus" ? (
            <>
              <h2 id="verdict-heading">Consensus reached — both models signed the same result</h2>
              <p>
                Both providers signed the same recorded outcome manifest. Review and recorded checks support
                assessment of the result; they do not establish that every claim is true.
              </p>
              {run.candidate ? (
                <ul class="verdict-facts">
                  <li>
                    <strong>{run.candidate.manifest.artifacts.length}</strong> files delivered in the workspace
                  </li>
                  <li>
                    <strong>
                      {verdictVerificationPassed}/{verdictVerification.length}
                    </strong>{" "}
                    verification checks passed
                  </li>
                  <li>
                    <strong>{run.candidate.manifest.evidenceLedger.length}</strong> evidence entries ·{" "}
                    <strong>{run.candidate.manifest.knownLimitations.length}</strong> known limitations recorded
                    honestly
                  </li>
                  <li>
                    Signed by <strong>{verdictSignedRoles.join(" and ") || "—"}</strong>
                  </li>
                </ul>
              ) : null}
              {run.candidate?.manifest.artifacts.length ? (
                <div class="verdict-artifacts">
                  <h3>What they delivered</h3>
                  <ul>
                    {run.candidate.manifest.artifacts.slice(0, 8).map((artifact) => (
                      <li key={`verdict-${artifact.path}`}>
                        <code>{artifact.path}</code>
                      </li>
                    ))}
                    {run.candidate.manifest.artifacts.length > 8 ? (
                      <li>…and {run.candidate.manifest.artifacts.length - 8} more in the shared outcome section below.</li>
                    ) : null}
                  </ul>
                </div>
              ) : null}
              {verdictSignedRoles.some((role) => run.signoffs?.[role]?.rationale) ? (
                <div class="verdict-rationales">
                  <h3>Why each model signed</h3>
                  {verdictSignedRoles.map((role) =>
                    run.signoffs?.[role]?.rationale ? (
                      <p key={`rationale-${role}`}>
                        <strong>{PROVIDER_NAME[role]}:</strong> {run.signoffs[role]!.rationale}
                      </p>
                    ) : null,
                  )}
                </div>
              ) : null}
              <p class="verdict-next">
                The delivered files are already live in your workspace — no further action is needed to apply
                them. Use “Export run” above for the complete audited record (events, transcript, checksums), or
                start a new collaboration for the next goal. Each model’s full analysis is in its lane’s work
                packets.
              </p>
            </>
          ) : run.state === "completed_disagreement" ? (
            <>
              <h2 id="verdict-heading">Ended with a recorded disagreement</h2>
              <p>
                The models could not converge on one result. No consensus was manufactured: both positions are
                preserved verbatim in the work packets and in the export.
              </p>
            </>
          ) : (
            <>
              <h2 id="verdict-heading">Collaboration cancelled</h2>
              <p>
                The run ended before a shared outcome. Any workspace changes made before cancellation remain on
                disk for inspection.
              </p>
            </>
          )}
        </section>
      ) : null}
      <div class="lanes">
        <AgentLane role="codex" run={run} activity={activity} identity={identity[`${run.runId}:codex`]} />
        <AgentLane role="claude" run={run} activity={activity} identity={identity[`${run.runId}:claude`]} />
      </div>
      {advisorEnabled ? (
        <AdvisorLane
          run={run}
          advisorView={advisorView}
          reactiveWakesUsed={reactiveWakesUsed}
          ready={ready}
          onAsk={onAsk}
        />
      ) : null}
      <section class="card outcome" aria-labelledby="outcome-heading">
        <p class="eyebrow">Shared outcome</p>
        <h2 id="outcome-heading">{run.candidate ? "Candidate manifest" : "Collaboration in progress"}</h2>
        <dl class="stats">
          <div>
            <dt>Opening barrier</dt>
            <dd>{run.barrierReleased ? "Released" : "Holding peer bytes"}</dd>
          </div>
          <div>
            <dt>Material challenges</dt>
            <dd>{Object.keys(run.materialChallenges).length}</dd>
          </div>
          <div>
            <dt>Codex budget</dt>
            <dd>
              {run.budgets.provider.codex.consumed}/{run.budgets.provider.codex.limit}
            </dd>
          </div>
          <div>
            <dt>Claude budget</dt>
            <dd>
              {run.budgets.provider.claude.consumed}/{run.budgets.provider.claude.limit}
            </dd>
          </div>
        </dl>
        {run.candidate ? (
          <details class="manifest-details diag">
            <summary>View candidate verification manifest</summary>
            <div class="manifest-body">
              <h3>Artifacts</h3>
              {run.candidate.manifest.artifacts.length ? (
                <ul>
                  {run.candidate.manifest.artifacts.map((artifact) => (
                    <li key={`${artifact.path}:${artifact.sha256}`}>
                      <code>{artifact.path}</code> — {artifact.mediaType} — <code>{artifact.sha256}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No artifact was declared.</p>
              )}
              <h3>Evidence ledger</h3>
              {run.candidate.manifest.evidenceLedger.length ? (
                <ul>
                  {run.candidate.manifest.evidenceLedger.map((entry, index) => (
                    <li key={`evidence-${index}`}>{entry}</li>
                  ))}
                </ul>
              ) : (
                <p>No evidence entries were recorded.</p>
              )}
              <h3>Verification ledger</h3>
              <ul>
                {run.candidate.manifest.verification.map((entry, index) => (
                  <li key={`${entry.command}:${index}`}>
                    <strong>{entry.outcome}</strong> — <code>{entry.command}</code>
                    <p>{entry.evidence}</p>
                  </li>
                ))}
              </ul>
              {run.candidate.manifest.knownLimitations.length ? (
                <>
                  <h3>Known limitations</h3>
                  <ul>
                    {run.candidate.manifest.knownLimitations.map((limitation) => (
                      <li key={limitation}>{limitation}</li>
                    ))}
                  </ul>
                </>
              ) : null}
              <p>
                <strong>Manifest digest:</strong> <code>{run.candidate.digest}</code>
              </p>
              <p>
                <strong>Verification digest:</strong> <code>{run.candidate.verificationDigest}</code>
              </p>
            </div>
          </details>
        ) : null}
      </section>
    </>
  );
}
