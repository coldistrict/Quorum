import { useClock } from "./clock.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { Activity, ArrowUpRight, ChevronRight, CirclePause, Clock3, X } from "lucide-preact";
import { getPlanningLimits, type PlanningCallIdentity, type RunProjection } from "@collab/contracts";
import { callHistory, type Step } from "./history.ts";
import { Markdown, PhaseTimeline } from "./planning-view.tsx";
import { PHASE_NAME, ROLES, challengeLabel, planningStages, stillFinishing } from "./stages.ts";
import { ProviderMark, PROVIDER_NAME, ReportedSettings, effortLabel, humanize, modelLabel, planningModelInfo } from "./ui.tsx";

function callLabel(run: RunProjection, step: Step) {
  if (step.phase === "cross_review") return challengeLabel(run, step.key);
  const label = PHASE_NAME[step.phase] || (step.output as { title: string }).title;
  const revision = step.key.match(/(?:document|review):(\d+)/)?.[1];
  return revision && run.planning!.documents.length > 1 ? `${label} · v${revision}` : label;
}

function seconds(ms: number) {
  if (ms > 0 && ms < 1000) return "<1s";
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
}

function Timer({ start }: { start: string }) {
  const elapsed = useClock(() => seconds(Date.now() - Date.parse(start)), 1000);
  return (
    <span class="timer">
      <Clock3 size={13} /> {elapsed}
    </span>
  );
}

function Contribution({
  step,
  label,
  identity,
  close,
  open,
}: {
  step: Step;
  label: string;
  identity?: Step | undefined;
  close: () => void;
  open: (step: Step) => Promise<string>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const output = step.output as {
    title?: string;
    body?: string;
    rationale?: string;
    verdict?: string;
    objections?: { issue: string; correction: string }[];
  };
  const model = identity?.output as PlanningCallIdentity | undefined;
  const [request, setRequest] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      class="composer-dialog contribution"
      ref={ref}
      aria-labelledby="contribution-title"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      <div class="dialog-panel">
        <div class="dialog-head">
          <div>
            <p class="contributor">
              <ProviderMark role={step.role} />
              {PROVIDER_NAME[step.role]} · {label}
            </p>
            <h2 id="contribution-title">{output.title || humanize(output.verdict || "Review")}</h2>
          </div>
          <button
            type="button"
            class="btn btn-icon"
            aria-label="Close contribution"
            onClick={() => ref.current?.close()}
          >
            <X size={16} />
          </button>
        </div>
        <Markdown text={output.body || output.rationale || ""} />
        {output.objections?.map((o) => (
          <div class="objection-fix">
            <strong>{o.issue}</strong>
            <p>{o.correction}</p>
          </div>
        ))}
        {model && (
          <small>
            Sent for this call · {model.model} · {effortLabel(model.effort)} effort<br/>
            <ReportedSettings identity={model}/>
          </small>
        )}
        {identity?.session && (
          <div class="session-link">
            <button
              type="button"
              class="btn"
              disabled={request === "Opening…"}
              onClick={async () => {
                setRequest("Opening…");
                setRequest(await open(identity));
              }}
            >
              Open in {step.role === "codex" ? "Codex" : "Claude Desktop"} <ArrowUpRight size={16} />
            </button>
            <small role="status">
              {request ||
                (identity.session.archived
                  ? "Opening restores this stage to recent history."
                  : "Open this exact session on your Mac.")}
            </small>
          </div>
        )}
      </div>
    </dialog>
  );
}

