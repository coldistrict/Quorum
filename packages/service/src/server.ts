import { antigravity } from "@collab/adapters";
import { answerMarkdown, BUILD_APPS, buildPrompt, COUNCIL_DISCLOSURE_HEADER, effectivePlanning, outlineRun, type BuildApp, type CriticPort, type FolderPurpose } from "@collab/contracts";
import { councilId, fields } from "@collab/kernel";
import { chosenFolder, fileTitle, PreferenceStore, writeAnswer } from "./answers.ts";
import { buildLink, openDesktopStep, openLink, revealInFinder } from "./desktop.ts";
import { CodexAppServerClient, codexBinary as installedCodex } from "@collab/adapters";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ReviewSlot } from "./review-slot.ts";
import { MemoryHold, type MemoryHoldTiming } from "./memory-hold.ts";
import { createHash } from "node:crypto";
import { basename, dirname, extname, join, normalize } from "node:path";
import { URL } from "node:url";
import type {
  AgentActivityEntry,
  AgentModelIdentity,
  ProviderRole,
  RunProjection,
} from "@collab/contracts";
import type { DatabaseSync } from "node:sqlite";
import { EventStore } from "@collab/kernel";
import {
  exportRun,
  listLegacyTasks,
  readConfiguredLegacyTask,
} from "@collab/migration";
import { redactSecrets } from "@collab/security";
import { CapabilitySessions, parseCookies, sessionCookie } from "./auth.ts";
import { Coordinator, type CreateRunInput } from "./coordinator.ts";
import { pickNativeDirectory } from "./directory-picker.ts";
import { composeModelAccounting } from "./advisor/accounting.ts";
import { ProviderExecutionGate } from "./advisor/execution-gate.ts";
import { AdvisorNotes } from "./advisor/notes.ts";
import { AdvisorService, realAdvisorPorts } from "./advisor/service.ts";
import { composeOverheadView } from "./overhead-notice.ts";
import { EventFeed } from "./event-feed.ts";
import { isWorking, noticeKind, shortTitle, type Notice } from "./notices.ts";
import {
  readMacMemoryPressure,
  ResourceGovernor,
  ResourceMonitor,
  type ResourceSample,
} from "./resources.ts";

/** A packaged app with no installed Gemini runtime loses Gemini and nothing else. */
const geminiNotSetUp: CriticPort = {
  async inspect() {
    return {
      fingerprint: "",
      blockers: ["Gemini is not set up. Choose your installed Antigravity 1.6.4 from the Quorum menu."]
    };
  },
  async synthetic() {
    throw new Error("Gemini is not set up");
  },
  async call() {
    throw new Error("Gemini is not set up");
  }
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export interface CollabServerOptions {
  stateFile: string;
  /** The exclusively held connection from `openState`; the server closes it. */
  database?: DatabaseSync;
  critic?: CriticPort;
  planning?: import("./planning-runner.ts").PlanningOptions;
  uiDirectory?: string;
  /**
   * Enables the read-only legacy browser for immediate child task folders.
   * There is intentionally no request parameter that can select another
   * filesystem root.
   */
  legacyTasksRoot?: string;
  sessionLifetimeMs?: number;
  codexBinary?: string;
  environment?: NodeJS.ProcessEnv;
  openStep?: typeof openDesktopStep;
  /**
   * Opens the host's native project/workspace folder chooser. Tests can
   * provide a deterministic implementation without opening desktop UI.
   */
  directoryPicker?: (purpose: FolderPurpose) => Promise<string | null>;
  /** Where preferences are kept. Beside the history unless the app says otherwise. */
  preferencesFile?: string;
  /** Replaced by tests and simulated verification, which must not open other apps. */
  openLink?: (url: string) => Promise<void>;
  reveal?: (path: string) => Promise<void>;
  /**
   * Enables the deterministic `fixture` parameter on the retry-preflight
   * route. Off by default: the shipped API must not accept fabricated
   * preflight fixtures; deterministic suites opt in explicitly.
   */
  developmentFixtures?: boolean;
  /**
   * Private app window: sessions live only in memory, only the 127.0.0.1
   * origin is accepted, and browser-era cookies are never honoured.
   */
  desktop?: boolean;
  /**
   * Read-only planning on subscription allowance only. New execution runs,
   * adviser requests and every other kind of billing are refused.
   */
  planningOnly?: boolean;
  /** One review at a time; the rest wait their turn. */
  serialReviews?: boolean;
  /** Where the app window's unsent draft, selection and theme are kept. */
  uiStateFile?: string;
  /** Hold reviews while memory pressure cannot be read. */
  pauseOnUnknownPressure?: boolean;
  /** A reason to start nothing at all, such as a helper that would not stop. */
  holdReason?: () => string | null;
  /** Shortened only by tests and simulated verification. */
  memoryHoldTiming?: MemoryHoldTiming;
  /** Verification only: stands in for the system's memory reading. */
  memoryPressure?: () => Promise<ResourceSample["memoryPressure"]>;
  /** Told how many reviews are running or will continue, when that changes. */
  onActivity?: (active: number, working: boolean) => void;
  /** Told when a review worked on since this start finishes, stops or waits for the person. */
  onNotice?: (notice: Notice) => void;
  /** The user's installed Gemini runtime, when there is no checkout copy. */
  antigravityBinary?: string;
}

function contentType(path: string): string {
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
    }[extname(path)] ?? "application/octet-stream"
  );
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  response.end(data);
}

