/**
 * Finished answers as plain Markdown files, in folders the person chose. A file
 * that is already there is never replaced, unless this service wrote it for the
 * same review and nobody has changed it since.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { answerMarkdown, effectivePlanning, REMEMBERED_CHOICES, type Preferences, type RunProjection } from "@collab/contracts";

interface SavedFile { path: string; sha256: string }
interface Stored extends Preferences { saved?: Record<string, SavedFile> }

const KEPT_RECORDS = 500;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** A folder that exists, by its real path. */
export function chosenFolder(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) throw new Error("FOLDER_MUST_BE_ABSOLUTE");
  // These would make a path look like another one, and other apps refuse them.
  if (/[\p{Cc}\p{Cf}]/u.test(value)) throw new Error("FOLDER_NAME_UNSUPPORTED");
  let folder: string;
  try {
    folder = realpathSync(value);
    if (!statSync(folder).isDirectory()) throw new Error();
  } catch {
    throw new Error("FOLDER_UNAVAILABLE");
  }
  return folder;
}

export function fileTitle(title: string): string {
  const clean = title.replace(/[\p{Cc}\p{Cf}/\\:*?"<>|#^[\]]+/gu, " ").replace(/\s+/g, " ").replace(/^[\s.]+|[\s.]+$/g, "");
  return [...clean].slice(0, 80).join("").trim() || "Answer";
}

/** Writes a new file, or finds the one that already says exactly this. */
export function writeAnswer(folder: string, name: string, text: string): string {
  for (let n = 1; n <= 100; n++) {
    const path = join(folder, `${name}${n > 1 ? ` (${n})` : ""}.md`);
    try {
      writeFileSync(path, text, { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (unchanged(path, hash(text))) return path;
    }
  }
  throw new Error("ANSWER_FILE_EXISTS");
}

function unchanged(path: string, sha256: string): boolean {
  try { return hash(readFileSync(path, "utf8")) === sha256; } catch { return false; }
}

function localDate(iso: string): string {
  const date = new Date(iso);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

/** What the person set once for every review. */
export class PreferenceStore {
  private state: Stored = {};
  /** Without a file, choices last as long as the service. */
  constructor(private readonly file: string | null) {
    try { if (file) this.state = JSON.parse(readFileSync(file, "utf8")) as Stored; } catch { /* none yet */ }
  }

  get(): Preferences {
    const { saveFolder, choices } = this.state;
    return { ...(saveFolder ? { saveFolder } : {}), ...(choices ? { choices } : {}) };
  }

  change(change: unknown): Preferences {
    if (!change || typeof change !== "object" || Array.isArray(change)) throw new Error("INVALID_PREFERENCES");
    const { saveFolder, choices } = change as { saveFolder?: unknown; choices?: unknown };
    const next = { ...this.state };
    if (saveFolder === null) delete next.saveFolder;
    else if (saveFolder !== undefined) next.saveFolder = chosenFolder(saveFolder);
    if (choices === null) delete next.choices;
    else if (choices !== undefined) {
      if (typeof choices !== "object" || Array.isArray(choices)) throw new Error("INVALID_PREFERENCES");
      // Deep review uses far more allowance, so it is chosen each time.
      next.choices = Object.fromEntries(Object.entries(choices as object).filter(([name, value]) =>
        (REMEMBERED_CHOICES as readonly string[]).includes(name) && !(name === "planningProfile" && value === "deep") &&
        (typeof value === "boolean" || (typeof value === "string" && value.length <= 100))));
    }
    this.save(next);
    return this.get();
  }

  savedPath(runId: string): string | undefined {
    return this.state.saved?.[runId]?.path;
  }

  /** Saves a finished review's answer. A Gemini review takes over the file of the review it checked. */
  saveAnswer(run: RunProjection): string | null {
    const text = answerMarkdown(run);
    if (!this.state.saveFolder || !text || !run.completedAt) return null;
    const folder = chosenFolder(this.state.saveFolder);
    const earlier = this.state.saved?.[run.goal?.council?.runId ?? run.runId];
    const title = effectivePlanning(run)!.documents.at(-1)!.title;
    let path: string;
    if (earlier && dirname(earlier.path) === folder && unchanged(earlier.path, earlier.sha256)) {
      path = earlier.path;
      writeFileSync(path, text);
    } else path = writeAnswer(folder, `${localDate(run.completedAt)} ${fileTitle(title)}`, text);
    const saved = { ...this.state.saved, [run.runId]: { path, sha256: hash(text) } };
    this.save({ ...this.state, saved: Object.fromEntries(Object.entries(saved).slice(-KEPT_RECORDS)) });
    return path;
  }

  private save(next: Stored): void {
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(this.file + ".new", JSON.stringify(next), { mode: 0o600 });
      renameSync(this.file + ".new", this.file);
    }
    this.state = next;
  }
}
