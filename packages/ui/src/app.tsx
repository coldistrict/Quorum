import { CouncilPanel, CouncilActivity } from "./council.tsx";
import { CornerDownRight, Radio } from "lucide-preact";
import { DuetMark } from "./projects.tsx";
import { BriefHeader, Guide, HowItWorks } from "./brief.tsx";
import { ActivityRail } from "./activity.tsx";
import { appName, desktop } from "./desktop.ts";
import { read, useConnection } from "./connection.ts";
import { openingWords } from "./document-field.tsx";
import { DraftKeeper } from "./drafts.ts";
import { PlanningView } from "./planning-view.tsx";
import { Icon, humanize, runStatus, Timer } from "./ui.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { COUNCIL_ROUNDS, NEW_COUNCIL_POLICY, REMEMBERED_CHOICES, type ActionCard, type AgentActivityEntry, type AgentModelIdentity, type Preferences, type ProviderRole, type RunProjection } from "@collab/contracts";
import { ActionDrawer } from "./actions.tsx";
import { Composer, ComposerDialog, type ComposerProps } from "./composer.tsx";
import { describeError } from "./errors.ts";
import type { LiveMessage } from "./execution.tsx";
import { lazy, memo, useStable } from "./render.tsx";
import { RunContext, RunHeader } from "./run-header.tsx";
import { mergeHistory, mergeRun, pressureNote, type SystemState } from "./runs.ts";
import { Sidebar } from "./sidebar.tsx";
import { THEME_KEY, readTheme, type Theme } from "./theme.ts";

// Every update carries a whole review, and typing a brief changes the page
// too. Each part therefore renders only for its own changes.
const Navigation = memo(Sidebar);
const Header = memo(RunHeader);
const Decisions = memo(ActionDrawer);
const Activity = memo(ActivityRail);
const CouncilLog = memo(CouncilActivity);
const Reading = memo(PlanningView);
const Brief = memo(Composer);
// Only older history and demonstrations use these.
const Execution = lazy(async () => (await import("./execution.tsx")).ExecutionView);
const LegacyTasks = lazy(async () => (await import("./legacy-tasks.tsx")).LegacyBrowser);

