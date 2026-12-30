import type { RunProjection } from "@collab/contracts";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { appName, desktop } from "./desktop.ts";
import { DuetMark, ProjectHistory } from "./projects.tsx";
import { useStable } from "./render.tsx";
import type { Theme } from "./theme.ts";
import { Icon } from "./ui.tsx";

function ThemeToggle({ theme, onChange }: { theme: Theme; onChange: (theme: Theme) => void }) {
  const options: Array<{ value: Theme; label: string; icon: ComponentChildren }> = [
    { value: "system", label: "System", icon: Icon.monitor({ size: 14 }) },
    { value: "light", label: "Light", icon: Icon.sun({ size: 14 }) },
    { value: "dark", label: "Dark", icon: Icon.moon({ size: 14 }) },
  ];
  return (
    <div class="segmented" role="group" aria-label="Theme">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          class={theme === option.value ? "segmented-on" : undefined}
          aria-pressed={theme === option.value}
          onClick={() => onChange(option.value)}
          title={`${option.label} theme`}
        >
          {option.icon}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

export function Sidebar({
  runs,
  selectedId,
  onSelect,
  onNew,
  hideNew,
  theme,
  onTheme,
}: {
  runs: RunProjection[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  hideNew: boolean;
  theme: Theme;
  onTheme: (theme: Theme) => void;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const choose = useStable((id: string) => { onSelect(id); setHistoryOpen(false); });
  return (
    <aside class="sidebar">
      <div class="sidebar-top">
        <div class="brand">
          <DuetMark />
          <div class="brand-text">
            <h1>{appName}</h1>
            <p>Codex + Claude + Gemini</p>
          </div>
        </div>
        {hideNew ? null : (
          <button type="button" class="btn btn-primary new-run-button" onClick={onNew}>
            {Icon.plus({ size: 16 })} New collaboration
          </button>
        )}
      </div>
      <button type="button" class="history-toggle" aria-expanded={historyOpen} aria-controls="collaboration-history" onClick={() => setHistoryOpen(!historyOpen)}>
        <span>Collaborations <span class="count">{runs.length}</span></span>
        {Icon.chevron({ size: 16 })}
      </button>
      <nav id="collaboration-history" class={`run-list${historyOpen ? " run-list-open" : ""}`} aria-labelledby="run-list-heading">
        <ProjectHistory runs={runs} selectedId={selectedId} onSelect={choose} />
      </nav>
      <div class="sidebar-foot">
        <ThemeToggle theme={theme} onChange={onTheme} />
        {!desktop && <span class="local-badge" title="The service listens on 127.0.0.1 only and never writes to your sources.">
          <span class="local-dot" aria-hidden="true" /> Local workspace
        </span>}
      </div>
    </aside>
  );
}
