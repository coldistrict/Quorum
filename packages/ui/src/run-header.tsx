import { getPlanningLimits, planningMinutes, type RunProjection } from "@collab/contracts";
import { CornerDownRight, Folder } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { billingLabel } from "./billing.tsx";
import { projectName } from "./projects.tsx";
import { describeError } from "./errors.ts";
import { reviewKind } from "./review-settings.tsx";
import { Icon, PROVIDER_NAME, ProviderMark, RelativeTime, StatusPill, firstLine, humanize, runStatus } from "./ui.tsx";

/** The project, unless it only repeats the brief's title, and when the work ran. */
export function RunContext({ run }: { run: RunProjection }) {
  const project = projectName(run);
  const started = run.goal?.createdAt;
  return (
    <div class="breadcrumb">
      {project !== firstLine((run.goal?.goal ?? "").trim()) && (
        <span class="breadcrumb-project" aria-label="Collaboration project">
          <Folder size={15} aria-hidden="true"/> <strong title={run.goal?.workspace}>{project}</strong>
        </span>
      )}
      {!run.planning && <span>Execution run</span>}
      {started && !run.completedAt && (
        <time dateTime={started} title={new Date(started).toLocaleString()}>Started <RelativeTime at={started} /></time>
      )}
      {run.completedAt && (
        <time dateTime={run.completedAt} title={started && `Started ${new Date(started).toLocaleString()}`}>Finished <RelativeTime at={run.completedAt} /></time>
      )}
    </div>
  );
}