export function App() {
  const legacyDemo = new URLSearchParams(window.location.search).get("adapter") === "fake";
  const [runs, setRuns] = useState<RunProjection[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  // fatalError is reserved for a dead session (bootstrap failure): nothing
  // can render without it. Every later failure is a dismissible notice on
  // top of a still-working dashboard.
  const [fatalError, setFatalError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [goal, setGoal] = useState("");
  const [composerVersion, setComposerVersion] = useState(0);
  const [startWith, setStartWith] = useState<"question" | "document">("question");
  const focusRun = useRef(false);
  const followCouncil = useRef<string | null>(null);
  const [workspace, setWorkspace] = useState("");
  const [projectRunId, setProjectRunId] = useState("");
  const [continueId, setContinueId] = useState("");
  const [workspacePickerError, setWorkspacePickerError] = useState("");
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const pickerVersion = useRef(0);
  const [readableRootsText, setReadableRootsText] = useState("");
  const [readableRootsTouched, setReadableRootsTouched] = useState(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const listeners = useRef(new Set<(message: LiveMessage) => void>()).current;
  const tell = (message: LiveMessage) => listeners.forEach((listener) => listener(message));
  const { ready, connected, get, post, reconnect } = useConnection({
    load: refresh,
    events: {
      // Keep history targets steady while background runs stream updates.
      projection: (run: RunProjection) => setRuns((current) => mergeRun(current, run)),
      // Sent on every change, so a memory warning goes away when it is over.
      system: (update: SystemState) => setSystem((current) => ({ ...current, ...update })),
      activity: (activity: AgentActivityEntry) => tell({ activity }),
      identity: (identity: AgentModelIdentity) => tell({ identity }),
    },
    onFatal: setFatalError,
    onNotice: setNotice,
  });
  const drafts = useRef<DraftKeeper>();
  drafts.current ??= new DraftKeeper(
    // A small save outlives the page; browsers refuse that for more than 64 KB.
    (state) => post("/api/ui-state", state, { keepalive: JSON.stringify(state).length < 20_000 }),
    () => setNotice("This brief is too long to keep as a draft. Start the collaboration, or save a copy before you quit."),
  );
  async function restoreDraft(): Promise<void> {
    const saved = await drafts.current!.restore();
    if (!saved) return;
    if (saved.theme === "light" || saved.theme === "dark") setTheme(saved.theme);
    // Whatever was typed while this loaded is newer.
    setGoal((typed) => typed || saved.goal || "");
    setProjectRunId((chosen) => chosen || saved.projectRunId || "");
    setWorkspace((chosen) => chosen || saved.workspace || "");
    setDraftLoaded(true);
  }

  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try {
      if (theme === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage may be unavailable; the choice simply does not persist.
    }
  }, [theme]);

  function dismissPicker() {
    pickerVersion.current++;
    setWorkspacePickerOpen(false);
    setWorkspacePickerError("");
  }

  function changeProject(id: string, path: string) {
    dismissPicker();
    setContinueId("");
    setProjectRunId(id);
    setWorkspace(path);
  }

  function applyWorkspace(path: string): void {
    changeProject("", path);
    if (!legacyDemo || readableRootsTouched) return;
    const trimmed = path.replace(/\/+$/, "");
    const parent = trimmed.split("/").slice(0, -1).join("/");
    setReadableRootsText(parent.includes("/") && parent !== "" ? parent : "");
  }
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [advisorSetupEnabled, setAdvisorSetupEnabled] = useState(false);
  const [exportOutcome, setExportOutcome] = useState<{
    runId: string;
    destination: string;
  } | null>(null);
  const [system, setSystem] = useState<SystemState>({ degraded: false, legacyTasksEnabled: false });
  const selected = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );
  // The history lists finished reviews without their text. One is read in full
  // the first time it is opened, and then kept.
  const opened = selected && !selected.outline ? selected : null;
  const [unread, setUnread] = useState<string | null>(null);
  const [readAgain, setReadAgain] = useState(0);
  useEffect(() => {
    if (!ready || !selected?.outline) return;
    let wanted = true;
    setUnread(null);
    get<RunProjection>(`/api/runs/${encodeURIComponent(selected.runId)}`, "This review could not be read.")
      .then((run) => setRuns((current) => mergeRun(current, run)))
      .catch(() => { if (wanted) setUnread(selected.runId); });
    return () => { wanted = false; };
  }, [ready, selected?.outline, selected?.runId, selected?.seq, readAgain]);
  useEffect(() => { if (connected && unread) setReadAgain((n) => n + 1); }, [connected]);
  // Follow a live handoff once. History, Return to source and an open
  // composer must never be pulled away by an unrelated background review.
  const linkedCouncil = runs.find(run => selected && run.goal?.council?.runId === selected.runId);
  useEffect(() => {
    if (!selected?.goal?.autoCouncil || selected.council || creatorOpen) {
      followCouncil.current = null;
      return;
    }
    if (!selected.completedAt) followCouncil.current = selected.runId;
    if (linkedCouncil && followCouncil.current === selected.runId) {
      followCouncil.current = null;
      openCouncil(linkedCouncil);
    }
  }, [selected, linkedCouncil, creatorOpen]);
  // With nothing selected the composer is the page itself; with a run in
  // focus it opens as a sheet above the run so the run stays visible.
  const heroComposer = !selected;
  const dialogComposer = Boolean(selected) && creatorOpen;
  function focusSelectedRun(): void {
    if (opened && focusRun.current) {
      focusRun.current = false;
      // Another task starts at its top, wherever the last one was scrolled to.
      window.scrollTo(0, 0);
      document.getElementById("run-goal-heading")?.focus({ preventScroll: true });
    }
  }
  useLayoutEffect(() => {
    // A native dialog restores its opener when it closes. Focus the new run
    // after that restoration, or immediately when navigating without a dialog.
    if (!document.querySelector(".composer-dialog[open]")) focusSelectedRun();
  }, [opened?.runId, dialogComposer]);

  async function runAction<T>(path: string, failure: string, payload?: unknown): Promise<T | null> {
    if (!selected) return null;
    setNotice("");
    try {
      const response = await post(`/api/runs/${encodeURIComponent(selected.runId)}/${path}`, payload);
      const body = await response.json();
      if (response.ok) return body;
      setNotice(describeError(body.error, failure));
    } catch {
      setNotice("The action could not be confirmed. Check the latest status before trying again.");
    }
    return null;
  }

  async function askAdvisor(): Promise<void> {
    await runAction("advisor/ask", "The adviser request could not be recorded.");
  }

  async function refresh(): Promise<void> {
    // A draft that could not be read is tried again on the next connection.
    if (desktop && !drafts.current!.loaded) await restoreDraft();
    // Known before a brief can be sent. Without them the ordinary defaults stand.
    if (!legacyDemo) {
      const known = await read<Preferences>("/api/preferences", "").catch(() => null);
      if (known) setPreferences(known);
    }
    const [next, state] = await Promise.all([
      read<RunProjection[]>("/api/runs", "Unable to load collaboration history."),
      read<SystemState>("/api/system", "Unable to load collaboration history."),
    ]);
    setRuns((current) => mergeHistory(current, next));
    setSystem(state);
    const wanted = drafts.current!.state.selectedRunId;
    const linked = new URLSearchParams(location.search).get("run");
    setSelectedRunId((current) => current ?? (
      // The address names the review a notice is about. It follows the
      // selection otherwise, so an ordinary reload stays where it was.
      next.find((run) => run.planning && run.runId === linked) ??
      next.find((run) => run.runId === wanted) ??
      next.find((run) => run.actions.length > 0) ??
      next.find((run) => !run.completedAt) ??
      next.find((run) => legacyDemo || Boolean(run.planning))
    )?.runId ?? null);
  }

  // Menu commands and wake-from-sleep arrive from the app.
  const exportCommand = useRef<() => void>(() => {});
  useEffect(() => {
    if (!desktop) return;
    const handle = (event: Event) => {
      const name = (event as CustomEvent<string>).detail;
      if (name === "wake") reconnect();
      else if (name === "new") {
        if (selectedRunId) setCreatorOpen(true);
        else document.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')?.focus();
      } else if (name === "search") {
        setCreatorOpen(false);
        const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Search projects and tasks"]');
        if (!box()?.offsetParent) document.querySelector<HTMLButtonElement>(".history-toggle")?.click();
        // Selected, so that typing starts a new search.
        setTimeout(() => { box()?.focus(); box()?.select(); }, 0);
      } else if (name === "export") exportCommand.current();
    };
    window.addEventListener("quorum-command", handle);
    return () => window.removeEventListener("quorum-command", handle);
  }, [selectedRunId]);

  // Before the next event, so that saving at once never misses the last key.
  useLayoutEffect(() => {
    drafts.current!.change({ goal, workspace, projectRunId, theme, ...(selectedRunId ? { selectedRunId } : {}) });
  }, [goal, workspace, projectRunId, theme, selectedRunId, draftLoaded]);
  // Save before the window goes away. Quitting gives the page no warning, but
  // the Command key of its shortcut comes first.
  useEffect(() => {
    if (!desktop) return;
    const save = () => void drafts.current!.flush();
    const leaving = () => { if (document.hidden) save(); };
    const command = (event: KeyboardEvent) => { if (event.key === "Meta") save(); };
    document.addEventListener("visibilitychange", leaving);
    window.addEventListener("pagehide", save);
    window.addEventListener("blur", save);
    window.addEventListener("keydown", command, true);
    return () => {
      document.removeEventListener("visibilitychange", leaving);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("blur", save);
      window.removeEventListener("keydown", command, true);
    };
  }, []);
  // Changes made while the service was away are still unsaved.
  useEffect(() => { if (connected) void drafts.current!.flush(); }, [connected]);

  useLayoutEffect(() => {
    if (!selectedRunId) return;
    const url = new URL(location.href);
    if (selected?.planning) url.searchParams.set("run", selectedRunId);
    else url.searchParams.delete("run");
    history.replaceState(null, "", url);
  }, [selectedRunId]);

  async function createRun(event: Event): Promise<void> {
    event.preventDefault();
    if (!ready || submittingRef.current || workspacePickerOpen) return;
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const reviewing = form.get("start") === "document";
    const document = reviewing ? { name: String(form.get("documentName") ?? "").trim(), text: String(form.get("documentText") ?? "") } : null;
    if (document && !document.text.trim()) {
      setSubmitError("Paste your document or choose a text file before starting.");
      return;
    }
    // Its first line becomes the title in the history.
    const brief = String(form.get("goal") ?? "").trim() ||
      (document ? `Review “${document.name || openingWords(document.text)}”\n\nFind mistakes, gaps and weak assumptions.` : "");
    if (!brief) {
      setSubmitError("Describe a question or goal before starting.");
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      const perProvider = Number(form.get("perProvider"));
      const combined = Number(form.get("combined"));
      const perMaterialChallenge = Number(form.get("perMaterialChallenge"));
      const budgets = {
        ...(Number.isInteger(perProvider) && perProvider > 0 ? { perProvider } : {}),
        ...(!legacyDemo && Number.isInteger(combined) && combined > 0 ? { combined } : {}),
        ...(Number.isInteger(perMaterialChallenge) && perMaterialChallenge > 0 ? { perMaterialChallenge } : {}),
      };
      const attachmentPaths = String(form.get("attachmentPaths") ?? "")
        .split("\n")
        .map((path) => path.trim())
        .filter(Boolean);
      const readableRoots = String(form.get("readableRoots") ?? "")
        .split("\n")
        .map((path) => path.trim())
        .filter(Boolean);
      const maxDurationMinutes = Number(form.get("maxDurationMinutes"));
      const automatic = !legacyDemo && !document && form.get("planningProfile") === "deep" && form.has("autoCouncil");
      const response = await post("/api/runs", {
        goal: document ? brief : form.get("goal"),
        workflow: legacyDemo ? "execution" : "planning",
        ...(!legacyDemo ? {
          ...(form.get("projectRunId") ? { projectRunId: form.get("projectRunId"), includeAnswer: form.has("includeAnswer") } : {}),
          ...(form.get("projectName") ? { projectName: form.get("projectName") } : {}),
          freshProject: form.has("freshProject"),
          keepStageThreads: form.has("keepStageThreads"),
          ...(document ? { document } : {
            planningProfile: form.get("planningProfile"),
            planningLength: form.get("planningLength"),
          }),
          ...(form.has("unattended") ? { unattended: true } : {}),
          ...(automatic
            ? { autoCouncil: { version: 1, effort: form.get("councilEffort"), rounds: COUNCIL_ROUNDS } } : {}),
          planningModels: {
            codex: { model: form.get("codexModel"), effort: form.get("codexEffort") },
            claude: { model: form.get("claudeModel"), effort: form.get("claudeEffort") },
          },
        } : {}),
        completionEvidence: String(form.get("completionEvidence") ?? "")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        workspace: form.get("workspace"),
        ...(Object.keys(budgets).length ? { budgets } : {}),
        attachmentPaths,
        readableRoots,
        permissionPreset: legacyDemo ? form.get("permissionPreset") : "read_only",
        stopConditions: {
          maxDurationMinutes:
            Number.isFinite(maxDurationMinutes) && maxDurationMinutes > 0 ? maxDurationMinutes : null,
        },
        // "serialized" would make Codex and Claude take turns even with memory to spare.
        resourceMode: legacyDemo ? form.get("resourceMode") : "automatic",
        ...(form.get("advisorEnabled") === "true"
          ? {
              advisor: {
                enabled: true,
                provider: form.get("advisorProvider"),
                effort: form.get("advisorEffort"),
              },
            }
          : {}),
        mode: legacyDemo ? "fake" : "real",
      }, !legacyDemo ? { councilDisclosure: NEW_COUNCIL_POLICY } : {});
      const body = await response.json();
      if (!response.ok) {
        setSubmitError(describeError(body.error, "Unable to start collaboration."));
        return;
      }
      // Fake/demo execution can publish its projection over SSE before the
      // create response resolves. Upsert by runId so that race cannot duplicate
      // a run in the persistent history list.
      setRuns((current) => mergeRun(current, body));
      focusRun.current = true;
      followCouncil.current = body.goal?.autoCouncil ? body.runId : null;
      setSelectedRunId(body.runId);
      setCreatorOpen(false);
      setGoal("");
      drafts.current!.change({ goal: "", fields: {}, workspace: "", projectRunId: "" });
      if (!legacyDemo) rememberChoices(form);
      setComposerVersion((version) => version + 1);
      if (!legacyDemo) changeProject("", "");
      setExportOutcome(null);
    } catch {
      setSubmitError("The connection was interrupted. Your draft is preserved. Check collaboration history before retrying in case the run already started.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function savePreferences(change: { saveFolder?: string | null; choices?: Preferences["choices"] }): Promise<string | null> {
    try {
      const response = await post("/api/preferences", change);
      const body = await response.json();
      if (!response.ok) return describeError(body.error, "This choice could not be saved.");
      setPreferences(body);
      return null;
    } catch {
      return "This choice could not be saved. Check the connection, then try again.";
    }
  }

  /** The next review starts from these. Losing them costs a few clicks, so it is not worth a message. */
  function rememberChoices(form: FormData): void {
    const picked = REMEMBERED_CHOICES.flatMap((name) => {
      const value = form.get(name);
      // Deep review uses far more allowance, so it is chosen each time.
      return typeof value === "string" && value !== "deep" ? [[name, value]] : [];
    });
    const choices = { ...preferences?.choices, ...Object.fromEntries(picked) };
    // Shown at once: the review that was just started opens without waiting for this to be stored.
    setPreferences((current) => ({ ...current, choices }));
    void savePreferences({ choices });
  }

  async function changeSaveFolder(choose: boolean): Promise<void> {
    setNotice("");
    let saveFolder: string | null = null;
    if (choose) {
      try {
        const response = await post("/api/workspace/pick", { purpose: "save" });
        const body = await response.json();
        if (!response.ok) return setNotice(describeError(body.error, "The folder chooser could not be opened."));
        if (body.canceled) return;
        saveFolder = body.path;
      } catch {
        return setNotice("The local service could not open the folder chooser.");
      }
    }
    const failure = await savePreferences({ saveFolder });
    if (failure) setNotice(failure);
  }

  async function chooseWorkspace(): Promise<void> {
    // The native chooser can outlive its draft or a more recent project choice.
    const version = ++pickerVersion.current;
    setWorkspacePickerError("");
    setWorkspacePickerOpen(true);
    try {
      const response = await post("/api/workspace/pick");
      const body = await response.json();
      if (version !== pickerVersion.current) return;
      if (!response.ok) {
        const messages: Record<string, string> = {
          DIRECTORY_PICKER_BUSY: "A folder chooser is already open.",
          DIRECTORY_PICKER_FAILED: "The folder chooser could not be opened. Enter the absolute path instead.",
          DIRECTORY_PICKER_UNAVAILABLE:
            "No native folder chooser is available. Enter the absolute path instead.",
          DIRECTORY_PICKER_UNSUPPORTED_PLATFORM:
            "This system does not provide a supported folder chooser. Enter the absolute path instead.",
        };
        setWorkspacePickerError(
          messages[String(body.error)] ?? "Unable to choose a folder. Enter the absolute path instead.",
        );
        return;
      }
      if (!body.canceled && typeof body.path === "string") {
        applyWorkspace(body.path);
      }
    } catch {
      if (version !== pickerVersion.current) return;
      setWorkspacePickerError(
        "The local service could not open the folder chooser. Enter the absolute path instead.",
      );
    } finally {
      if (version === pickerVersion.current) setWorkspacePickerOpen(false);
    }
  }

  async function retryPreflight(provider: ProviderRole): Promise<void> {
    await runAction("retry-preflight", "Preflight retry failed.", { provider });
  }

  async function decideAction(card: ActionCard, action: string, details?: string): Promise<void> {
    const run = await runAction<RunProjection>(
      `actions/${encodeURIComponent(card.id)}`,
      "The requested action could not be applied.",
      { action, details },
    );
    if (run) setRuns((current) => mergeRun(current, run));
  }

  const exporting = useRef(false);
  async function exportRun(): Promise<void> {
    if (!selected || exporting.current) return;
    exporting.current = true;
    setExportOutcome(null);
    const result = await runAction<{ destination: string }>("export", "Unable to export the collaboration.")
      .finally(() => { exporting.current = false; });
    if (!result) return;
    setExportOutcome({ runId: selected.runId, destination: result.destination });
    // The export buttons and the menu can be far below where the path appears.
    requestAnimationFrame(() => document.querySelector(".export-note")?.scrollIntoView({ block: "nearest" }));
  }
  async function reveal(what: "export" | "saved"): Promise<void> {
    await runAction("reveal", "The file could not be shown.", { what });
  }
  exportCommand.current = () => {
    if (selected) void exportRun();
    else setNotice("Open a collaboration first, then export it.");
  };

  function openCouncil(run:RunProjection) {
    setRuns(current => mergeRun(current,run));
    if (selectedRunId !== run.runId) {
      focusRun.current = true;
      setSelectedRunId(run.runId);
    }
  }

  const [cancelling, setCancelling] = useState<string | null>(null);
  async function cancelRun(): Promise<void> {
    if (!selected) return;
    // Say so at once; the providers can take a while to stop.
    setCancelling(selected.runId);
    try {
      const run = await runAction<RunProjection>("cancel", "Unable to cancel the collaboration.");
      if (run) setRuns((current) => mergeRun(current, run));
    } finally {
      setCancelling(null);
    }
  }

  function select(id: string): void {
    focusRun.current = true;
    setSelectedRunId(id);
    setCreatorOpen(false);
    if (id === selected?.runId) {
      document.getElementById("run-goal-heading")?.focus();
      focusRun.current = false;
    }
  }
  // A clicked notice opens its review. Without an answer from this page the app
  // loads it again with the review in the address.
  const openNotice = useStable((event: Event) => {
    const { runId } = (event as CustomEvent<{ runId: string }>).detail;
    if (!runs.some((run) => run.runId === runId)) return;
    event.preventDefault();
    dismissPicker();
    select(runId);
  });
  useEffect(() => {
    if (!desktop) return;
    window.addEventListener("quorum-open-run", openNotice);
    return () => window.removeEventListener("quorum-open-run", openNotice);
  }, []);
  function continueRun(): void {
    changeProject(selected!.runId, selected!.goal?.projectContext || "");
    setContinueId(selected!.runId);
    setCreatorOpen(true);
  }

  // The same values on every render, so that they never cause one.
  const actions = {
    changeProject: useStable(changeProject),
    applyWorkspace: useStable(applyWorkspace),
    chooseWorkspace: useStable(chooseWorkspace),
    // An unsent brief keeps the choices made for it.
    savedFields: useStable(() => ({ ...preferences?.choices, ...drafts.current!.state.fields })),
    changeSaveFolder: useStable(changeSaveFolder),
    reveal: useStable(reveal),
    post: useStable(post),
    onFields: useStable((fields: Record<string, string | boolean>) => drafts.current!.change({ fields })),
    onReadableRoots: useStable((value: string) => {
      setReadableRootsTouched(true);
      setReadableRootsText(value);
    }),
    createRun: useStable(createRun),
    select: useStable(select),
    compose: useStable(() => setCreatorOpen(true)),
    continueRun: useStable(continueRun),
    cancelRun: useStable(cancelRun),
    exportRun: useStable(exportRun),
    retryPreflight: useStable(retryPreflight),
    decideAction: useStable(decideAction),
    openCouncil: useStable(openCouncil),
    askAdvisor: useStable(askAdvisor),
    listen: useStable((listener: (message: LiveMessage) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    }),
  };
  // A closed composer does not follow history, so updates leave it alone.
  const composing = Boolean(ready && (heroComposer || dialogComposer) && !legacyDemo);
  const composerRuns = useRef(runs);
  if (composing) composerRuns.current = runs;
  const councilSource = runs.find((run) => run.runId === selected?.goal?.council?.runId);
  const council = useMemo(() => opened?.planning && (
    <CouncilPanel key={opened.council?.stage ?? "invite"} run={opened} post={post} open={actions.openCouncil}
      linked={linkedCouncil} source={councilSource} />
  ), [opened, linkedCouncil, councilSource]);

  if (fatalError) {
    return (
      <main class="fatal">
        <div class="card fatal-card">
          <DuetMark/>
          <h1>{appName}</h1>
          <div role="alert" class="error">
            {fatalError}
          </div>
          <button type="button" class="btn" onClick={() => location.reload()}>Try again</button>
        </div>
      </main>
    );
  }

  const composerProps: ComposerProps = {
    goal, setGoal,
    legacyDemo,
    ready,
    workspace,
    runs: composerRuns.current, continueId, projectRunId, active: composing,
    changeProject: actions.changeProject,
    applyWorkspace: actions.applyWorkspace,
    chooseWorkspace: actions.chooseWorkspace,
    workspacePickerOpen,
    workspacePickerError,
    readableRootsText,
    draftLoaded,
    choicesLoaded: preferences !== null,
    saveFolder: preferences?.saveFolder,
    onSaveFolder: actions.changeSaveFolder,
    savedFields: actions.savedFields,
    onStartWith: setStartWith,
    onFields: actions.onFields,
    onReadableRoots: actions.onReadableRoots,
    advisorSetupEnabled,
    setAdvisorSetupEnabled,
    onSubmit: actions.createRun,
    submitting,
    submitError,
  };
  const selectedStatus = selected ? runStatus(selected) : null;
  const pressure = pressureNote(system, runs, selected);

  return (
    <div class="app">
      <button type="button" class="skip-link" onClick={() => document.getElementById("main-content")?.focus()}>Skip to content</button>
      <Navigation
        runs={runs}
        selectedId={selected?.runId ?? null}
        onSelect={actions.select}
        onNew={actions.compose}
        hideNew={heroComposer}
        theme={theme}
        onTheme={setTheme}
      />
      <main class="main" id="main-content" tabIndex={-1}>
        <div class="main-inner">
          <div class="workspace-bar">
            {selected && <RunContext run={selected}/>}
            {!legacyDemo && <Guide/>}
            {/* In the Mac app this goes without saying; the banner below reports a lost connection. */}
            {!desktop && <span class={connected ? "stream-badge" : "stream-badge stale"}><Radio size={15}/>{connected ? "Live" : "Connecting"}</span>}
          </div>
          {ready && !connected && <div role="status" class="banner banner-warn">Reconnecting to the local service. Progress may be out of date.</div>}
          {notice ? (
            <div role="alert" class="banner banner-error">
              <span class="banner-icon" aria-hidden="true">
                {Icon.alert({ size: 16 })}
              </span>
              <p>{notice}</p>
              <button type="button" class="btn btn-sm" onClick={() => setNotice("")}>
                Dismiss
              </button>
            </div>
          ) : null}
          {pressure ? (
            <div class="banner banner-warn" role="status">
              <span class="banner-icon" aria-hidden="true">
                {Icon.info({ size: 16 })}
              </span>
              <p>{pressure}</p>
            </div>
          ) : null}

          {heroComposer ? (
            <div class="hero">
              <section class="card hero-composer" aria-labelledby="new-run-heading">
                {legacyDemo ? <h2 id="new-run-heading">New collaboration</h2> : <BriefHeader document={startWith === "document"} />}
                <Brief key={composerVersion} {...composerProps} />
              </section>
              <HowItWorks document={startWith === "document"} />
            </div>
          ) : null}

          {opened ? (
            <div class="run-workspace" key={opened.runId}>
              <Header
                connected={connected}
                run={opened}
                exportOutcome={exportOutcome}
                onContinue={actions.continueRun}
                onCancel={actions.cancelRun}
                cancelling={cancelling === opened.runId}
                onExport={actions.exportRun}
                onReveal={actions.reveal}
              />
              {opened.planning?.timeLimitReached && <p class="card" role="status">
                Active review limit reached. Completed answers are saved. No further calls will start.
              </p>}
              <ReviewWait run={opened} onCancel={actions.cancelRun} onStop={async (id) => {
                await runAction("stop-call", "This call is no longer running.", { id });
              }} />
              {opened.goal?.continuation && <button type="button" class="parent-link" onClick={() => {
                focusRun.current = true;
                setSelectedRunId(opened.goal!.continuation!.runId);
              }}><CornerDownRight size={14}/> Continued from {runs.find(r => r.runId === opened.goal?.continuation?.runId)?.planning?.documents.at(-1)?.title || "an earlier answer"}</button>}
              {opened.actions.length ? (
                <Decisions actions={opened.actions} heldForMemory={opened.waitingForMemory} onRetry={actions.retryPreflight} onAction={actions.decideAction} />
              ) : null}
              {opened.planning ? (
                <div class="study">
                  {opened.council ? <CouncilLog run={opened}/> : <Activity run={opened} connected={connected} post={post} />}
                  <div class="reading-pane">
                    <Reading connected={connected} run={opened} onExport={actions.exportRun} council={council} post={actions.post} />
                  </div>
                </div>
              ) : (
                <Execution run={opened} ready={ready} listen={actions.listen} onAsk={actions.askAdvisor} />
              )}
              <div class="sr-only" role="status" aria-live="polite">
                Collaboration status: {selectedStatus?.label}. State {humanize(opened.state)}.
              </div>
            </div>
          ) : null}

          {selected?.outline ? (
            <div class="run-opening" key={selected.runId}>
              {unread === selected.runId ? (
                <div class="banner banner-warn" role="alert">
                  <p>This review could not be opened. It is still saved.</p>
                  <button type="button" class="btn btn-sm" onClick={() => setReadAgain((n) => n + 1)}>Try again</button>
                </div>
              ) : <p role="status">Opening the review…</p>}
            </div>
          ) : null}

          {system.legacyTasksEnabled ? (
            <LegacyTasks onNotice={setNotice} />
          ) : null}
        </div>
      </main>
      {selected ? (
        <ComposerDialog open={dialogComposer} onClose={() => { dismissPicker(); setCreatorOpen(false); }} onClosed={focusSelectedRun}>
          <Brief key={composerVersion} {...composerProps} />
        </ComposerDialog>
      ) : null}
    </div>
  );
}

/** Acknowledging a check-in never restarts, extends or replaces the call. */
function ReviewWait({ run, onCancel, onStop }: {
  run: RunProjection; onCancel: () => void; onStop: (id: string) => Promise<void>;
}) {
  const [seen, setSeen] = useState<string[]>([]);
  if (run.completedAt) return null;
  if (run.queued && run.blockedBy) return <div class="card live-note waiting" role="status">
    <strong>Waiting behind {run.blockedBy.title} · <Timer start={run.blockedBy.since}/></strong>
    <span>A review without a limit may keep waiting indefinitely. Cancel here to withdraw this queued review.</span>
  </div>;
  return <>{run.waitingCalls?.map(c => {
    const long = c.long && !seen.includes(c.id + "-long");
    const key = c.id + (long ? "-long" : "-quiet");
    if (!c.stopping && ((!c.quiet && !long) || seen.includes(key))) return null;
    const name = c.role === "gemini" ? "Gemini" : c.role === "codex" ? "Codex" : "Claude";
    return <div class="card live-note waiting" key={key} role="status">
      <strong>{name} · {c.stopping ? "Stopping this call…" : long ? "30 minutes on this call" : "15 minutes without visible progress"}</strong>
      {!c.stopping && <>
        <span>The model may still be working. Quorum will keep waiting.</span>
        <div class="run-primary-actions">
          <button type="button" class="btn" onClick={() => setSeen(old => [...old, key, ...(c.quiet ? [c.id + "-quiet"] : [])])}>Keep waiting</button>
          <button type="button" class="btn" onClick={() => void onStop(c.id)}>Stop this call</button>
          <button type="button" class="btn" onClick={onCancel}>Cancel review</button>
        </div>
      </>}
    </div>;
  })}</>;
}
