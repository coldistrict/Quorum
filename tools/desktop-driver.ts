/**
 * Drives the test copy of Quorum.app (dist/test/Quorum.app) through its
 * automation pipe. Every run uses throwaway folders, a throwaway HOME and
 * simulated providers.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Another build can be named, to see a check fail on it. */
export const testApp = process.env.QUORUM_TEST_APP ?? join(productRoot, "dist/test/Quorum.app");

/** Environment that gives each simulated call a process to clean up. */
export const standIns = () => ({ QUORUM_SERVICE_PRELOAD: join(productRoot, "tools/stand-in-provider.mjs") });

export interface Sandbox {
  root: string;
  support: string;
  state: string;
  home: string;
  remove(): void;
  dispatches(): Array<Record<string, any>>;
}

export function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "quorum-test-"));
  const paths = { root, support: join(root, "support"), state: join(root, "state"), home: join(root, "home") };
  mkdirSync(paths.home, { recursive: true });
  return {
    ...paths,
    remove: () => rmSync(root, { recursive: true, force: true }),
    dispatches() {
      const log = join(paths.state, "dispatches.jsonl");
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    }
  };
}

export interface AppState {
  windowVisible: boolean;
  /** Key, in the active app: the person is looking at it. */
  windowInFront: boolean;
  windowUncovered: boolean;
  fullScreen: boolean;
  badge: string;
  servicePID: number;
  url: string;
  active: number;
  /** What the shipped app would have asked macOS to show. */
  notices: Array<{ headline?: string; title?: string; runId?: string; asked?: true; cleared?: true }>;
  /** WebKit's own processes for this window. */
  processes: { page: number; gpu: number; network: number };
}

export interface Driven {
  process: ChildProcess;
  events: Array<Record<string, any>>;
  send<T = any>(cmd: string, extra?: Record<string, unknown>): Promise<T>;
  eval<T = any>(js: string): Promise<T>;
  waitFor(js: string, what: string, timeoutMs?: number): Promise<any>;
  state(): Promise<AppState>;
  quit(): Promise<number | null>;
  exited: Promise<number | null>;
  output: () => string;
}

export function launch(box: Sandbox, env: Record<string, string | undefined> = {}, app = testApp, wrapper: string[] = []): Driven {
  const command = [...wrapper, join(app, "Contents/MacOS/Quorum")];
  // Copied, because some checks run without access to the checkout. A check's own
  // module comes second, so it can still report a shortage.
  const memory = join(box.root, "normal-memory.mjs");
  const preload = join(box.root, "preload.mjs");
  copyFileSync(join(productRoot, "tools/normal-memory.mjs"), memory);
  writeFileSync(preload, [memory, env.QUORUM_SERVICE_PRELOAD].flatMap((path) =>
    path ? `import ${JSON.stringify(pathToFileURL(path).href)};\n` : []).join(""));
  const child = spawn(command[0]!, command.slice(1), {
    env: {
      HOME: box.home,
      PATH: "/usr/bin:/bin",
      TMPDIR: tmpdir(),
      QUORUM_SUPPORT_DIR: box.support,
      QUORUM_STATE_DIR: box.state,
      QUORUM_SIMULATE: "1",
      ...env,
      QUORUM_SERVICE_PRELOAD: preload
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const pending = new Map<number, { done: (value: any) => void; fail: (error: Error) => void }>();
  const events: Array<Record<string, any>> = [];
  let errors = "";
  child.stderr!.on("data", (data) => (errors = (errors + data).slice(-8000)));
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.event) return void events.push(message.event);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.fail(new Error(message.error)) : waiter.done(message.result);
  });
  const exited = new Promise<number | null>((done) =>
    child.once("exit", (code) => {
      for (const waiter of pending.values()) waiter.fail(new Error("App exited: " + errors));
      pending.clear();
      done(code);
    })
  );
  let id = 0;
  const send = <T>(cmd: string, extra: Record<string, unknown> = {}) =>
    new Promise<T>((done, fail) => {
      if (child.exitCode !== null || child.signalCode !== null) return fail(new Error("App exited: " + errors));
      const current = ++id;
      const timer = setTimeout(() => fail(new Error(`${cmd} timed out`)), 30_000);
      pending.set(current, {
        done: (value) => (clearTimeout(timer), done(value)),
        fail: (error) => (clearTimeout(timer), fail(error))
      });
      child.stdin!.write(JSON.stringify({ id: current, cmd, ...extra }) + "\n");
    });
  const evaluate = <T>(js: string) => send<T>("eval", { js });
  return {
    process: child,
    events,
    send,
    eval: evaluate,
    async waitFor(js, what, timeoutMs = 20_000) {
      const end = Date.now() + timeoutMs;
      let last: unknown;
      while (Date.now() < end) {
        try {
          const value = await evaluate(js);
          if (value) return value;
          last = value;
        } catch (error) {
          last = error;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for ${what}: ${String(last)}\n${errors}`);
    },
    state: () => send("state"),
    async quit() {
      await send("quit").catch(() => {});
      // A running review makes the app ask. Tests that end this way stop it.
      const gone = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(r, 1500, false))]);
      if (!gone) await send("press", { button: "Stop and Quit" }).catch(() => {});
      return exited;
    },
    exited,
    output: () => errors
  };
}

/** JavaScript helpers for filling the page the way a person would. */
export const page = {
  ready: `return document.querySelector('textarea[name="goal"]') && !document.querySelector('button[type="submit"]')?.disabled`,
  text: `return document.body.innerText`,
  typeGoal: (goal: string) => `
    const box = document.querySelector('textarea[name="goal"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(goal)});
    box.dispatchEvent(new Event('input', { bubbles: true }));
    return true;`,
  submit: `document.querySelector('button[type="submit"]').click(); return true;`,
  runs: `return await (await fetch('/api/runs', { credentials: 'same-origin' })).json()`
};
