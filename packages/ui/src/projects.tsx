import type { RunProjection } from "@collab/contracts";
import { useMemo, useRef, useState } from "preact/hooks";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Files,
  Folder,
  FolderOpen,
  Inbox,
  History,
  Search,
  X,
} from "lucide-preact";
import { memo, useStable } from "./render.tsx";
import { planningStages } from "./stages.ts";
import { PROVIDER_NAME, RelativeTime, firstLine, runStatus } from "./ui.tsx";

export function projectLabel(path: string) {
  return path.split("/").filter(Boolean).at(-1) || "/";
}
export function projectName(run: RunProjection) {
  const goal = run.goal;
  if (goal?.projectName) return goal.projectName;
  if (goal?.projectContext || !run.planning)
    return projectLabel(goal?.projectContext || goal?.workspace || "/");
  return run.planning.documents.at(-1)?.title || firstLine(goal?.goal ?? "").slice(0, 56) || "Saved project";
}

/**
 * Briefs often begin alike, or with small talk. Once a review is over its
 * answer says best what it was about; until then the brief does.
 */
export function taskTitle(run: RunProjection): string {
  const answer = (run.completedAt || run.council) && run.planning?.documents.at(-1)?.title;
  return answer || firstLine(run.goal?.goal ?? "") || run.runId;
}

const spaced = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * A brief keeps its line breaks, but the search box cannot hold them. Typing
 * turns a break into a space, while some pastes drop it, so accept both.
 */
function searchable(value: string | undefined | null | false): string[] {
  if (!value) return [];
  const plain = spaced(value);
  return /[\r\n]/.test(value) ? [plain, value.replace(/[\r\n]+/g, "").toLowerCase()] : [plain];
}
export function matchesSearch(value: string | undefined | null | false, search: string): boolean {
  const query = spaced(search);
  return searchable(value).some((text) => text.includes(query));
}

// Briefs can be long. A saved review never changes in place, so its text is
// prepared once rather than for every review on every key.
const searchTexts = new WeakMap<RunProjection, string[]>();
function searchText(run: RunProjection): string[] {
  let texts = searchTexts.get(run);
  if (!texts) {
    texts = [
      projectName(run),
      run.council && "Council Gemini critique",
      hasGeminiSession(run) && "Antigravity",
      run.council?.packets.critique?.model,
      run.council?.packets.final?.model,
      run.goal?.goal,
      run.goal?.workspace,
      run.planning?.documents.at(-1)?.title,
    ].flatMap(searchable);
    searchTexts.set(run, texts);
  }
  return texts;
}

