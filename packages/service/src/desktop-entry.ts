/**
 * The service process behind Quorum.app. The app is its only parent: settings
 * arrive on stdin, replies leave on stdout as one JSON object per line, and the
 * loss of that pipe stops the service. Credentials never appear in arguments,
 * the environment, logs or files.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { CriticPort } from "@collab/contracts";
import { ProcessLedger } from "./processes.ts";
import { createCollabServer } from "./server.ts";
import { DATABASE, StateBlocked, claimState, openDatabase } from "./state.ts";

export interface DesktopConfig {
  type: "start";
  stateDir: string;
  /** Where the app keeps guards, backups and adoption records. */
  supportDir: string;
  antigravity?: string | null;
  /** Simulated providers for verification. Never allowed on real history. */
  simulate?: boolean;
  delayMs?: number;
  /** Shortened only by simulated verification of session renewal. */
  sessionLifetimeMs?: number;
}

const STOP_DEADLINE_MS = 20_000;

// Libraries may print. Keep stdout for the protocol alone.
const write = process.stdout.write.bind(process.stdout);
const send = (message: object) => void write(JSON.stringify(message) + "\n");
// The app can vanish between two lines. Its closed input is what ends this
// service, in order; a failed write must not end it first.
process.stdout.on("error", () => {});

// Kept logs are bounded, and one repeated complaint must not fill the disk.
// Node reports its own crashes past this limit, straight to the file.
const LOG_LIMIT = 2 * 1024 * 1024;
let logged = 0;
const log = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: string | Uint8Array, ...rest: []) => {
  const room = logged <= LOG_LIMIT;
  if (room) logged += chunk.length;
  return log(!room ? "" : logged > LOG_LIMIT ? "This log is full. Later messages are left out.\n" : chunk, ...rest);
}) as typeof process.stderr.write;
process.stdout.write = process.stderr.write;

async function start(config: DesktopConfig) {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  let stateDir = realpathSync.native(config.stateDir);
  const here = dirname(fileURLToPath(import.meta.url));
  const pickers = new Map<number, (path: string | null) => void>();
  let requestId = 0;

  let simulation: { critic: CriticPort; factory: () => import("./planning-runner.ts").PlanningPort } | null = null;
  if (config.simulate) {
    const { assertDisposable, simulatedCritic, simulatedPort } = await import("./simulate.ts");
    assertDisposable(stateDir);
    const options = { log: join(stateDir, "dispatches.jsonl"), delayMs: config.delayMs ?? 400 };
    simulation = { critic: simulatedCritic(options), factory: () => simulatedPort(options) };
  }

  // Nothing below opens the history before it is owned, checked and backed up.
  const claim = (await claimState({
    root: stateDir, support: config.supportDir, kind: "desktop", reopen: () => send({ type: "focus" })
  }))!;
  stateDir = claim.root;
  let opened: Awaited<ReturnType<typeof openDatabase>>;
  try {
    opened = await openDatabase(claim);
  } catch (error) {
    await claim.release();
    throw error;
  }

  // Nothing is dispatched until whatever an earlier service left is accounted for.
  const ledger = new ProcessLedger(join(config.supportDir, "processes", claim.key + ".json"));
  const survivors = await ledger.stopSurvivors();
  if (survivors.stopped.length) process.stderr.write(`stopped ${survivors.stopped.length} helpers left behind\n`);
  const held = survivors.remaining.length
    ? `A provider process from an earlier session would not stop (process ${survivors.remaining.map((p) => p.pid).join(", ")}). Restart your Mac before starting new reviews.`
    : null;
  ledger.watch();

  const app = createCollabServer({
    holdReason: () => held,
    stateFile: join(stateDir, DATABASE),
    database: opened.database,
    planningOnly: true,
    serialReviews: true,
    uiStateFile: join(config.supportDir, "ui", claim.key + ".json"),
    pauseOnUnknownPressure: true,
    uiDirectory: resolve(here, "../../ui/dist"),
    desktop: true,
    onActivity: (active, working) => send({ type: "activity", active, working }),
    onNotice: (notice) => send({ type: "notice", ...notice }),
    ...(config.simulate && config.sessionLifetimeMs ? { sessionLifetimeMs: config.sessionLifetimeMs } : {}),
    ...(simulation
      // Nor does a simulated review open other apps.
      ? { openLink: async () => {}, reveal: async () => {}, critic: simulation.critic, planning: { codexBinary: "/simulated", portFactory: simulation.factory } }
      : config.antigravity
        ? { antigravityBinary: config.antigravity }
        : {}),
    directoryPicker: (purpose) =>
      new Promise((done) => {
        const id = ++requestId;
        pickers.set(id, done);
        send({ type: "pick-folder", id, purpose });
      })
  });
  let address: Awaited<ReturnType<typeof app.listen>>;
  try {
    address = await app.listen(0);
  } catch (error) {
    await app.close();
    await claim.release();
    throw error;
  }

  return {
    app,
    ready: { type: "ready", url: address.url, capability: app.sessions.launchCapability() },
    command(message: Record<string, unknown>) {
      if (message.type === "renew") {
        // The previous window session stops working before a new one exists.
        app.sessions.revokeAll();
        send({ type: "capability", id: message.id, capability: app.sessions.launchCapability() });
      } else if (message.type === "picked") {
        pickers.get(Number(message.id))?.(typeof message.path === "string" ? message.path : null);
        pickers.delete(Number(message.id));
      }
    },
    async close() {
      for (const done of pickers.values()) done(null);
      // Providers are asked to stop first. After the deadline, the ones still
      // verifiably ours are ended, then storage is released.
      let finished = false;
      const closing = app.close().then(() => (finished = true));
      await Promise.race([closing, new Promise((done) => setTimeout(done, STOP_DEADLINE_MS).unref())]);
      const left = await ledger.stopSurvivors(1_000);
      if (!finished) await Promise.race([closing, new Promise((done) => setTimeout(done, 2_000).unref())]);
      ledger.close();
      if (left.remaining.length) process.stderr.write("a helper would not stop\n");
      await claim.release();
    }
  };
}

function main() {
  let service: Awaited<ReturnType<typeof start>> | null = null;
  let starting: Promise<void> | null = null;
  let stopping = false;

  async function stop() {
    if (stopping) return;
    stopping = true;
    await starting?.catch(() => {});
    try {
      await service?.close();
      send({ type: "stopped" });
      process.exit(0);
    } catch (error) {
      process.stderr.write(`stop failed: ${error instanceof Error ? error.message : error}\n`);
      process.exit(1);
    }
  }

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "stop") void stop();
    else if (message.type === "start" && !starting && !stopping) {
      starting = start(message as unknown as DesktopConfig).then(
        (started) => {
          service = started;
          send(started.ready);
        },
        (error) => {
          const reason = error instanceof Error ? error.message : String(error);
          process.stderr.write(`start failed: ${reason}\n`);
          send({
            type: "blocked",
            reason,
            ...(error instanceof StateBlocked ? { code: error.code, ownerPid: error.ownerPid } : {})
          });
          // Let the message leave, then end so the app can try again.
          write("", () => process.exit(2));
        }
      );
    } else service?.command(message);
  });
  // The app has gone away, however it ended.
  input.on("close", () => void stop());
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
}

main();
