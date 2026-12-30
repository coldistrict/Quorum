// The app's window keeps nothing on disk, so the unsent brief, the selection
// and the theme are saved by the local service instead.
export interface SavedState {
  goal?: string;
  workspace?: string;
  projectRunId?: string;
  fields?: Record<string, string | boolean>;
  selectedRunId?: string | null;
  theme?: string;
}

/** The composer's choices, apart from those the app holds as state. */
export function readFields(form: HTMLFormElement): Record<string, string | boolean> {
  const fields: Record<string, string | boolean> = {};
  for (const element of Array.from(form.elements) as HTMLInputElement[]) {
    const { name, type } = element;
    if (!name || name === "goal" || name === "workspace" || ["hidden", "submit", "button"].includes(type)) continue;
    if (type === "radio") {
      if (element.checked) fields[name] = element.value;
    } else fields[name] = type === "checkbox" ? element.checked : element.value;
  }
  return fields;
}

/**
 * Puts saved choices back through the same events a person would cause, so the
 * components that own them stay in step. What to start with and the review mode
 * decide which other fields there are, so they go first.
 */
export function applyFields(form: HTMLFormElement, fields: Record<string, string | boolean>): void {
  const choose = (name: string) => {
    const value = fields[name];
    if (typeof value === "string") {
      form.querySelector<HTMLInputElement>(`input[type="radio"][name="${name}"][value="${CSS.escape(value)}"]:not(:checked)`)?.click();
    }
  };
  choose("start");
  choose("planningProfile");
  // A name can only have been typed for a project of its own, which shows its field.
  const project = form.querySelector<HTMLSelectElement>("#recent-project");
  if (project && fields.projectName !== undefined && !project.value) {
    project.value = "fresh";
    project.dispatchEvent(new Event("change", { bubbles: true }));
  }
  // Whatever the person changes before the rest is put back is newer.
  const changed = new Set<string>();
  const note = (event: Event) => changed.add((event.target as HTMLInputElement).name);
  form.addEventListener("input", note);
  setTimeout(() => {
    form.removeEventListener("input", note);
    for (const element of Array.from(form.elements) as HTMLInputElement[]) {
      const value = fields[element.name];
      if (value === undefined || element.type === "hidden" || changed.has(element.name)) continue;
      if (element.type === "radio") {
        if (element.value === value && !element.checked) element.click();
      } else if (element.tagName === "SELECT" && !element.querySelector(`option[value="${CSS.escape(String(value))}"]`)) {
        // The choice is no longer offered, so its default stands.
      } else if (element.type === "checkbox") {
        if (element.checked !== value) element.click();
      } else if (element.value !== value) {
        element.value = String(value);
        element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      }
    }
  }, 0);
}

async function loadSavedState(): Promise<SavedState | null> {
  try {
    const response = await fetch("/api/ui-state", { credentials: "same-origin" });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * Keeps the unsent brief safe. A change is on disk within 300 ms even while
 * the typing goes on, and one save never overtakes another.
 */
export class DraftKeeper {
  state: SavedState = {};
  /** Nothing is saved before the last draft has been read, or it would be lost. */
  loaded = false;
  private unsaved = false;
  private sending = false;
  private again = false;
  private warned = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly send: (state: SavedState) => Promise<Response>,
    private readonly onTooLong: () => void,
  ) {}

  /** Reads the saved draft, without replacing what was typed in the meantime. */
  async restore(): Promise<SavedState | null> {
    const saved = await loadSavedState();
    if (!saved) return null;
    // The theme only has its default so far, which is no choice.
    const typed = Object.fromEntries(Object.entries(this.state).filter(([key, value]) => value && key !== "theme"));
    // A project belongs to its brief, so take the saved pair or neither.
    this.state = typed.workspace || typed.projectRunId
      ? { ...saved, workspace: "", projectRunId: "", ...typed }
      : { ...saved, ...typed };
    this.loaded = true;
    return this.state;
  }

  change(part: SavedState): void {
    Object.assign(this.state, part);
    if (!this.loaded) return;
    this.unsaved = true;
    // Not restarted by the next change, so typing on cannot put it off.
    this.timer ??= setTimeout(() => void this.flush(), 300);
  }

  async flush(): Promise<void> {
    if (!this.unsaved) return;
    if (this.sending) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.unsaved = this.again = false;
    this.sending = true;
    let failed = false;
    try {
      // Choices are kept with an unsent brief or document; without one the defaults return.
      const unsent = this.state.goal?.trim() || String(this.state.fields?.documentText ?? "").trim();
      const response = await this.send(unsent ? this.state : { ...this.state, fields: {} });
      const refused = !response.ok && String((await response.json().catch(() => null))?.error);
      if (refused === "REQUEST_TOO_LARGE" && !this.warned) this.onTooLong();
      if (refused !== "REQUEST_TOO_LARGE") failed = Boolean(refused);
      this.warned = refused === "REQUEST_TOO_LARGE";
    } catch {
      failed = true;
    } finally {
      this.sending = false;
    }
    // The last words of a brief have no next change to bring them along.
    if (failed) {
      this.unsaved = true;
      this.timer ??= setTimeout(() => void this.flush(), 3000);
    }
    else if (this.again) void this.flush();
  }
}
