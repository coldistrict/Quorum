import type { RunProjection } from "@collab/contracts";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { Destination, Examples, ModelFields } from "./brief.tsx";
import { appName } from "./desktop.ts";
import { applyFields, readFields, type SavedState } from "./drafts.ts";
import { ReviewSettings } from "./review-settings.tsx";
import { Icon } from "./ui.tsx";

export interface ComposerProps {
  goal: string;
  setGoal: (value: string) => void;
  legacyDemo: boolean;
  csrf: string;
  workspace: string;
  runs: RunProjection[];
  projectRunId: string;
  continueId: string;
  changeProject: (id: string, path: string) => void;
  active: boolean;
  applyWorkspace: (path: string) => void;
  chooseWorkspace: () => void;
  workspacePickerOpen: boolean;
  workspacePickerError: string;
  readableRootsText: string;
  onReadableRoots: (value: string) => void;
  advisorSetupEnabled: boolean;
  setAdvisorSetupEnabled: (value: boolean) => void;
  onSubmit: (event: Event) => void;
  submitting: boolean;
  submitError: string;
  /** A draft to put back, and a flag that turns true once it has loaded. */
  draft: { current: SavedState };
  draftLoaded: boolean;
  onFields: (fields: Record<string, string | boolean>) => void;
}

