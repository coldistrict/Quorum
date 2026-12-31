import { appName } from "./desktop.ts";
import { useState } from "preact/hooks";
import { SlidersHorizontal } from "lucide-preact";
import {
  COUNCIL_ROUNDS,
  CONNECTION_TEST_MINUTES,
  COUNCIL_MINUTES,
  NEW_COUNCIL_POLICY,
  PRIMARY_MINUTES,
  geminiMinutes,
  type CouncilPolicy,
  councilBudget,
  getPlanningLimits,
  PLANNING_LENGTHS,
  MIN_COMBINED_PLANNING_CALLS,
  MIN_PLANNING_CALLS_PER_PROVIDER,
  PLANNING_FILE_BUDGET_BYTES,
  PLANNING_PROFILES,
  type PlanningLength,
  type PlanningProfile,
  type RunProjection,
} from "@collab/contracts";
import type { ComponentChildren } from "preact";
import { Icon } from "./ui.tsx";

export const reviewNames: Record<PlanningProfile, string> = {
  quick: "Quick",
  standard: "Standard",
  deep: "Deep review",
};

/** What kind of review this was, in a few words. */
export function reviewKind(run: RunProjection): string {
  if (run.goal?.document) return "Document review";
  return reviewNames[run.goal?.planningProfile ?? "standard"] + (run.goal?.planningLength === "full" ? " · Full plan" : "");
}

type LimitField = "perProvider" | "combined" | "maxDurationMinutes";
type CustomLimits = Partial<Record<LimitField, string>>;

export function CouncilLimits({ policy, rounds }: { policy: CouncilPolicy; rounds: number }) {
  if (policy === 3) return <>
    Subscription only · up to {councilBudget(rounds).combined} extra calls. No per-answer cutoff.
    Any active time limit you choose includes Council. The separate connection test can take up to {CONNECTION_TEST_MINUTES} minutes.
  </>;
  return <>
    Subscription only · up to {councilBudget(rounds).combined} extra calls and {COUNCIL_MINUTES} minutes of work.
    {" "}Gemini gets up to {geminiMinutes(policy)} minutes per call, Codex and Claude {PRIMARY_MINUTES} each.
    {" "}Long calls use subscription allowance, can delay queued reviews and may shorten or block later checks.
    {" "}A separate connection test can take up to {CONNECTION_TEST_MINUTES} minutes.
  </>;
}

