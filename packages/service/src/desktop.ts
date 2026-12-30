import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bundledClaudeCliPath, CodexAppServerClient, scrubProviderEnvironment } from "@collab/adapters";
import type { BuildApp, RunProjection } from "@collab/contracts";
import { verifyProjectFolder } from "./planning-project.ts";

const execute = promisify(execFile);

/** Shows a file this service wrote. The page never supplies the path. */
export async function revealInFinder(path: string): Promise<void> {
  await execute("/usr/bin/open", ["-R", path], { timeout: 10_000 });
}

/**
 * The documented links that open a new coding session with its prompt filled
 * in. None of them sends it: the person reads it and presses Return.
 */
export function buildLink(app: BuildApp, folder: string, prompt: string): string {
  const [at, text] = [encodeURIComponent(folder), encodeURIComponent(prompt)];
  return app === "claude-code" ? `claude-cli://open?cwd=${at}&q=${text}`
    : app === "claude-desktop" ? `claude://code/new?q=${text}&folder=${at}`
    : `codex://threads/new?prompt=${text}&path=${at}`;
}
export async function openLink(url: string): Promise<void> {
  await execute("/usr/bin/open", [url], { timeout: 10_000 });
}

// The browser selects a recorded step. Neither a command, a path nor an arbitrary
// native session identifier can be supplied by the browser.
export async function openDesktopStep(run: RunProjection, key: unknown, binary: string) {
  const step = run.planning?.steps.find((item) => item.phase === "model_identity" && item.key === key);
  const id = step?.session?.id;
  if (!step || !id || !run.goal || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
    throw new Error("NATIVE_RECORD_NOT_FOUND");
  }
  const cwd = run.goal.workspace;
  verifyProjectFolder(cwd);
  const { env } = scrubProviderEnvironment(process.env);
  if (step.role === "claude") {
    // The official --desktop handoff requires a terminal. macOS expect
    // provides one. The program is constant, and data is passed separately.
    const result = await execute(
      "/usr/bin/expect",
      [
        "-N",
        "-n",
        "-c",
        "spawn -noecho $env(DUET_CLAUDE) --desktop --resume $env(DUET_SESSION)\nexpect eof\nexit [lindex [wait] 3]",
      ],
      { cwd, env: { ...env, DUET_CLAUDE: bundledClaudeCliPath(), DUET_SESSION: id }, timeout: 15_000 },
    ).catch((error: { stdout?: string }) => {
      if (error.stdout?.includes("open in another terminal")) throw new Error("CLAUDE_ALREADY_OPEN");
      return null;
    });
    if (!result?.stdout.includes(id) || !result.stdout.includes("Claude Desktop"))
      throw new Error("CLAUDE_DESKTOP_UNAVAILABLE");
  } else {
    const client = new CodexAppServerClient({
      binary,
      cwd,
      env,
      advisorToolIsolation: true,
      projectRouting: true,
    });
    try {
      await client.restoreProjectThread(id, step.session?.projectId);
    } finally {
      await client.close();
    }
    await execute("/usr/bin/open", ["codex://threads/" + id], { cwd, timeout: 10_000 });
  }
}
