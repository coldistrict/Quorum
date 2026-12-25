import { CouncilPanel, CouncilActivity } from "./council.tsx";
import { ChevronRight, CornerDownRight, Layers, Radio } from "lucide-preact";
import { DuetMark, projectName } from "./projects.tsx";
import { BriefHeader, Guide, HowItWorks } from "./brief.tsx";
import { ActivityRail } from "./activity.tsx";
import { bootstrap, readWithSession, waitForStream, withSessionLock } from "./session.ts";
import { appName, desktop, renewDesktopSession, sessionEnded } from "./desktop.ts";
import { loadSavedState, type SavedState } from "./drafts.ts";
import { PlanningView } from "./planning-view.tsx";
import { Icon, humanize, runStatus } from "./ui.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ActionCard, AgentActivityEntry, AgentModelIdentity, ProviderRole, RunProjection } from "@collab/contracts";
import { ActionDrawer } from "./actions.tsx";
import { Composer, ComposerDialog, type ComposerProps } from "./composer.tsx";
import { describeError } from "./errors.ts";
import { ExecutionView, type AdvisorView } from "./execution.tsx";
import { LegacyBrowser, type LegacyTaskDetail, type LegacyTaskSummary } from "./legacy-tasks.tsx";
import { RunHeader } from "./run-header.tsx";
import { mergeRun } from "./runs.ts";
import { Sidebar } from "./sidebar.tsx";
import { THEME_KEY, readTheme, type Theme } from "./theme.ts";