export function byProject(runs: RunProjection[]) {
  const groups = new Map<string, RunProjection[]>();
  for (const run of runs) {
    const key = run.goal?.workspace || run.runId;
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function DuetMark() {
  return (
    <svg class="duet-mark" viewBox="0 0 48 44" fill="none" aria-hidden="true">
      {Array.from({ length: 5 }, (_, i) => (
        <ellipse
          key={i}
          stroke="currentColor"
          stroke-width="2.65"
          cx={15 + i * 4.5}
          cy="22"
          rx="10"
          ry="18"
          transform={`rotate(${26 - i * 13} ${15 + i * 4.5} 22)`}
        />
      ))}
    </svg>
  );
}

function hasGeminiSession(run: RunProjection) {
  return run.council?.attempts.some((attempt) => attempt.role === "gemini");
}

/** Who is working on what, such as "Codex · Combined draft". */
function workingLabel(run: RunProjection): string | undefined {
  if (!run.planning || run.council) return undefined;
  const [first, second] = planningStages(run).running;
  return first && `${second ? "Both" : PROVIDER_NAME[first.role]} · ${first.stage}`;
}

const Task = memo(function Task({ run, selected, gemini, onSelect }: {
  run: RunProjection;
  selected: boolean;
  /** Shown under "Gemini history", where the critique matters more than the task. */
  gemini: boolean;
  onSelect: (id: string) => void;
}) {
  const status = runStatus(run);
  return (
    <li>
      <button
        type="button"
        class={selected ? "run-item run-item-selected" : "run-item"}
        aria-current={selected ? "true" : undefined}
        title={run.goal?.goal}
        onClick={() => onSelect(run.runId)}
      >
        <span class="run-item-body">
          {gemini && <span class="gemini-history-label">
            {run.council?.attempts.some(a => a.stage === "final") ? "Critique & final check" : "Critique"}
            {" · "}{new Date(run.goal!.createdAt).toLocaleDateString()}
          </span>}
          <span class="run-item-goal">
            {taskTitle(run)}
          </span>
          {run.council && <small class="run-item-council">
            {!gemini && "Council · "}
            v{run.planning!.documents[0]!.number}{run.goal?.completionEvidence.length ? " · Requirements met" : ""}
          </small>}
          <span class="run-item-meta">
            <span class={`run-item-status tone-${status.tone}`}>
              {run.actions.length > 0 && !run.waitingForMemory ? (
                <CircleHelp size={12} />
              ) : (
                <span class="status-dot" aria-hidden="true" />
              )}
              <span class="run-item-label">{status.tone === "working" ? workingLabel(run) ?? status.label : status.label}</span>
            </span>
            <RelativeTime at={run.goal?.createdAt} />
          </span>
        </span>
      </button>
    </li>
  );
});

const Project = memo(function Project({ id, runs, open, selectedId, gemini, onToggle, onSelect }: {
  id: string;
  runs: RunProjection[];
  open: boolean;
  selectedId: string | null;
  gemini: boolean;
  onToggle: (id: string, open: boolean) => void;
  onSelect: (id: string) => void;
}) {
  const name = projectName(runs[0]!);
  return (
    <div class="project-group">
      <button
        type="button"
        class="project-row"
        aria-label={`Toggle project ${name.replace(/[.!?]$/, "")}`}
        title={id}
        aria-expanded={open}
        onClick={() => onToggle(id, !open)}
      >
        {open ? <FolderOpen size={17} /> : <Folder size={17} />}
        <span>{name}</span>
        {runs.length > 1 && <small>{runs.length}</small>}
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && (
        <ol>
          {runs.map((run) => (
            <Task key={run.runId} run={run} selected={run.runId === selectedId} gemini={gemini} onSelect={onSelect} />
          ))}
        </ol>
      )}
    </div>
  );
});

/** Up and Down step through the listed tasks, as in other Mac sidebars. */
function moveBetweenTasks(event: KeyboardEvent) {
  if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.metaKey || event.altKey) return;
  const list = event.currentTarget as HTMLElement;
  const tasks = [...list.querySelectorAll<HTMLButtonElement>(".run-item")];
  const at = tasks.indexOf(event.target as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  tasks[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
}

export function ProjectHistory({
  runs,
  selectedId,
  onSelect,
}: {
  runs: RunProjection[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "attention" | "gemini">("all");
  const inbox = filter === "attention";
  const gemini = filter === "gemini";
  const geminiReviews = runs.filter(hasGeminiSession).length;
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const attention = (run:RunProjection) => !run.waitingForMemory &&
    (run.actions.length > 0 || Boolean(run.council && run.state === "waiting_user"));
  const needsInput = runs.filter(attention).length;
  const toggle = useStable((id: string, open: boolean) => {
    const updated = new Set(collapsed);
    if (open) updated.delete(id);
    else updated.add(id);
    setCollapsed(updated);
    setSearch("");
  });
  const lastGroups = useRef<RunProjection[][]>([]);
  const groups = useMemo(() => {
    const query = spaced(search);
    const found = byProject(
      runs.filter(
        (run) =>
          (!inbox || attention(run)) && (!gemini || hasGeminiSession(run)) &&
          (!query || searchText(run).some((text) => text.includes(query))),
      ),
    );
    // A project whose reviews are all unchanged keeps its list, and so its rows.
    const known = new Map(lastGroups.current.map((group) => [group[0]!.runId, group]));
    return lastGroups.current = found.map((group) => {
      const before = known.get(group[0]!.runId);
      return before?.length === group.length && group.every((run, i) => run === before[i]) ? before : group;
    });
  }, [runs, search, inbox, gemini]);
  return (
    <>
      <div class="history-controls">
        <div class="search-box">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search projects and tasks"
            placeholder="Search"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && search) {
                event.preventDefault();
                setSearch("");
              } else if (event.key === "ArrowDown" || event.key === "Enter") {
                const first = event.currentTarget.closest("nav")?.querySelector<HTMLButtonElement>(".run-item");
                if (!first) return;
                event.preventDefault();
                if (event.key === "Enter") first.click();
                else first.focus();
              }
            }}
          />
          {search && (
            <button type="button" aria-label="Clear search" onClick={() => setSearch("")}>
              <X size={15} />
            </button>
          )}
        </div>
        <button type="button" class="inbox-link" aria-pressed={inbox} onClick={() => setFilter(inbox ? "all" : "attention")}>
          <Inbox size={17} /> Needs attention {needsInput > 0 && <span>{needsInput}</span>}
        </button>
        {(geminiReviews > 0 || gemini) && (
          <button type="button" class="inbox-link" aria-pressed={gemini}
            title="Show Antigravity reviews by project"
            onClick={() => setFilter(gemini ? "all" : "gemini")}>
            <History size={17} /> Gemini history <span>{geminiReviews}</span>
          </button>
        )}
      </div>
      <h2 id="run-list-heading">
        {inbox ? "Needs attention" : gemini ? "By project" : "Projects"} <span>{groups.length}</span>
      </h2>
      <div class="project-groups" onKeyDown={moveBetweenTasks}>
        {groups.length === 0 && (
          <div class="no-projects">
            {inbox ? <Check size={23} /> : <Files size={24} />}
            <strong>
              {search ? "No matching tasks" : inbox ? "You're all caught up" : "No projects yet"}
            </strong>
            <p>
              {search || inbox
                ? "Try another search or view all projects."
                : "Start a collaboration to save your first project here."}
            </p>
            {(search || inbox) && (
              <button
                class="btn btn-sm"
                type="button"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                }}
              >
                Show all projects
              </button>
            )}
          </div>
        )}
        {groups.map((group) => {
          const id = group[0]!.goal?.workspace || group[0]!.runId;
          return (
            <Project key={id} id={id} runs={group} open={!collapsed.has(id) || Boolean(search.trim())}
              selectedId={group.some((run) => run.runId === selectedId) ? selectedId : null}
              gemini={gemini} onToggle={toggle} onSelect={onSelect} />
          );
        })}
      </div>
    </>
  );
}
