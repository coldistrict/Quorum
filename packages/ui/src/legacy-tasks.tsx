import { Icon } from "./ui.tsx";

export interface LegacyTaskSummary {
  id: string;
  name: string;
  goal: string;
  status: string | null;
  fileCount: number;
  readOnly: true;
}

export interface LegacyTaskDetail {
  id: string;
  name: string;
  state: Record<string, unknown> | null;
  goal: string;
  notes: Array<{ name: string; content: string }>;
  transcript: string;
  finalPlan: string;
  files: Array<{ path: string; sha256: string; size: number }>;
  readOnly: true;
}

export function LegacyBrowser({
  tasks,
  selected,
  onSelect,
}: {
  tasks: LegacyTaskSummary[];
  selected: LegacyTaskDetail | null;
  onSelect: (id: string) => void;
}) {
  return (
    <section class="card legacy-browser" aria-labelledby="legacy-heading">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Configured root · zero writes</p>
          <h2 id="legacy-heading">Legacy task folders</h2>
        </div>
        <span class="chip chip-muted">{Icon.lock({ size: 12 })} Read-only</span>
      </div>
      {tasks.length ? (
        <div class="legacy-layout">
          <nav aria-label="Legacy tasks">
            <ol class="legacy-list">
              {tasks.map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    class={selected?.id === task.id ? "legacy-item legacy-item-selected" : "legacy-item"}
                    aria-current={selected?.id === task.id ? "true" : undefined}
                    onClick={() => onSelect(task.id)}
                  >
                    <strong>{task.name}</strong>
                    <span>{task.goal}</span>
                    <small>
                      {task.status ?? "status unavailable"} · {task.fileCount} files
                    </small>
                  </button>
                </li>
              ))}
            </ol>
          </nav>
          {selected ? (
            <article class="legacy-detail" aria-labelledby="legacy-detail-heading">
              <p class="eyebrow">Historical task · read-only</p>
              <h3 id="legacy-detail-heading">{selected.name}</h3>
              <h4>Goal</h4>
              <p>{selected.goal}</p>
              <h4>State</h4>
              <pre>{JSON.stringify(selected.state, null, 2)}</pre>
              <h4>Notes</h4>
              {selected.notes.length ? (
                selected.notes.map((note) => (
                  <details key={note.name} class="diag">
                    <summary>{note.name}</summary>
                    <pre>{note.content}</pre>
                  </details>
                ))
              ) : (
                <p class="doc-empty">No legacy notes file was found.</p>
              )}
              <h4>Transcript</h4>
              <pre>{selected.transcript || "No transcript was found."}</pre>
              <h4>Final plan</h4>
              <pre>{selected.finalPlan || "No final plan was found."}</pre>
              <h4>Artifacts and files</h4>
              <ul class="legacy-files">
                {selected.files.map((file) => (
                  <li key={file.path}>
                    <code>{file.path}</code> · {file.size} bytes · <code>{file.sha256}</code>
                  </li>
                ))}
              </ul>
            </article>
          ) : (
            <p class="legacy-placeholder">Select a historical task to inspect its immutable contents.</p>
          )}
        </div>
      ) : (
        <p class="doc-empty">No task folders were found under the configured legacy root.</p>
      )}
    </section>
  );
}