export function App() {
  const legacyDemo = new URLSearchParams(window.location.search).get("adapter") === "fake";
  const [csrf, setCsrf] = useState("");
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
  const focusRun = useRef(false);
  const followCouncil = useRef<string | null>(null);
  const [workspace, setWorkspace] = useState("");
  const [projectRunId, setProjectRunId] = useState("");
  const [continueId, setContinueId] = useState("");
  const [connected, setConnected] = useState(false);
  const [workspacePickerError, setWorkspacePickerError] = useState("");
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const pickerVersion = useRef(0);
  const [readableRootsText, setReadableRootsText] = useState("");
  const [readableRootsTouched, setReadableRootsTouched] = useState(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const draft = useRef<SavedState>({});
  const [draftLoaded, setDraftLoaded] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const latest = useRef<SavedState>({});
  const poster = useRef<(state: SavedState) => Promise<unknown>>(async () => {});
  function saveDraftSoon(): void {
    if (!desktop || !draftLoaded) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const state = latest.current;
      // Choices are kept with an unsent brief; without one the defaults return.
      void poster.current(state.goal?.trim() ? state : { ...state, fields: {} }).catch(() => {});
    }, 300);
  }
  async function restoreSavedState(): Promise<void> {
    const saved = await loadSavedState();
    draft.current = saved;
    latest.current = { ...saved };
    if (saved.theme === "light" || saved.theme === "dark") setTheme(saved.theme);
    if (saved.goal) setGoal(saved.goal);
    if (saved.projectRunId || saved.workspace) {
      setProjectRunId(saved.projectRunId ?? "");
      setWorkspace(saved.workspace ?? "");
    }
    setDraftLoaded(true);
  }
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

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
  const [resourceState, setResourceState] = useState<{
    degraded: boolean;
    reason: string | null;
    legacyTasksEnabled: boolean;
  }>({ degraded: false, reason: null, legacyTasksEnabled: false });
  const [legacyTasks, setLegacyTasks] = useState<LegacyTaskSummary[]>([]);
  const [legacyTask, setLegacyTask] = useState<LegacyTaskDetail | null>(null);
  const [advisorView, setAdvisorView] = useState<AdvisorView | null>(null);
  const [activity, setActivity] = useState<AgentActivityEntry[]>([]);
  const [identity, setIdentity] = useState<Record<string, AgentModelIdentity>>({});
  const selected = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );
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
    if (selected && focusRun.current) {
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
  }, [selected?.runId, dialogComposer]);

  // Backfill the transient live feed whenever the selected run changes; SSE
  // keeps it current afterwards (entries dedupe by seq).
  useEffect(() => {
    const runId = selected?.runId;
    if (!runId || !csrf) return;
    let cancelled = false;
    readWithSession(`/api/runs/${encodeURIComponent(runId)}/activity`)
      .then(async (response) => (response.ok ? response.json() : { entries: [], identity: {} }))
      .then(
        (body: {
          entries: AgentActivityEntry[];
          identity: Partial<Record<ProviderRole, AgentModelIdentity>>;
        }) => {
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
          for (const item of Object.values(body.identity ?? {})) {
            if (!item) continue;
            setIdentity((current) => ({
              ...current,
              [`${item.runId}:${item.role}`]: item,
            }));
          }
        },
      )
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selected?.runId, csrf]);
  const advisorEnabled = selected?.goal?.advisor?.enabled === true;
  const advisorTriggerCount = selected?.advisor?.triggerCount ?? 0;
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

  useEffect(() => {
    if (!selected || !advisorEnabled || !csrf) {
      setAdvisorView(null);
      return;
    }
    let cancelled = false;
    readWithSession(`/api/runs/${encodeURIComponent(selected.runId)}/advisor`)
      .then(async (response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!cancelled && body) setAdvisorView(body);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // Adviser ledger writes live in the sidecar, so their completion does not
    // advance the core projection sequence. The service still publishes a fresh
    // projection object after each wake; depending on that object ensures the
    // adviser view is refetched for same-sequence terminal outcomes.
  }, [selected, advisorEnabled, advisorTriggerCount, csrf]);

  // A second tab can rotate the shared HttpOnly cookie. Only retry when the
  // service explicitly rejected CSRF before dispatch. A lost reply may mean
  // an action already ran, so never replay it after a network failure.
  const restoring = useRef<Promise<string> | null>(null);
  const reconnect = useRef<() => void>(() => {});
  const renewal = useRef<Promise<void> | null>(null);
  const renewedAt = useRef(0);
  function renewWindow(): Promise<void> {
    return renewal.current ??= (async () => {
      // A fresh session that is refused at once is a fault, not expiry.
      if (Date.now() - renewedAt.current < 5000) throw new Error("The window session could not be renewed.");
      const token = await withSessionLock(renewDesktopSession);
      renewedAt.current = Date.now();
      setCsrf(token);
      reconnect.current();
    })().finally(() => { renewal.current = null; });
  }
  async function post(path: string, payload: unknown = {}): Promise<Response> {
    const body = JSON.stringify(payload);
    const send = (token: string) => fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Collab-CSRF": token },
      body,
    });
    const response = await send(csrf);
    // In the app, replace an expired session but leave the decision to resend
    // with the person: the caller reports the refusal.
    if (await sessionEnded(response)) {
      await renewWindow();
      return response;
    }
    if (response.status !== 403 || (await response.clone().json()).error !== "CSRF_REJECTED") {
      return response;
    }
    restoring.current ??= withSessionLock(() => bootstrap("")).finally(() => { restoring.current = null; });
    const token = await restoring.current;
    setCsrf(token);
    return send(token);
  }

  async function runAction<T>(path: string, failure: string, payload?: unknown): Promise<T | null> {
    if (!selected) return null;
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
    const [response, systemResponse] = await Promise.all([
      fetch("/api/runs", { credentials: "same-origin" }),
      fetch("/api/system", { credentials: "same-origin" }),
    ]);
    // Reads are safe to repeat: renewing reconnects, and that reads again.
    if (await sessionEnded(response) || await sessionEnded(systemResponse)) return renewWindow();
    if (!response.ok || !systemResponse.ok) throw new Error("Unable to load collaboration history.");
    const [next, system] = await Promise.all([response.json(), systemResponse.json()]);
    setRuns(current => {
      const latest = new Map(current.map(run => [run.runId, run]));
      const incoming = new Set((next as RunProjection[]).map(run => run.runId));
      return [...current.filter(run => !incoming.has(run.runId)), ...(next as RunProjection[]).map(run => {
        const saved = latest.get(run.runId);
        return saved && saved.seq > run.seq ? saved : run;
      })];
    });
    setResourceState(system);
    if (system.legacyTasksEnabled) {
      const legacyResponse = await fetch("/api/legacy-tasks", {
        credentials: "same-origin",
      });
      if (!legacyResponse.ok) {
        throw new Error("Unable to load the configured legacy task root.");
      }
      setLegacyTasks(await legacyResponse.json());
    } else {
      setLegacyTasks([]);
      setLegacyTask(null);
    }
    setSelectedRunId(
      (current) =>
        current ??
        (next as RunProjection[]).find((run) => run.runId === draft.current.selectedRunId)?.runId ??
        (next as RunProjection[]).find((run) => run.planning && run.runId === new URLSearchParams(location.search).get("run"))?.runId ??
        (next as RunProjection[]).find((run) => run.actions.length > 0)?.runId ??
        (next as RunProjection[]).find((run) => !run.completedAt)?.runId ??
        (next as RunProjection[]).find(run => legacyDemo || Boolean(run.planning))?.runId ??
        null,
    );
  }

  useEffect(() => {
    let events: EventSource | null = null;
    let disposed = false;
    const capability = window.location.hash.slice(1);
    withSessionLock(async () => {
      if (disposed) return;
      const token = await bootstrap(capability);
      if (disposed) return;
      setCsrf(token);
      let initializing = true;
      const open = () => {
      events?.close();
      const stream = events = new EventSource("/api/events", { withCredentials: true });
      events.addEventListener("ready", () => {
        setConnected(true);
        if (!initializing) {
          void withSessionLock(refresh, "shared").catch(() => setNotice("Couldn't sync history. Reload to check the latest status."));
        }
      });
      stream.onerror = () => {
        setConnected(false);
        if (desktop && stream.readyState === EventSource.CLOSED) {
          void fetch("/api/system", { credentials: "same-origin" })
            .then(async response => { if (await sessionEnded(response)) await renewWindow(); })
            .catch(() => {});
        }
      };
      events.addEventListener("projection", (event) => {
        const projection = JSON.parse((event as MessageEvent).data) as RunProjection;
        // Keep history targets steady while background runs stream updates.
        setRuns((current) => mergeRun(current, projection));
      });
      events.addEventListener("activity", (event) => {
        const entry = JSON.parse((event as MessageEvent).data) as AgentActivityEntry;
        setActivity((current) => {
          if (current.some((existing) => existing.seq === entry.seq)) return current;
          return [...current.slice(-799), entry];
        });
      });
      events.addEventListener("identity", (event) => {
        const item = JSON.parse((event as MessageEvent).data) as AgentModelIdentity;
        setIdentity((current) => ({
          ...current,
          [`${item.runId}:${item.role}`]: item,
        }));
      });
      };
      open();
      reconnect.current = () => { if (!disposed) open(); };
      // Wait for the subscription before taking the first snapshot. Merely
      // constructing EventSource doesn't mean its cookie has reached the server.
      await waitForStream(events!);
      if (disposed) return;
      initializing = false;
      if (desktop) await restoreSavedState();
      await refresh();
    }).catch((caught) => {
      events?.close();
      if (!disposed) setFatalError(caught instanceof Error ? caught.message : String(caught));
    });
    return () => { disposed = true; events?.close(); };
  }, []);

  // Menu commands and wake-from-sleep arrive from the app.
  const exportCommand = useRef<() => void>(() => {});
  useEffect(() => {
    if (!desktop) return;
    const handle = (event: Event) => {
      const name = (event as CustomEvent<string>).detail;
      if (name === "wake") reconnect.current();
      else if (name === "new") {
        if (selectedRunId) setCreatorOpen(true);
        else document.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')?.focus();
      } else if (name === "search") {
        setCreatorOpen(false);
        const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Search projects and tasks"]');
        if (!box()?.offsetParent) document.querySelector<HTMLButtonElement>(".history-toggle")?.click();
        setTimeout(() => box()?.focus(), 0);
      } else if (name === "export") exportCommand.current();
    };
    window.addEventListener("quorum-command", handle);
    return () => window.removeEventListener("quorum-command", handle);
  }, [selectedRunId]);

  poster.current = (state) => post("/api/ui-state", state);
  useEffect(() => {
    latest.current = {
      ...latest.current, goal, workspace, projectRunId, theme,
      ...(selectedRunId ? { selectedRunId } : {}),
    };
    saveDraftSoon();
  }, [goal, workspace, projectRunId, theme, selectedRunId, draftLoaded]);

  useLayoutEffect(() => {
    if (!selectedRunId) return;
    const url = new URL(location.href);
    if (selected?.planning) url.searchParams.set("run", selectedRunId);
    else url.searchParams.delete("run");
    history.replaceState(null, "", url);
  }, [selectedRunId]);

  async function createRun(event: Event): Promise<void> {
    event.preventDefault();
    if (!csrf || submittingRef.current || workspacePickerOpen) return;
    const form = new FormData(event.currentTarget as HTMLFormElement);
    if (!String(form.get("goal") ?? "").trim()) {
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
      const response = await post("/api/runs", {
        goal: form.get("goal"),
        workflow: legacyDemo ? "execution" : "planning",
        ...(!legacyDemo ? {
          ...(form.get("projectRunId") ? { projectRunId: form.get("projectRunId"), includeAnswer: form.has("includeAnswer") } : {}),
          ...(form.get("projectName") ? { projectName: form.get("projectName") } : {}),
          freshProject: form.has("freshProject"),
          keepStageThreads: form.has("keepStageThreads"),
          planningProfile: form.get("planningProfile"),
          ...(form.get("planningProfile") === "deep" && form.has("autoCouncil")
            ? { autoCouncil: { version: 1, effort: form.get("councilEffort") } } : {}),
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
        resourceMode: legacyDemo ? form.get("resourceMode") : "serialized",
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
      });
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
      draft.current = {};
      latest.current = { ...latest.current, goal: "", fields: {}, workspace: "", projectRunId: "" };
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

  const legacyRequest = useRef(0);
  async function selectLegacyTask(id: string): Promise<void> {
    const version = ++legacyRequest.current;
    try {
      const response = await readWithSession(`/api/legacy-tasks/${encodeURIComponent(id)}`);
      const body = await response.json();
      if (version !== legacyRequest.current) return;
      if (response.ok) setLegacyTask(body);
      else setNotice(describeError(body.error, "Unable to load the legacy task."));
    } catch {
      if (version === legacyRequest.current) setNotice("Unable to load the legacy task. Check the connection and try again.");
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

  async function exportRun(): Promise<void> {
    if (!selected) return;
    setExportOutcome(null);
    const result = await runAction<{ destination: string }>("export", "Unable to export the collaboration.");
    if (!result) return;
    setExportOutcome({ runId: selected.runId, destination: result.destination });
    // The export buttons and the menu can be far below where the path appears.
    requestAnimationFrame(() => document.querySelector(".export-note")?.scrollIntoView({ block: "nearest" }));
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

  if (fatalError) {
    return (
      <main class="fatal">
        <div class="card fatal-card">
          <DuetMark/>
          <h1>{appName}</h1>
          <div role="alert" class="error">
            {fatalError}
          </div>
        </div>
      </main>
    );
  }

  const composerProps: ComposerProps = {
    goal, setGoal,
    legacyDemo,
    csrf,
    workspace,
    runs, continueId, projectRunId, changeProject, active: Boolean(csrf && (heroComposer || dialogComposer) && !legacyDemo),
    applyWorkspace,
    chooseWorkspace,
    workspacePickerOpen,
    workspacePickerError,
    readableRootsText,
    draft,
    draftLoaded,
    onFields: (fields) => {
      latest.current.fields = fields;
      saveDraftSoon();
    },
    onReadableRoots: (value) => {
      setReadableRootsTouched(true);
      setReadableRootsText(value);
    },
    advisorSetupEnabled,
    setAdvisorSetupEnabled,
    onSubmit: createRun,
    submitting,
    submitError,
  };
  const selectedStatus = selected ? runStatus(selected) : null;

  return (
    <div class="app">
      <button type="button" class="skip-link" onClick={() => document.getElementById("main-content")?.focus()}>Skip to content</button>
      <Sidebar
        runs={runs}
        selectedId={selected?.runId ?? null}
        now={now}
        onSelect={(id) => {
          focusRun.current = true;
          setSelectedRunId(id);
          setCreatorOpen(false);
          if (id === selected?.runId) {
            document.getElementById("run-goal-heading")?.focus();
            focusRun.current = false;
          }
        }}
        onNew={() => setCreatorOpen(true)}
        hideNew={heroComposer}
        theme={theme}
        onTheme={setTheme}
      />
      <main class="main" id="main-content" tabIndex={-1}>
        <div class="main-inner">
          <div class="workspace-bar">
            <div class="breadcrumb">
              <Layers size={16} aria-hidden="true"/> <span>Workspace</span><ChevronRight size={14} aria-hidden="true"/>
              {selected ? <span aria-label="Collaboration project"><strong title={selected.goal?.workspace}>{projectName(selected)}</strong></span> : <strong>New collaboration</strong>}
            </div>
            {!legacyDemo && <Guide/>}
            <span class={connected ? "stream-badge" : "stream-badge stale"}><Radio size={15}/>{connected ? "Live" : "Connecting"}</span>
          </div>
          {csrf && !connected && <div role="status" class="banner banner-warn">Reconnecting to the local service. Progress may be out of date.</div>}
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
          {resourceState.degraded ? (
            <div class="banner banner-warn" role="status">
              <span class="banner-icon" aria-hidden="true">
                {Icon.alert({ size: 16 })}
              </span>
              <p>
                Degraded mode is active. New heavy work is paused and agents will serialize at the next safe
                boundary. {resourceState.reason}
              </p>
            </div>
          ) : null}

          {heroComposer ? (
            <div class="hero">
              <section class="card hero-composer" aria-labelledby="new-run-heading">
                {legacyDemo ? <h2 id="new-run-heading">New collaboration</h2> : <BriefHeader/>}
                <Composer key={composerVersion} {...composerProps} />
              </section>
              <HowItWorks />
            </div>
          ) : null}

          {selected ? (
            <div class="run-workspace" key={selected.runId}>
              <RunHeader
                connected={connected}
                run={selected}
                now={now}
                exportOutcome={exportOutcome}
                onContinue={() => {
                  changeProject(selected.runId, selected.goal?.projectContext || "");
                  setContinueId(selected.runId);
                  setCreatorOpen(true);
                }}
                onCancel={cancelRun}
                cancelling={cancelling === selected.runId}
                onExport={exportRun}
              />
              {selected.goal?.continuation && <button type="button" class="parent-link" onClick={() => {
                focusRun.current = true;
                setSelectedRunId(selected.goal!.continuation!.runId);
              }}><CornerDownRight size={14}/> Continued from {runs.find(r => r.runId === selected.goal?.continuation?.runId)?.planning?.documents.at(-1)?.title || "an earlier answer"}</button>}
              {selected.actions.length ? (
                <ActionDrawer actions={selected.actions} heldForMemory={selected.waitingForMemory} onRetry={retryPreflight} onAction={decideAction} />
              ) : null}
              {selected.planning ? (
                <div class="study">
                  {selected.council ? <CouncilActivity run={selected}/> : <ActivityRail run={selected} connected={connected} post={post} />}
                  <div class="reading-pane">
                    <PlanningView connected={connected} key={selected.runId} run={selected} onExport={exportRun}
                      council={<CouncilPanel key={selected.council?.stage ?? "invite"} run={selected} post={post} open={openCouncil}
                        linked={linkedCouncil}
                        source={runs.find(r=>r.runId === selected.goal?.council?.runId)}/>} />
                  </div>
                </div>
              ) : (
                <ExecutionView
                  run={selected}
                  activity={activity}
                  identity={identity}
                  advisorEnabled={advisorEnabled}
                  advisorView={advisorView}
                  reactiveWakesUsed={reactiveWakesUsed}
                  csrf={csrf}
                  onAsk={askAdvisor}
                />
              )}
              <div class="sr-only" role="status" aria-live="polite">
                Collaboration status: {selectedStatus?.label}. State {humanize(selected.state)}.
              </div>
            </div>
          ) : null}

          {resourceState.legacyTasksEnabled ? (
            <LegacyBrowser tasks={legacyTasks} selected={legacyTask} onSelect={selectLegacyTask} />
          ) : null}
        </div>
      </main>
      {selected ? (
        <ComposerDialog open={dialogComposer} onClose={() => { dismissPicker(); setCreatorOpen(false); }} onClosed={focusSelectedRun}>
          <Composer key={composerVersion} {...composerProps} />
        </ComposerDialog>
      ) : null}
    </div>
  );
}
