/**
 * Puts a built app in place of an installed one. The new copy is complete and
 * verified before the old one moves, and a running app is never replaced: it
 * would lose the files it has yet to read, in the middle of a review.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { runningProcesses } from "../packages/service/src/processes.ts";

/** Processes started from inside an app, such as its window or its service. */
export function runningFrom(app: string): number[] {
  if (!existsSync(app)) return [];
  const inside = [app, realpathSync(app)].map((path) => path + sep);
  return [...runningProcesses().values()].filter((p) => inside.some((path) => p.program.startsWith(path))).map((p) => p.pid);
}

export function requireNotRunning(app: string): void {
  const running = runningFrom(app);
  if (running.length) {
    throw new Error(`${app} is running (process ${running.join(", ")}). Quit Quorum, then install again. Nothing was changed.`);
  }
}

export function installApp(source: string, target: string): void {
  requireNotRunning(target);
  const folder = dirname(target);
  mkdirSync(folder, { recursive: true });
  // Hidden, and beside the target, so that each move is a rename on one disk.
  const next = join(folder, `.Quorum-next-${process.pid}.app`);
  const previous = join(folder, `.Quorum-previous-${process.pid}.app`);
  try {
    execFileSync("/bin/cp", ["-Rc", source, next], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", next], { stdio: "pipe" });
    // It could have been opened while the copy was made.
    requireNotRunning(target);
    if (existsSync(target)) renameSync(target, previous);
    try {
      renameSync(next, target);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, target);
      throw error;
    }
  } finally {
    for (const left of [next, previous]) rmSync(left, { recursive: true, force: true });
  }
}