async function readBody(request: IncomingMessage, limit = 1_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createCollabServer(options: CollabServerOptions) {
  const legacyTasksRoot = options.legacyTasksRoot
    ? realpathSync(options.legacyTasksRoot)
    : null;
  if (legacyTasksRoot && !statSync(legacyTasksRoot).isDirectory()) {
    throw new Error("LEGACY_ROOT_NOT_DIRECTORY");
  }
  const store = new EventStore(options.stateFile, options.database ? { database: options.database } : {});
  // Kept in the schema so the same database still opens in Duet.
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS security_sessions (
      token_hash TEXT PRIMARY KEY,
      csrf_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `);
  const sessions = new CapabilitySessions(options.sessionLifetimeMs, options.desktop ? undefined : {
    put(session) {
      store.db
        .prepare(
          `INSERT INTO security_sessions(token_hash, csrf_hash, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(token_hash) DO UPDATE SET csrf_hash=excluded.csrf_hash, expires_at=excluded.expires_at`,
        )
        .run(session.tokenHash, session.csrfHash, session.expiresAt);
    },
    get(tokenHash) {
      const row = store.db
        .prepare(
          "SELECT token_hash AS tokenHash, csrf_hash AS csrfHash, expires_at AS expiresAt FROM security_sessions WHERE token_hash=?",
        )
        .get(tokenHash) as
        | { tokenHash: string; csrfHash: string; expiresAt: number }
        | undefined;
      return row;
    },
    delete(tokenHash) {
      store.db.prepare("DELETE FROM security_sessions WHERE token_hash=?").run(tokenHash);
    },
  });
  const resources = new ResourceGovernor({ pauseOnUnknown: options.pauseOnUnknownPressure === true });
  // Browser cookies are shared across localhost ports. Distinct databases
  // need distinct cookie names; the stable file identity also survives restart.
  const sessionCookieName = `collab_session_${createHash('sha256')
    .update(options.desktop || options.stateFile === ':memory:' ? sessions.capability : realpathSync(options.stateFile))
    .digest('hex').slice(0, 16)}`;
  function sessionToken(request: IncomingMessage): string | undefined {
    const cookies = parseCookies(request.headers.cookie);
    // Existing installations upgrade their legacy cookie on session restore.
    // The token must still validate against this database's own session table.
    return cookies[sessionCookieName] ?? (options.desktop ? undefined : cookies.collab_session);
  }
  const directoryPicker = options.directoryPicker ?? ((purpose: FolderPurpose) => pickNativeDirectory(process.platform, purpose));
  let directoryPickerActive = false;
  const preferences = new PreferenceStore(options.preferencesFile ??
    (options.stateFile === ":memory:" ? null : join(dirname(options.stateFile), "preferences.json")));
  const exportFolder = (runId: string) => join(dirname(options.stateFile), "exports", runId.replaceAll(/[^A-Za-z0-9_-]/g, "_"));
  const feed = new EventFeed((runId) => store.projection(runId).goal ? projectionForView(runId) : null);
  /** Finished reviews no longer change, so what a list shows of them is kept. */
  const outlines = new Map<string, { seq: number; json: string }>();
  // A replaced session keeps nothing, including a stream it opened earlier.
  sessions.onRevoked = () => feed.end();
  // Transient live-observability feed: bounded per-run ring, streamed over
  // SSE, gone on restart by design (the event log stays the durable record).
  const activityByRun = new Map<string, AgentActivityEntry[]>();
  let activitySeq = 0;
  function publishActivity(
    runId: string,
    activity: { role: ProviderRole; kind: "tool" | "text" | "status"; summary: string },
  ): void {
    const entry: AgentActivityEntry = {
      seq: ++activitySeq,
      ts: new Date().toISOString(),
      runId,
      role: activity.role,
      kind: activity.kind,
      summary: redactSecrets(activity.summary).slice(0, 400),
    };
    const ring = activityByRun.get(runId) ?? [];
    ring.push(entry);
    if (ring.length > 500) ring.splice(0, ring.length - 500);
    activityByRun.set(runId, ring);
    feed.send("activity", entry);
  }
  const identityByRun = new Map<
    string,
    Partial<Record<ProviderRole, AgentModelIdentity>>
  >();
  function publishIdentity(
    runId: string,
    identity: { role: ProviderRole; model: string | null; effort: string | null },
  ): void {
    const forRun = identityByRun.get(runId) ?? {};
    const previous = forRun[identity.role];
    // Partial updates merge: a reroute reports only the model; the effort
    // observed at thread start stays authoritative until restated.
    const merged: AgentModelIdentity = {
      runId,
      role: identity.role,
      model: identity.model ?? previous?.model ?? null,
      effort: identity.effort ?? previous?.effort ?? null,
      observedAt: new Date().toISOString(),
    };
    forRun[identity.role] = merged;
    identityByRun.set(runId, forRun);
    feed.send("identity", merged);
  }
  let actualPort = 0;
  let closing = false;
  const memory = new MemoryHold(options.memoryHoldTiming);
  /** Reviews that have had a turn since the service started. */
  const worked = new Set<string>();
  const slot: ReviewSlot | undefined = options.serialReviews
    ? new ReviewSlot(
        (runId) => publish(runId),
        // Nothing was watching memory at rest, so look before admitting work.
        () => monitor.fresh(options.pauseOnUnknownPressure ? 3 : 1),
        (runId) => {
          worked.add(runId);
          noteChange(runId);
        },
      )
    : undefined;
  const activeReviews = (): number => Math.max(coordinator.activeCount(), slot?.busy ? 1 : 0);
  const monitor: ResourceMonitor = new ResourceMonitor(resources, {
    read: () => (options.memoryPressure ?? readMacMemoryPressure)(),
    busy: () => activeReviews() > 0,
    // Only a review that takes turns is sure to be seen before it starts.
    always: !slot,
    sampled(admitted) {
      memory.check(admitted && !options.holdReason?.());
      const { degraded, admitHeavyWork } = resources.current();
      // Edge-detected inside the adviser service.
      advisorService.noteResourceState({ degraded, admitHeavyWork });
      noteChange();
    },
    updated: () => publishSystem(),
  });

  const systemState = () => ({ ...resources.current(), legacyTasksEnabled: legacyTasksRoot !== null });
  let shownSystem = "normal";
  /** Tells pages when work is held back, eases, or is held for another reason. */
  function publishSystem(): void {
    const { degraded, lastSample } = resources.current();
    const now = degraded ? `held ${lastSample?.memoryPressure}` : "normal";
    if (now === shownSystem) return;
    shownSystem = now;
    feed.send("system", systemState());
  }

  let reported = "0 false";
  /** Not while the one review is held for memory or waits for the person. */
  const working = (): boolean => {
    const id = slot?.current;
    return Boolean(id && !memory.has(id) && isWorking(store.projection(id)));
  };
  const changed = new Set<string>();
  /** Reviews that were seen unfinished, so that opening an old history saves nothing. */
  const unfinished = new Set<string>();
  const unsaved = new Map<string, string>();
  function saveAnswer(id: string): void {
    const run = store.projection(id);
    if (!run.completedAt || !unfinished.delete(id) || !preferences.get().saveFolder || !["completed_consensus", "completed_disagreement"].includes(run.state)) return;
    try {
      if (!preferences.saveAnswer(run)) return;
      unsaved.delete(id);
    } catch (error) {
      unsaved.set(id, error instanceof Error ? error.message.split(":")[0]! : "ANSWER_NOT_SAVED");
    }
    outlines.delete(id);
    feed.changedReview(id);
  }
  const reviewsToNote = new Set<string>();
  const noted = new Map<string, string>();
  let noting = false;
  /**
   * Every start, finish, pause and wait passes through the slot or `publish`.
   * Counts settle once the current step has run to its end, so look just after.
   */
  function noteChange(runId?: string): void {
    if (runId) changed.add(runId);
    if (runId && worked.has(runId)) reviewsToNote.add(runId);
    if (noting || closing) return;
    noting = true;
    setImmediate(() => {
      noting = false;
      if (closing) return;
      const active = activeReviews();
      const busy = active > 0 && working();
      if (`${active} ${busy}` !== reported) {
        reported = `${active} ${busy}`;
        options.onActivity?.(active, busy);
      }
      monitor.wake();
      const finished = [...changed];
      changed.clear();
      for (const id of finished) saveAnswer(id);
      const runs = [...reviewsToNote];
      reviewsToNote.clear();
      for (const id of runs) noteReview(id);
    });
  }

  function noteReview(id: string): void {
    if (!options.onNotice) return;
    let run: RunProjection = projectionForView(id) as RunProjection;
    // A review that has its result still has providers to close, and perhaps a
    // Gemini review to hand on to. It is over when it gives up its turn.
    if (run.completedAt && slot?.holds(id)) return;
    if (run.completedAt && run.goal?.workflow === "planning" && run.goal.autoCouncil) {
      const answer = run.planning?.documents.at(-1);
      const next = answer && councilId(id, answer.revision);
      if (next && store.projection(next).goal) run = projectionForView(next) as RunProjection;
    }
    const kind = noticeKind(run);
    const key = kind === "waiting" ? run.waitingCalls!.filter(c => c.long || c.quiet)
      .map(c => c.id + (c.long ? "-long" : "-quiet")).join(" ")
      : kind && [kind, run.actions.at(-1)?.id ?? run.completedAt ?? run.seq].join(" ");
    if (!kind || !key || noted.get(run.runId) === key) return;
    noted.set(run.runId, key);
    options.onNotice({ runId: run.runId, kind, title: shortTitle(run.goal?.goal ?? "") });
  }

  function expectedOrigin(request: IncomingMessage): string {
    return `http://${request.headers.host}`;
  }

  function validHost(request: IncomingMessage): boolean {
    const host = request.headers.host ?? "";
    return (
      host === `127.0.0.1:${actualPort}` ||
      (!options.desktop && host === `localhost:${actualPort}`) ||
      (actualPort === 0 && /^(?:127\.0\.0\.1|localhost):\d+$/.test(host))
    );
  }

  function requireOrigin(request: IncomingMessage): void {
    if (!validHost(request) || request.headers.origin !== expectedOrigin(request)) {
      throw new Error("ORIGIN_OR_HOST_REJECTED");
    }
  }

  function sessionFor(request: IncomingMessage, mutating = false) {
    const token = sessionToken(request);
    if (mutating) {
      requireOrigin(request);
      return sessions.validateCsrf(
        token,
        typeof request.headers["x-collab-csrf"] === "string"
          ? request.headers["x-collab-csrf"]
          : undefined,
      );
    }
    return sessions.validate(token);
  }

  function publish(runId: string): void {
    // A Council can wait for its turn before it has any events of its own.
    const run = store.projection(runId);
    if (!run.goal) return;
    if (!run.completedAt) unfinished.add(runId);
    outlines.delete(runId);
    feed.changedReview(runId);
    noteChange(runId);
  }

  function savedAnswer(runId: string): Pick<RunProjection, "savedAnswer"> {
    const [path, error] = [preferences.savedPath(runId), unsaved.get(runId)];
    return error ? { savedAnswer: { error } } : path ? { savedAnswer: { path } } : {};
  }

  function projectionForView(runId: string) {
    const projection = store.projection(runId);
    return {
      ...projection,
      ...(projection.council ? {planning:effectivePlanning(projection)} : {}),
      ...(slot?.waiting(runId) ? {
        queued: true,
        ...(slot.current ? { blockedBy: {
          title: shortTitle(store.projection(slot.current).goal?.goal ?? ""), since: slot.since
        } } : {})
      } : {}),
      ...(!projection.completedAt ? { waitingCalls: coordinator.live.list(runId) } : {}),
      ...(memory.has(runId) ? { waitingForMemory: true } : {}),
      ...savedAnswer(runId),
      overhead: composeOverheadView(projection, store.usageRecords(runId)),
    };
  }

  function outlineOf(runId: string): string {
    const seq = store.projectionSeq(runId);
    const made = outlines.get(runId);
    if (made?.seq === seq) return made.json;
    const run = projectionForView(runId) as RunProjection;
    const json = JSON.stringify(outlineRun(run));
    if (run.completedAt) outlines.set(runId, { seq, json });
    return json;
  }

  /** Every page reads this when it opens and when the Mac wakes. */
  function sendRuns(response: ServerResponse): void {
    const parts = store.listRunIds().map((runId, i) => Buffer.from((i ? "," : "[") + outlineOf(runId)));
    parts.push(Buffer.from(parts.length ? "]" : "[]"));
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": parts.reduce((total, part) => total + part.length, 0),
      "Cache-Control": "no-store",
    });
    for (const part of parts) response.write(part);
    response.end();
  }

  const codexBinary =
    options.codexBinary ?? installedCodex;
  const providerExecutionGate = new ProviderExecutionGate();
  const refuseAdviser = () => { throw new Error("READ_ONLY_PLANNING_ONLY"); };
  const advisorService = new AdvisorService(store, {
    stateRoot: dirname(options.stateFile),
    publish,
    resourceState: () => {
      const state = resources.current();
      return { admitHeavyWork: state.admitHeavyWork, degraded: state.degraded };
    },
    ports: options.planningOnly
      ? { codex: refuseAdviser, claude: refuseAdviser } as unknown as ReturnType<typeof realAdvisorPorts>
      : realAdvisorPorts({
          codexBinary,
          ...(options.environment ? { environment: options.environment } : {}),
        }),
    executionGate: providerExecutionGate,
  });
  if (!options.planningOnly) store.appendListener = (event) => advisorService.noteEvent(event);
  const coordinator = new Coordinator(store, {
    ...(options.planningOnly ? { planningOnly: true } : {}),
    ...(slot ? { slot } : {}),
    memory,
    ...(options.critic ? {critic:options.critic} : options.planning?.portFactory ? {} :
      options.desktop && !options.antigravityBinary ? {critic:geminiNotSetUp} : {
      critic:antigravity(result => {
        store.db.exec("CREATE TABLE IF NOT EXISTS council_synthetic (at TEXT, runtime TEXT, model TEXT, passed INTEGER)");
        store.db.prepare("INSERT INTO council_synthetic VALUES (?,?,?,?)")
          .run(result.at,result.runtime,result.model,Number(result.passed));
      }, options.antigravityBinary)
    }),
    ...(options.planning ? { planning: options.planning } : {}),
    codexBinary,
    ...(options.environment ? { environment: options.environment } : {}),
    resourceState: () => {
      const held = options.holdReason?.();
      return held ? { ...monitor.current(), admitHeavyWork: false, reason: held } : monitor.current();
    },
    publish,
    publishActivity,
    publishIdentity,
    advisor: {
      hooks: {
        noteProviderRuntimeActivity: (runId, role) =>
          advisorService.noteProviderRuntimeActivity(runId, role),
        noteProviderFailure: (runId, role, stage, message) =>
          advisorService.noteProviderFailure(runId, role, stage, message),
        noteProviderSuccess: (runId, role) =>
          advisorService.noteProviderSuccess(runId, role),
        noteBrowserIdentityDegraded: (runId, role, burstKey) =>
          advisorService.noteBrowserIdentityDegraded(runId, role, burstKey),
        noteWorkerBurstSettled: (runId) =>
          advisorService.noteWorkerBurstSettled(runId),
      },
      setWorkerBurstProbe: (probe) => advisorService.setWorkerBurstProbe(probe),
      providerExecutionGate,
    },
  });

  const server = createServer(async (request, response) => {
    response.setHeader("Content-Security-Policy", CSP);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    try {
      if (!validHost(request)) throw new Error("HOST_REJECTED");
      // An address such as "//" cannot be parsed. It is refused like any other.
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      if (request.method === "GET" && url.pathname === "/healthz") {
        json(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/bootstrap") {
        requireOrigin(request);
        const body = await readBody(request);
        const session = sessions.exchange(String(body.capability ?? ""));
        response.setHeader("Set-Cookie", sessionCookie(session.token, Math.floor((session.expiresAt - Date.now()) / 1000), sessionCookieName));
        json(response, 200, { csrf: session.csrf, expiresAt: session.expiresAt });
        return;
      }
      if (request.method === "POST" && url.pathname === "/session/restore") {
        requireOrigin(request);
        const currentToken = sessionToken(request);
        sessions.validate(currentToken);
        const session = sessions.rotate(currentToken!);
        response.setHeader("Set-Cookie", sessionCookie(session.token, Math.floor((session.expiresAt - Date.now()) / 1000), sessionCookieName));
        json(response, 200, { csrf: session.csrf, expiresAt: session.expiresAt });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/runs") {
        sessionFor(request);
        sendRuns(response);
        return;
      }
      const oneRun = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)$/);
      if (request.method === "GET" && oneRun) {
        sessionFor(request);
        const run = projectionForView(oneRun[1]!);
        if (!run.goal) json(response, 404, { error: "RUN_NOT_FOUND" });
        else json(response, 200, run);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/projects") {
        sessionFor(request);
        if (options.planning?.portFactory) { json(response, 200, []); return; }
        const client = new CodexAppServerClient({ binary: codexBinary, cwd: dirname(options.stateFile), projectRouting: true, advisorToolIsolation: true });
        try {
          const projects = await client.listProjects();
          json(response, 200, projects.flatMap(p => p.roots.map(root => ({ path: root.path, name: p.name }))));
        } finally { await client.close(); }
        return;
      }
      const desktopMatch = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)\/desktop$/);
      if (request.method === "POST" && desktopMatch) {
        sessionFor(request, true);
        const { key } = await readBody(request);
        await (options.openStep ?? openDesktopStep)(store.projection(desktopMatch[1]!), key, codexBinary);
        json(response, 200, { opened: true });
        return;
      }
      if (url.pathname === "/api/ui-state" && options.uiStateFile) {
        sessionFor(request, request.method === "POST");
        if (request.method === "POST") {
          const state = await readBody(request);
          if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("INVALID_UI_STATE");
          mkdirSync(dirname(options.uiStateFile), { recursive: true, mode: 0o700 });
          // Like saved reviews, a saved draft never keeps a pasted secret.
          // Value by value, so a redaction can never leave the file unreadable.
          const safe = JSON.stringify(state, (_key, value) => (typeof value === "string" ? redactSecrets(value) : value));
          writeFileSync(options.uiStateFile + ".new", safe, { mode: 0o600 });
          renameSync(options.uiStateFile + ".new", options.uiStateFile);
          return json(response, 200, { saved: true });
        }
        if (request.method === "GET") {
          let saved: unknown = {};
          try { saved = JSON.parse(readFileSync(options.uiStateFile, "utf8")); } catch { /* none yet */ }
          return json(response, 200, saved);
        }
      }
      if (url.pathname === "/api/preferences" && ["GET", "POST"].includes(request.method ?? "")) {
        sessionFor(request, request.method === "POST");
        json(response, 200, request.method === "POST" ? preferences.change(await readBody(request)) : preferences.get());
        return;
      }
      const revealMatch = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)\/reveal$/);
      if (request.method === "POST" && revealMatch) {
        sessionFor(request, true);
        // The page names one of the two files this service made, never a path.
        const { what } = await readBody(request);
        const path = what === "saved" ? preferences.savedPath(revealMatch[1]!) : exportFolder(revealMatch[1]!);
        if (!path || !existsSync(path)) throw new Error("FILE_MOVED");
        await (options.reveal ?? revealInFinder)(path);
        json(response, 200, { shown: true });
        return;
      }
      const buildMatch = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)\/build$/);
      if (request.method === "POST" && buildMatch) {
        sessionFor(request, true);
        const { app, folder } = await readBody(request);
        if (typeof app !== "string" || !Object.hasOwn(BUILD_APPS, app)) throw new Error("INVALID_BUILD_APP");
        const run = store.projection(buildMatch[1]!);
        const text = run.completedAt ? answerMarkdown(run) : "";
        if (!text) throw new Error("PLAN_NOT_FINISHED");
        const root = chosenFolder(folder);
        const title = effectivePlanning(run)!.documents.at(-1)!.title;
        const path = writeAnswer(root, `Plan - ${fileTitle(title)}`, text);
        const prompt = buildPrompt(run, basename(path));
        const opened = await (options.openLink ?? openLink)(buildLink(app as BuildApp, root, prompt)).then(() => true, () => false);
        json(response, 200, { path, prompt, opened });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/system") {
        sessionFor(request);
        json(response, 200, systemState());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/workspace/pick") {
        sessionFor(request, true);
        if (directoryPickerActive) throw new Error("DIRECTORY_PICKER_BUSY");
        directoryPickerActive = true;
        try {
          const { purpose } = await readBody(request);
          const selected = await directoryPicker(purpose === "save" || purpose === "build" ? purpose : "project");
          if (selected === null) {
            json(response, 200, { canceled: true });
            return;
          }
          const path = realpathSync(selected);
          if (!statSync(path).isDirectory()) {
            throw new Error("DIRECTORY_PICKER_NOT_DIRECTORY");
          }
          json(response, 200, { canceled: false, path });
        } finally {
          directoryPickerActive = false;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/legacy-tasks") {
        sessionFor(request);
        if (!legacyTasksRoot) {
          json(response, 404, { error: "LEGACY_TASKS_DISABLED" });
          return;
        }
        json(response, 200, listLegacyTasks(legacyTasksRoot));
        return;
      }
      const legacyMatch = url.pathname.match(/^\/api\/legacy-tasks\/([^/]+)$/);
      if (request.method === "GET" && legacyMatch) {
        sessionFor(request);
        if (!legacyTasksRoot) {
          json(response, 404, { error: "LEGACY_TASKS_DISABLED" });
          return;
        }
        const id = decodeURIComponent(legacyMatch[1]!);
        const task = readConfiguredLegacyTask(legacyTasksRoot, id);
        json(response, 200, {
          id,
          name: task.name,
          state: task.state,
          goal: task.goal,
          notes: task.notes,
          transcript: task.transcript,
          finalPlan: task.finalPlan,
          files: task.files,
          readOnly: true,
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/runs") {
        sessionFor(request, true);
        const input = (await readBody(request)) as CreateRunInput;
        const runId = coordinator.createRun(input, false, request.headers[COUNCIL_DISCLOSURE_HEADER]);
        // Let the run reach the queue, so the reply says whether it is waiting.
        await null;
        publish(runId);
        json(response, 201, projectionForView(runId));
        return;
      }
      const stopCall = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)\/stop-call$/);
      if (request.method === "POST" && stopCall) {
        sessionFor(request, true);
        const body = await readBody(request, 512);
        fields(body, "id");
        coordinator.live.stop(stopCall[1]!, body.id);
        return json(response, 200, projectionForView(stopCall[1]!));
      }
      const councilMatch = url.pathname.match(/^\/api\/runs\/(run_[a-f0-9-]+)\/council\/(preview|consent|import|authorize|inspect|synthetic)$/);
      if (request.method === "POST" && councilMatch) {
        sessionFor(request,true);
        const id = councilMatch[1]!;
        const action = councilMatch[2];
        const body = await readBody(request, action === "import" ? 410_000 : 16_384);
        const runner = coordinator.council;
        if (action === "preview") return json(response,200,await runner.preview(id,body,request.headers[COUNCIL_DISCLOSURE_HEADER] ?? "1"));
        if (action === "inspect") {
          fields(body,"effort");
          return json(response,200,await runner.inspect(id,body.effort));
        }
        if (action === "synthetic") {
          fields(body,"effort fingerprint consent");
          if (body.consent !== true) throw new Error("Explicit synthetic consent required");
          return json(response,200,await runner.synthetic(id,body.effort,body.fingerprint));
        }
        if (action === "consent") {
          fields(body,"token approval");
          const linked = await runner.consent(id,body.token,body.approval);
          return json(response,200,projectionForView(linked));
        }
        if (action === "import") {
          fields(body,"seq raw");
          runner.importReply(id,body.seq,body.raw);
        } else {
          fields(body,"seq");
          runner.authorize(id,body.seq);
        }
        return json(response,200,projectionForView(id));
      }
      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (request.method === "GET" && runMatch) {
        sessionFor(request);
        const runId = runMatch[1]!;
        const projection = projectionForView(runId);
        if (!projection.goal) {
          json(response, 404, { error: "RUN_NOT_FOUND" });
          return;
        }
        json(response, 200, projection);
        return;
      }
      const activityMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/activity$/);
      if (request.method === "GET" && activityMatch) {
        sessionFor(request);
        const activityRunId = decodeURIComponent(activityMatch[1]!);
        json(response, 200, {
          entries: activityByRun.get(activityRunId) ?? [],
          identity: identityByRun.get(activityRunId) ?? {},
        });
        return;
      }
      const retryMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/retry-preflight$/);
      if (request.method === "POST" && retryMatch) {
        sessionFor(request, true);
        const body = await readBody(request);
        if (body.fixture) {
          if (!options.developmentFixtures) {
            throw new Error("FIXTURE_PREFLIGHT_DISABLED");
          }
          const result = coordinator.retryPreflight(retryMatch[1]!, body.provider, body.fixture);
          publish(retryMatch[1]!);
          json(response, 200, result);
        } else {
          coordinator.retryRealPreflight(retryMatch[1]!);
          json(response, 202, { scheduled: true });
        }
        return;
      }
      const exportMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
      if (request.method === "POST" && exportMatch) {
        sessionFor(request, true);
        const runId = decodeURIComponent(exportMatch[1]!);
        if (!store.projection(runId).goal) {
          json(response, 404, { error: "RUN_NOT_FOUND" });
          return;
        }
        const destination = exportFolder(runId);
        const advisorEnabled =
          store.projection(runId).goal?.advisor?.enabled === true;
        const exported = exportRun(store, runId, destination, {
          ...(advisorEnabled
            ? {
                advisorDirectory: join(
                  dirname(options.stateFile),
                  "runs",
                  runId.replaceAll(/[^A-Za-z0-9_-]/g, "_"),
                  "advisor",
                ),
              }
            : {}),
        });
        json(response, 200, { destination, ...exported });
        return;
      }
      const advisorMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/advisor$/);
      if (request.method === "GET" && advisorMatch) {
        sessionFor(request);
        const runId = decodeURIComponent(advisorMatch[1]!);
        const projection = store.projection(runId);
        if (!projection.goal) {
          json(response, 404, { error: "RUN_NOT_FOUND" });
          return;
        }
        const config = projection.goal.advisor ?? null;
        if (!config?.enabled) {
          json(response, 200, { enabled: false });
          return;
        }
        const accounting = composeModelAccounting(store, advisorService.sidecar, runId);
        let files: Array<{ name: string; path: string; sha256: string; size: number }> = [];
        try {
          files = new AdvisorNotes(dirname(options.stateFile), runId).files();
        } catch {
          files = [];
        }
        json(response, 200, {
          enabled: true,
          config,
          ledger: advisorService.sidecar.rows(runId),
          accounting,
          files,
          projectionAdvisor: projection.advisor ?? null,
        });
        return;
      }
      const advisorAskMatch = url.pathname.match(
        /^\/api\/runs\/([^/]+)\/advisor\/ask$/,
      );
      if (request.method === "POST" && advisorAskMatch) {
        sessionFor(request, true);
        coordinator.requestAdvisor(decodeURIComponent(advisorAskMatch[1]!));
        json(response, 202, { requested: true });
        return;
      }
      const cancelMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelMatch) {
        sessionFor(request, true);
        await coordinator.cancelRun(cancelMatch[1]!);
        publish(cancelMatch[1]!);
        json(response, 200, projectionForView(cancelMatch[1]!));
        return;
      }
      const actionMatch = url.pathname.match(
        /^\/api\/runs\/([^/]+)\/actions\/([^/]+)$/,
      );
      if (request.method === "POST" && actionMatch) {
        sessionFor(request, true);
        const body = await readBody(request);
        await coordinator.decideAction(
          decodeURIComponent(actionMatch[1]!),
          decodeURIComponent(actionMatch[2]!),
          String(body.action ?? ""),
          typeof body.details === "string" ? body.details : "",
        );
        await null;
        publish(actionMatch[1]!);
        json(response, 200, projectionForView(actionMatch[1]!));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/events") {
        sessionFor(request);
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        response.write("event: ready\ndata: {}\n\n");
        response.write(`event: system\ndata: ${JSON.stringify(systemState())}\n\n`);
        feed.add(response);
        return;
      }
      if (request.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
        const relativePath = url.pathname === "/" ? "index.html" : normalize(url.pathname.slice(1));
        if (relativePath.includes("..")) throw new Error("PATH_TRAVERSAL");
        const path = options.uiDirectory ? join(options.uiDirectory, relativePath) : "";
        if (!path || !existsSync(path) || !statSync(path).isFile()) {
          const fallback =
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Collaboration</title></head><body><main><h1>Collaboration dashboard</h1><p>Build the UI bundle with npm run build.</p></main></body></html>";
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(fallback),
            "Cache-Control": "no-store",
          });
          response.end(fallback);
          return;
        }
        response.writeHead(200, {
          "Content-Type": contentType(path),
          "Content-Length": statSync(path).size,
          "Cache-Control": relativePath === "index.html" ? "no-store" : "public, max-age=31536000, immutable",
        });
        createReadStream(path).on("error", () => response.destroy()).pipe(response);
        return;
      }
      json(response, 404, { error: "NOT_FOUND" });
    } catch (error) {
      // Too late to say what went wrong. A second reply would end the service.
      if (response.headersSent) return void response.destroy();
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      const unauthorized =
        message.includes("SESSION") ||
        message.includes("CAPABILITY") ||
        message.includes("ORIGIN") ||
        message.includes("HOST") ||
        message.includes("CSRF");
      json(response, unauthorized ? 403 : 400, { error: message });
    }
  });

  return {
    server,
    sessions,
    store,
    coordinator,
    resources,
    advisorService,
    publish,
    async listen(port = 0): Promise<{ port: number; url: string; launchUrl: string }> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("INVALID_SERVER_ADDRESS");
      actualPort = address.port;
      const url = `http://127.0.0.1:${actualPort}`;
      return { port: actualPort, url, launchUrl: `${url}/#${sessions.capability}` };
    },
    async close(): Promise<void> {
      closing = true;
      monitor.stop();
      await coordinator.shutdown();
      await advisorService.shutdown();
      feed.close();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // A page that never finishes reading must not hold up quitting.
      const impatient = setTimeout(() => server.closeAllConnections(), 1_000);
      await closed;
      clearTimeout(impatient);
      store.close();
    },
  };
}