export function Composer(props: ComposerProps) {
  const {
    legacyDemo,
    csrf,
    workspace,
    runs, projectRunId, changeProject, active, continueId,
    applyWorkspace,
    chooseWorkspace,
    workspacePickerOpen,
    workspacePickerError,
    readableRootsText,
    onReadableRoots,
    advisorSetupEnabled,
    setAdvisorSetupEnabled,
    onSubmit,
    submitting,
    submitError,
  } = props;
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (props.draftLoaded && props.draft.current.fields && formRef.current) {
      applyFields(formRef.current, props.draft.current.fields);
    }
  }, [props.draftLoaded]);
  const { goal, setGoal } = props;
  useLayoutEffect(() => {
    if (submitError) errorRef.current?.focus();
  }, [submitError]);
  const workspaceField = (
      <div class="workspace-field">
        {legacyDemo ? <label for="workspace">Project or workspace</label> :
          <Destination continueId={continueId} runs={runs} active={active} workspace={workspace} projectRunId={projectRunId} change={changeProject} goal={goal}/>}
        <div class="workspace-picker-row">
          <input
            id="workspace"
            aria-label="Project or workspace"
            name="workspace"
            type="text"
            required={legacyDemo}
            placeholder={legacyDemo ? "/path/to/project" : "Use a local folder instead (optional)"}
            value={workspace}
            onInput={(event) => applyWorkspace(event.currentTarget.value)}
            aria-describedby={
              workspacePickerError ? "workspace-help workspace-picker-error" : "workspace-help"
            }
          />
          <button
            type="button"
            class="btn choose-folder"
            onClick={chooseWorkspace}
            disabled={!csrf || workspacePickerOpen}
          >
            {Icon.folder({ size: 15 })}
            {workspacePickerOpen ? "Choosing…" : "Choose folder…"}
          </button>
        </div>
        {legacyDemo && <small id="workspace-help">Choose a folder from this computer, or enter its absolute path.</small>}
        {workspacePickerError ? (
          <small id="workspace-picker-error" class="field-error">
            {workspacePickerError}
          </small>
        ) : null}
      </div>
  );
  return (
    <form class="composer" ref={formRef} onSubmit={onSubmit} aria-busy={submitting}
      onInput={(event) => props.onFields(readFields(event.currentTarget))}
      onChange={(event) => props.onFields(readFields(event.currentTarget))}>
      <fieldset class="composer-fields" disabled={submitting}>
      {legacyDemo ? workspaceField : null}
      <div class="brief-box">
      <label class="goal-field">
        {legacyDemo
          ? "What should Codex and Claude accomplish together?"
          : "Your brief"}
        <textarea
          ref={goalRef}
          name="goal"
          aria-label={legacyDemo ? undefined : "What would you like help answering, deciding, or planning?"}
          rows={4}
          required
          value={goal}
          onInput={(event) => setGoal(event.currentTarget.value)}
          placeholder={
            legacyDemo
              ? "Describe the outcome both providers should deliver in the workspace…"
              : "What would you like to figure out together?"
          }
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
      </label>
      {!legacyDemo && !goal && <Examples onChoose={value => { setGoal(value); goalRef.current?.focus(); }} />}
      </div>
      {!legacyDemo && <>{workspaceField}<ModelFields/></>}
      {legacyDemo ? (
        <details class="advanced-settings">
          <summary>
            <span class="disclosure-chevron" aria-hidden="true">{Icon.chevron({ size: 14 })}</span>
            Advanced settings
          </summary>
          <p class="settings-intro">
            Default: workspace-write asks on first mutation, network off, automatic resource scheduling,
            4 challenge bursts, and 24 provider bursts.
          </p>
          <fieldset class="settings-group">
            <legend>Execution boundaries</legend>
            <div class="settings-grid">
              <label>
                Permission preset
                <select name="permissionPreset">
                  <option value="auto" selected>
                    Auto — workspace commands run without asking (recommended)
                  </option>
                  <option value="default">Ask — approve each workspace mutation</option>
                  <option value="read_only">Read-only — mechanically deny mutations</option>
                </select>
                <small>
                  Auto still asks before anything destructive, network-touching, installing, or outside
                  the workspace.
                </small>
              </label>
              <label>
                Resource mode
                <select name="resourceMode">
                  <option value="automatic">Automatic — parallel unless pressure requires serialization</option>
                  <option value="serialized">Serialized — run only one provider burst at a time</option>
                </select>
              </label>
              <label>
                Stop after provider work (minutes, optional)
                <input name="maxDurationMinutes" type="number" min={1} max={1440} step={1} />
              </label>
            </div>
          </fieldset>
          <fieldset class="settings-group">
            <legend>Context and budgets</legend>
            <div class="settings-grid">
              <label class="settings-wide">
                Attachments (one workspace-contained path per line)
                <textarea name="attachmentPaths" rows={3} placeholder={"requirements.md\nreferences/example.png"} />
                <small>
                  Stored as path, size, media type, and SHA-256 references; file bytes are not copied into
                  the event store.
                </small>
              </label>
              <label class="settings-wide">
                Additional read-only folders (one absolute path per line, optional)
                <textarea
                  name="readableRoots"
                  rows={2}
                  placeholder={"/path/to/monorepo-root"}
                  value={readableRootsText}
                  onInput={(event) => onReadableRoots(event.currentTarget.value)}
                />
                <small>
                  Prefilled with the folder above the workspace so parent-repo reads need no approval. Reads
                  here proceed without a card; writing stays limited to the workspace.
                </small>
              </label>
              <label>
                Useful-work bursts per provider (default 24)
                <input name="perProvider" type="number" min={1} max={200} step={1} />
              </label>
              <label>
                Bursts per material challenge (default 4)
                <input name="perMaterialChallenge" type="number" min={1} max={50} step={1} />
              </label>
            </div>
          </fieldset>
          <fieldset class="settings-group advisor-settings">
            <legend>Optional adviser</legend>
            <label class="toggle-row">
              <input
                name="advisorEnabled"
                type="checkbox"
                value="true"
                checked={advisorSetupEnabled}
                onChange={(event) => setAdvisorSetupEnabled(event.currentTarget.checked)}
              />
              <span>
                Enable the advisory supervisor
                <small>
                  Off by default. It observes the run and writes event-linked notes with zero authority.
                </small>
              </span>
            </label>
            {advisorSetupEnabled ? (
              <div class="settings-grid advisor-options">
                <label>
                  Adviser provider
                  <select name="advisorProvider">
                    <option value="claude">Claude (default)</option>
                    <option value="codex">Codex</option>
                  </select>
                </label>
                <label>
                  Adviser effort
                  <select name="advisorEffort">
                    <option value="high">Strong (high effort, default)</option>
                    <option value="medium">Medium — economize</option>
                  </select>
                </label>
              </div>
            ) : null}
          </fieldset>
          <p class="settings-footnote">
            Starting a normal collaboration authorizes bounded provider turns only after both subscription
            billing routes are proven. The dashboard labels allowance versus existing-credit usage before the
            first turn.
          </p>
        </details>
      ) : (
        <ReviewSettings projectKey={workspace.trim() || projectRunId} />
      )}
      </fieldset>
      {submitError ? (
        <p class="composer-error" ref={errorRef} role="alert" tabIndex={-1}>
          {Icon.alert({ size: 16 })}<span>{submitError}</span>
        </p>
      ) : null}
      <div class="composer-footer">
        <small class="composer-footnote">
          {Icon.lock({ size: 13 })}
          {legacyDemo
            ? "Both providers must prove a subscription billing route before any model turn starts."
            : `Read-only sources. ${appName} checks each subscription before use.`}
        </small>
        <div class="composer-submit">
          <button class="btn btn-primary btn-lg" type="submit" disabled={!csrf || submitting || workspacePickerOpen}>
            {submitting ? <><span class="spinner" aria-hidden="true" /> Starting…</> : <>Start collaboration {Icon.arrow({ size: 16 })}</>}
          </button>
          <small class="shortcut-hint">⌘ / Ctrl + Enter to start</small>
        </div>
      </div>
    </form>
  );
}

export function ComposerDialog({ open, onClose, onClosed, children }: { open: boolean; onClose: () => void; onClosed: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="composer-dialog"
      aria-labelledby="new-run-heading"
      onClose={() => { onClose(); onClosed(); }}
      onClick={(event) => {
        // Click on the backdrop (outside the panel) closes the sheet.
        if (event.target === ref.current) onClose();
      }}
    >
      <div class="dialog-panel">
        <div class="dialog-head">
          <div>
            <p class="eyebrow">{appName} workspace</p>
            <h2 id="new-run-heading">New collaboration</h2>
          </div>
          <button type="button" class="btn btn-icon" onClick={onClose} aria-label="Close">
            {Icon.x({ size: 16 })}
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