export function ActivityRail({
  run,
  connected,
  post,
}: {
  run: RunProjection;
  connected: boolean;
  post: (path: string, payload: unknown) => Promise<Response>;
}) {
  const p = run.planning!;
  const [choice, setChoice] = useState<string | null>(null);
  const { stages, running, now } = planningStages(run);
  const next = stages.find((stage) => stage.items.some((item) => item.status === "pending"));
  // A stage nobody has started belongs to both; otherwise one provider is left.
  const nextRole = next && next.items.length > 1 && next.status !== "pending"
    ? next.items.find((item) => item.status === "pending")!.role : undefined;
  // Deep review may add another round first, so what comes next is not known.
  const undecided = run.goal?.planningProfile === "deep" && next?.key === "synthesis" && !p.debateStop;
  const calls = ROLES.reduce((s, role) => s + run.budgets.provider[role].consumed, 0);
  const combined = run.goal?.usefulWorkBudget.combined ?? getPlanningLimits(run.goal?.planningProfile).maxCalls;
  const usage = p.steps.filter((s) => s.phase === "usage");
  const elapsed = usage.reduce((s, entry) => s + entry.durationMs, 0);
  const entries = callHistory(p.steps, p.attempts);
  const current = entries.find((row) => row.id === choice);
  const paused = run.actions.length > 0 || run.state === "paused";
  const finishing = stillFinishing(run);
  const working = !run.completedAt && !paused && connected;
  const inProgress = working ? running : [];
  const activity = run.completedAt
    ? "Activity"
    : !connected
      ? "Last update"
      : paused
        ? "Paused"
        : "Live activity";
  async function open(step: Step) {
    try {
      const r = await post(`/api/runs/${encodeURIComponent(run.runId)}/desktop`, { key: step.key });
      if (r.ok) return "Sent to desktop.";
      if ((await r.json()).error === "CLAUDE_ALREADY_OPEN")
        return "This session is already open. Check Claude Desktop or your terminal.";
    } catch {
      /* Offer recovery without exposing raw provider errors. */
    }
    return "Couldn’t open this saved session. Check the folder and desktop app.";
  }
  return (
    <aside class="activity-rail" aria-label="Provider activity">
      <div class="card activity-card">
        <div class="rail-head">
          <h2>
            {paused ? <CirclePause size={18} /> : <Activity size={18} />} {activity}
          </h2>
          {elapsed > 0 && <small>{seconds(elapsed)} of work</small>}
        </div>
        {!run.completedAt && (
          <div class={paused ? "live-note waiting" : "live-note"} role="status" aria-live="polite">
            <strong>
              {!connected
                ? "Waiting for updates"
                : paused
                  ? run.waitingForMemory ? "Waiting for memory" : "Waiting for you"
                  : now || (calls ? "Preparing the next step" : "Checking both subscriptions")}
            </strong>
            {working && next && !undecided && (
              <small>Next · {nextRole ? `${PROVIDER_NAME[nextRole]} · ` : ""}{next.label}</small>
            )}
            {paused && <small>{finishing ? `${PROVIDER_NAME[finishing]}’s call may still finish.` : "No call is running."} Your progress is saved.</small>}
          </div>
        )}
        <div class="participants">
          {ROLES.map((role) => {
            const budget = run.budgets.provider[role];
            const { requested, lastResponse } = planningModelInfo(run, role);
            const settings = lastResponse ?? requested;
            const call = inProgress.find((entry) => entry.role === role);
            return (
              <div class="participant" key={role}>
                <ProviderMark role={role} />
                <strong>{PROVIDER_NAME[role]}</strong>
                <span class="participant-calls">{budget.consumed}/{budget.limit} calls</span>
                <small>
                  {run.billing[role]?.simulated ? "Demo" : lastResponse ? "Last response" : "Requested"}
                  {" · "}{modelLabel(settings?.model ?? "default")}
                  {settings && <> · {effortLabel(settings.effort)}</>}
                </small>
                {call && <p class="participant-now">{call.stage}{call.startedAt && <Timer start={call.startedAt} />}</p>}
              </div>
            );
          })}
        </div>
        <div class="log-heading">
          <h3>Call history</h3>
          <span>{calls} of {combined} combined</span>
        </div>
        <ol class="call-log">
          {inProgress.map(({ role, stage }) => (
            <li key={role} class="running">
              <ProviderMark role={role} size="sm" />
              <span>
                <strong>{stage}</strong>
                <small>{PROVIDER_NAME[role]} · in progress</small>
              </span>
            </li>
          ))}
          {connected && calls > entries.length + inProgress.length && (
            <li class="repair-note">Some attempts have no saved response.</li>
          )}
          {entries.map(({ id, step, time }) => {
            return (
              <li key={id}>
                <button type="button" onClick={() => setChoice(id)}>
                  <ProviderMark role={step.role} size="sm" />
                  <span>
                    <strong>{callLabel(run, step)}</strong>
                    <small>
                      {PROVIDER_NAME[step.role]}
                      {time ? " · " + seconds(time) : ""}
                    </small>
                  </span>
                  <ChevronRight size={15} />
                </button>
              </li>
            );
          })}
          {!entries.length && !inProgress.length && (
            <li class="empty-log">Completed drafts and reviews will appear here.</li>
          )}
        </ol>
        {p.steps.some((s) => s.session?.projectId && !s.session.archived) && !run.goal?.keepStageThreads && (
          <small class="repair-note">
            A Codex stage could not be archived and may appear in recent history.
          </small>
        )}
        {run.completedAt && <PhaseTimeline run={run} />}
      </div>
      {current && (
        <Contribution
          step={current.step}
          label={callLabel(run, current.step)}
          identity={current.identity}
          close={() => setChoice(null)}
          open={open}
        />
      )}
    </aside>
  );
}