export function ReviewSettings({ projectKey, document, children }: {
  projectKey: string;
  /** How long the person's own document is, if that is what gets reviewed. It has one mode and no answer to size. */
  document: PlanningLength | null;
  /** Settings that belong to every review. */
  children?: ComponentChildren;
}) {
  const [chosen, setProfile] = useState<PlanningProfile>("standard");
  const [length, setLength] = useState<PlanningLength>("brief");
  const profile = document ? "quick" : chosen;
  const [automatic, setAutomatic] = useState(true);
  const [effort, setEffort] = useState("high");
  // Preserve custom values when comparing modes, including blank fields.
  const [edits, setEdits] = useState<Partial<Record<PlanningProfile, CustomLimits>>>({});
  const limits = getPlanningLimits(profile);
  const caps = PLANNING_PROFILES.deep;
  const defaults = {
    perProvider: limits.perProvider,
    combined: limits.maxCalls,
    maxDurationMinutes: "",
  };
  const value = (field: LimitField) => edits[profile]?.[field] ?? String(defaults[field]);
  const display = (field: LimitField) => value(field) || defaults[field];
  const numeric = (field: LimitField, min: number, max: number) => (
    <input
      name={field} type="number" min={min} max={max}
      value={value(field)} placeholder={field === "maxDurationMinutes" ? "No limit" : String(defaults[field])}
      onInput={(event) => {
        const next = event.currentTarget.value;
        setEdits((prev) => ({ ...prev, [profile]: { ...prev[profile], [field]: next } }));
      }}
      onInvalid={(event) => event.currentTarget.closest("details")?.setAttribute("open", "")}
    />
  );
  return (
    <>
      {!document && <><div class="review-mode">
        <span>Review mode</span>
        <div role="radiogroup" aria-label="Review mode" aria-describedby="review-summary">
          {(["quick", "standard", "deep"] as const).map((mode) => (
            <label key={mode}>
              <input type="radio" name="planningProfile" value={mode}
                checked={mode === profile} onChange={() => setProfile(mode)} />
              {reviewNames[mode]}
            </label>
          ))}
        </div>
        <small id="review-summary" aria-live="polite">
          {profile === "deep"
            ? `Up to ${limits.maxRounds} challenge rounds and ${limits.maxRevisions} automatic revisions. The shared call budget cannot cover both maximums. The models may agree early or stop with unresolved issues if feedback repeats.`
            : "One challenge round and up to one automatic revision."}
          {profile === "standard" && " If needed, you can request a final revision."}
        </small>
      </div>
      <div class="review-mode">
        <span>Answer length</span>
        <div role="radiogroup" aria-label="Answer length" aria-describedby="length-summary">
          {(["brief", "full"] as const).map((option) => (
            <label key={option}>
              <input type="radio" name="planningLength" value={option}
                checked={option === length} onChange={() => setLength(option)} />
              {option === "brief" ? "Brief" : "Full plan"}
            </label>
          ))}
        </div>
        <small id="length-summary">
          {length === "full"
            ? `Up to ${PLANNING_LENGTHS.full.toLocaleString()} words. It takes longer and uses more of your allowance, because every draft and review is longer too.`
            : `Up to ${PLANNING_LENGTHS.brief} words.`}
        </small>
      </div></>}
      {profile === "deep" && (
        <div class="automatic-council">
          <label class="toggle-row">
            <input type="checkbox" name="autoCouncil" checked={automatic}
              aria-describedby="automatic-summary" onChange={(e) => setAutomatic(e.currentTarget.checked)} />
            <span>Automatic Gemini review</span>
          </label>
          {automatic && (
            <label class="critic-effort">
              Gemini Neon
              <select name="councilEffort" aria-label="Gemini Neon effort" value={effort} onChange={(e) => setEffort(e.currentTarget.value)}>
                <option value="high">High</option>
                <option value="xhigh">Extra High</option>
              </select>
            </label>
          )}
          <small id="automatic-summary">
            {automatic ? <>
              After both reviewers agree, Gemini critiques the answer. If it finds something material, Codex and Claude
              respond and Gemini checks again, for at most {COUNCIL_ROUNDS} rounds. It ends sooner if all three agree or Gemini has nothing new to add. What Gemini still
              disputes then stays open for you.
              <br />
              Starting shares the brief, constraints, conditions, clarifications and agreed text with Google.
              The text may quote files. {appName} leaves out attachments and the private debate.
              {" "}<CouncilLimits policy={NEW_COUNCIL_POLICY} rounds={COUNCIL_ROUNDS} />
            </> : "Codex and Claude will finish the review without sending anything to Gemini."}
          </small>
        </div>
      )}
      <div class="keep-going">
        <label class="toggle-row">
          <input type="checkbox" name="unattended" aria-describedby="unattended-summary" />
          <span>Keep going without me</span>
        </label>
        <small id="unattended-summary">
          Instead of asking you, the models decide and list what they decided. A malformed reply can be corrected. Uncertain sends are never retried automatically. A silent call can block the queue indefinitely. Set an optional time limit below for unattended work.
        </small>
      </div>
      <details class="advanced-settings">
        <summary>
          <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
          <SlidersHorizontal size={16} />
          <span class="limits-summary">
            <span>Context and limits</span>
            <small>{display("perProvider")} calls each · {display("combined")} combined · {display("maxDurationMinutes") ? display("maxDurationMinutes") + " min" : "No time limit"}</small>
          </span>
        </summary>
        <p class="settings-intro">
          Both models get the same files and conditions. {document
            ? "The first reviews take two calls. Changes take three more, including both checks. Corrections also count."
            : <>The first pass takes at least {MIN_COMBINED_PLANNING_CALLS} calls.
          Each extra challenge round takes two. A revision takes three, including both reviews. Corrections also count.</>}
        </p>
        <div class="settings-grid">
          <label class="settings-wide">
            Selected text files (one path within the optional project per line)
            {/* A relative path belongs only to the folder where it was selected. */}
            <textarea key={projectKey} name="attachmentPaths" rows={3} placeholder="requirements.md" />
            <small>
              One file can use the full {PLANNING_FILE_BUDGET_BYTES / 1000} KB shared limit. {appName} saves redacted snapshots in the order listed
              and skips binary files and files that do not fit. Changing folders clears this list.
            </small>
          </label>
          <label class="settings-wide">
            Required conditions (optional, one per line)
            <textarea name="completionEvidence" rows={3} placeholder="Fit the plan into two hours per week." />
            <small>Each condition is checked explicitly by both reviewers before the answer counts as ready.</small>
          </label>
          <div class="review-limits settings-wide">
            <label>
              Calls per provider ({MIN_PLANNING_CALLS_PER_PROVIDER}–{caps.perProvider})
              {numeric("perProvider", MIN_PLANNING_CALLS_PER_PROVIDER, caps.perProvider)}
            </label>
            <label>
              Combined calls ({MIN_COMBINED_PLANNING_CALLS}–{caps.maxCalls})
              {numeric("combined", MIN_COMBINED_PLANNING_CALLS, caps.maxCalls)}
            </label>
            <label>
              Active review time (optional, min)
              {numeric("maxDurationMinutes", 1, 1440)}
            </label>
            <small class="settings-wide">
              Leave time blank to keep waiting. A limit of 1–1,440 minutes covers the entire review, including Council.
              Parallel calls count once. Sleep, pauses and queue time are excluded.
              Quorum checks in after 15 quiet minutes or 30 minutes on a call and keeps waiting unless you stop it.
            </small>
          </div>
          <label class="toggle-row settings-wide">
            <input type="checkbox" name="keepStageThreads" value="yes" />
            <span>Keep individual Codex threads in recent history
              <small>By default, each stage is filed in the Codex project and archived after the call. Open any saved session from Activity. Desktop sidebar grouping can differ.</small>
            </span>
          </label>
          {children}
        </div>
      </details>
    </>
  );
}