export function RunHeader({
  run, connected,
  exportOutcome,
  onCancel,
  cancelling,
  onContinue,
  onExport,
  onReveal,
}: {
  cancelling: boolean;
  run: RunProjection;
  connected: boolean;
  exportOutcome: { runId: string; destination: string } | null;
  onCancel: () => void;
  onContinue: () => void;
  onExport: () => void;
  onReveal: (what: "export" | "saved") => void;
}) {
  const saved = run.savedAnswer;
  const status = !connected && !run.completedAt ? { label: "Reconnecting", tone: "muted" as const } : runStatus(run);
  // The first line of a brief is its title; the rest follows in body type.
  // A long brief is clamped so the run's status and answer stay near the top;
  // the full text remains in the heading for assistive technology and tests.
  const goalText = (run.goal?.goal ?? "").trim();
  const title = firstLine(goalText);
  const details = goalText.slice(goalText.indexOf(title) + title.length);
  const longBrief = goalText.length > 240 || goalText.split("\n").length > 4;
  const [briefExpanded, setBriefExpanded] = useState(false);
  useEffect(() => setBriefExpanded(false), [run.runId]);
  const calls = run.council?.attempts.length ?? Object.values(run.budgets.provider).reduce((n, b) => n + b.consumed, 0);
  const profile = run.goal?.planningProfile ?? "standard";
  const defaults = getPlanningLimits(profile);
  const activeTime = run.goal?.councilPolicy === 3 || run.goal?.council?.version === 3;
  const minutes = activeTime && run.goal?.stopConditions?.maxDurationMinutes == null ? null : (run.goal?.stopConditions?.maxDurationMinutes ?? planningMinutes(profile, run.goal?.planningLength)) + (run.planning?.extraMinutes ?? 0);
  const limit = run.planning
    ? run.goal?.usefulWorkBudget.combined ?? defaults.maxCalls
    : Object.values(run.budgets.provider).reduce((n, b) => n + b.limit, 0);

  const providerSummary = (
    <div class="run-meta-line">
      {(["codex", "claude"] as const).map((role) => (
        <span key={role} class="run-meta-item">
          <ProviderMark role={role} size="sm" />
          <span>{PROVIDER_NAME[role]}: {billingLabel(run.billing[role])}</span>
        </span>
      ))}
      <span class="run-meta-item">
        {Icon.spark({ size: 13 })}
        <span>{calls} of {limit} provider calls used</span>
      </span>
    </div>
  );
  return (
    <section class="card run-header" aria-labelledby="run-goal-heading">
      <div class="run-title-row">
        <div class="run-title">
          <h2
            id="run-goal-heading"
            tabIndex={-1}
            class={[title.length > 90 && "brief-long", longBrief && !briefExpanded && "brief-clamped"].filter(Boolean).join(" ") || undefined}
          >
            <span class="brief-title">{title}</span>
            {details ? <span class="brief-rest">{details}</span> : null}
          </h2>
          {longBrief ? (
            <button
              type="button"
              class="brief-toggle"
              aria-expanded={briefExpanded}
              aria-controls="run-goal-heading"
              onClick={() => setBriefExpanded((value) => !value)}
            >
              {briefExpanded ? "Show less of the brief" : "Show the full brief"}
            </button>
          ) : null}
        </div>
        <div class="run-primary-actions">
          <StatusPill tone={status.tone} class="state-chip">
            {status.label}
          </StatusPill>
          {!run.completedAt ? (
            <button type="button" class="btn" onClick={onCancel} disabled={cancelling}>
              {Icon.stop({ size: 14 })} {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          ) : (
            run.planning ? <button type="button" class="btn btn-primary" onClick={onContinue}>
              <CornerDownRight size={16}/> Continue in project
            </button> : <button type="button" class="btn" onClick={onExport}>{Icon.download({ size: 15 })} Export run</button>
          )}
        </div>
      </div>
      {run.planning ? null : (
        <div class="run-snapshot" aria-label="Collaboration snapshot">
          <div>
            <span>Codex</span>
            <strong>{humanize(run.workers.codex.state)}</strong>
          </div>
          <div>
            <span>Claude</span>
            <strong>{humanize(run.workers.claude.state)}</strong>
          </div>
          <div>
            <span>Action queue</span>
            <strong>{run.actions.length ? `${run.actions.length} waiting` : "Clear"}</strong>
          </div>
          <div>
            <span>Shared outcome</span>
            <strong>
              {run.candidate ? "Candidate available" : run.completedAt ? "Completed" : "In progress"}
            </strong>
          </div>
        </div>
      )}
      {run.planning ? null : providerSummary}
      {exportOutcome && exportOutcome.runId === run.runId ? (
        <p class="export-note">
          {Icon.check({ size: 14 })}
          <span>
            Exported document (when available), events, and review history with checksums to{" "}
            <code>{exportOutcome.destination}</code>
            {" "}<button type="button" class="link-button" onClick={() => onReveal("export")}>Show in Finder</button>
          </span>
        </p>
      ) : null}
      {saved && "path" in saved ? (
        <p class="saved-note">
          {Icon.check({ size: 14 })}
          <span>
            Saved to <code>{saved.path}</code>
            {" "}<button type="button" class="link-button" onClick={() => onReveal("saved")}>Show in Finder</button>
          </span>
        </p>
      ) : saved ? (
        <p class="saved-note saved-note-failed">
          {Icon.alert({ size: 14 })}
          <span>This answer was not saved to your folder. {describeError(saved.error, "The file could not be written.")} The answer itself is safe here.</span>
        </p>
      ) : null}
      <details class="run-details">
        <summary>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
          <span>Run details</span>
          <small>{run.planning ? `${run.council ? "Council" : reviewKind(run)} · ${calls} of ${limit} calls · ${minutes === null ? "No time limit" : Math.ceil(minutes) + " min limit"}` : "Permissions, resources, limits, and diagnostics"}</small>
        </summary>
        <div class="run-details-body">
          {run.planning ? <>{!run.council && providerSummary}
            <p class="project-info"><Folder size={15}/>{run.goal?.workspace}</p>
            <button type="button" class="btn btn-sm" onClick={onExport}>{Icon.download()} Export run</button>
          </> : null}
          <div class="run-meta">
            {run.planning ? null : <span
              class={
                run.overhead == null
                  ? "chip chip-muted"
                  : run.overhead.passed
                    ? "chip chip-ok"
                    : run.overhead.provisional
                      ? "chip chip-warn chip-dashed"
                      : "chip chip-bad"
              }
              title={
                run.overhead
                  ? `${run.overhead.gateVersion ?? "overhead gate"}: ${
                      run.overhead.workerBurstCount ?? 0
                    } worker bursts; coordination tokens ${
                      run.overhead.coordinationTokenUpper ?? 0
                    }; mixed coordinator bytes ${
                      run.overhead.mixedCoordinatorBytes ?? 0
                    } of ${run.overhead.absoluteAllowanceBytes ?? 0} allowed`
                  : undefined
              }
            >
              Worker-loop overhead:{" "}
              {run.overhead?.ratio != null
                ? `${run.overhead.ratio.toFixed(4)}×`
                : run.overhead
                  ? "no positive useful-work bound yet"
                  : "no usage yet"}
              {run.overhead
                ? run.overhead.passed
                  ? run.overhead.passedBy === "absolute"
                    ? " · within the small-run byte allowance"
                    : " · within 1.05×"
                  : run.overhead.provisional
                    ? " · provisional — may still recover"
                    : " · gate failed"
                : ""}
            </span>}
            <span class="chip chip-muted">
              Sandbox:{" "}
              {run.goal?.authority.permissionPreset === "read_only"
                ? "read-only"
                : run.goal?.authority.permissionPreset === "auto"
                  ? "auto workspace-write"
                  : "workspace-write"}
            </span>
            <span class="chip chip-muted">{!run.planning ? `Resources: ${run.goal?.resourceMode ?? "automatic"}`
              : run.goal?.resourceMode === "serialized" ? "Codex and Claude take turns"
              : "Codex and Claude work at the same time when memory allows"}</span>
            {run.goal?.stopConditions?.maxDurationMinutes ? (
              <span class="chip chip-muted">Stop: {run.planning ? Math.ceil(minutes!) : run.goal.stopConditions.maxDurationMinutes} min</span>
            ) : null}
            {run.goal?.unattended ? <span class="chip chip-muted">Keeps going without you</span> : null}
            {run.goal?.workspace ? (
              <span class="chip chip-muted chip-path" title={run.goal.workspace}>
                {Icon.folder({ size: 12 })} {run.goal.workspace}
              </span>
            ) : null}
          </div>
          {run.overheadNotice ? (
            <p class="overhead-notice">
              Worker-loop overhead gate breached at a stable boundary ({humanize(run.overheadNotice.boundary)}
              ):{" "}
              {run.overheadNotice.ratio != null
                ? `${run.overheadNotice.ratio.toFixed(4)}× of the 1.05× ceiling`
                : "no positive useful-work lower bound"}
              , {run.overheadNotice.mixedCoordinatorBytes} coordinator bytes of{" "}
              {run.overheadNotice.absoluteAllowanceBytes} allowed across {run.overheadNotice.workerBurstCount}{" "}
              worker bursts. This notice is informational and required no action; the run was never
              interrupted by it.
            </p>
          ) : null}
          {run.goal?.attachments?.length ? (
            <details class="run-attachments diag">
              <summary>Attachments ({run.goal.attachments.length} immutable references)</summary>
              <ul>
                {run.goal.attachments.map((attachment) => (
                  <li key={`${attachment.path}:${attachment.sha256}`}>
                    <code>{attachment.path}</code> · {attachment.size} bytes · {attachment.mediaType} ·{" "}
                    <code>{attachment.sha256}</code>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      </details>
    </section>
  );
}
