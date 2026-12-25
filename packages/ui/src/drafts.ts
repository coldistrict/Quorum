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
 * components that own them stay in step. Choosing a review mode reveals more
 * fields, so it goes first.
 */
export function applyFields(form: HTMLFormElement, fields: Record<string, string | boolean>): void {
  const profile = fields.planningProfile;
  if (typeof profile === "string") {
    form.querySelector<HTMLInputElement>(`input[name="planningProfile"][value="${CSS.escape(profile)}"]`)?.click();
  }
  setTimeout(() => {
    for (const element of Array.from(form.elements) as HTMLInputElement[]) {
      const value = fields[element.name];
      if (value === undefined || element.name === "planningProfile" || element.type === "hidden") continue;
      if (element.type === "checkbox") {
        if (element.checked !== value) element.click();
      } else if (element.value !== value) {
        element.value = String(value);
        element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      }
    }
  }, 0);
}

export async function loadSavedState(): Promise<SavedState> {
  try {
    const response = await fetch("/api/ui-state", { credentials: "same-origin" });
    return response.ok ? await response.json() : {};
  } catch {
    return {};
  }
}
