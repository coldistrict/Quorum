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
import { createCollabServer } from "./server.ts";

export interface DesktopConfig {
  type: "start";
  stateDir: string;
  antigravity?: string | null;
  /** Simulated providers for verification. Never allowed on real history. */
  simulate?: boolean;
  delayMs?: number;
  /** Shortened only by simulated verification of session renewal. */
  sessionLifetimeMs?: number;
}

// Libraries may print. Keep stdout for the protocol alone.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
const send = (message: Record<string, unknown>) => void write(JSON.stringify(message) + "\n");

async function start(config: DesktopConfig) {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const stateDir = realpathSync.native(config.stateDir);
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

  const app = createCollabServer({
    stateFile: join(stateDir, "collab.sqlite"),
    uiDirectory: resolve(here, "../../ui/dist"),
    desktop: true,
    ...(config.simulate && config.sessionLifetimeMs ? { sessionLifetimeMs: config.sessionLifetimeMs } : {}),
    ...(simulation
      ? { critic: simulation.critic, planning: { codexBinary: "/simulated", portFactory: simulation.factory } }
      : config.antigravity
        ? { antigravityBinary: config.antigravity }
        : {}),
    directoryPicker: () =>
      new Promise((done) => {
        const id = ++requestId;
        pickers.set(id, done);
        send({ type: "pick-folder", id });
      })
  });
  const address = await app.listen(0);

  let active = 0;
  const activity = setInterval(() => {
    const next = app.coordinator.activeCount();
    if (next !== active) send({ type: "activity", active: (active = next) });
  }, 250);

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
      clearInterval(activity);
      for (const done of pickers.values()) done(null);
      await app.close();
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
          send({ type: "blocked", reason });
          process.exitCode = 1;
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
