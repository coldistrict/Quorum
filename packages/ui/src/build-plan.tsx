import { BUILD_APPS, openIssues, type BuildApp, type RunProjection } from "@collab/contracts";
import { Check, Copy, Hammer } from "lucide-preact";
import { useState } from "preact/hooks";
import { describeError } from "./errors.ts";
import { Sheet } from "./sheet.tsx";
import { Icon } from "./ui.tsx";

type Post = (path: string, payload?: unknown) => Promise<Response>;
interface Handed { path: string; prompt: string; opened: boolean; app: BuildApp }

/** Saves the plan where it will be built and opens a coding app on it. The person sends the prompt. */
export function StartBuilding({ run, post }: { run: RunProjection; post: Post }) {
  const [open, setOpen] = useState(false);
  const [app, setApp] = useState<BuildApp>("claude-desktop");
  const [folder, setFolder] = useState(run.goal?.projectContext ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [handed, setHanded] = useState<Handed | null>(null);
  const [copied, setCopied] = useState("");
  const issues = openIssues(run);
  const approved = run.planning?.status === "ready";

  async function ask<T>(path: string, payload: unknown, failure: string): Promise<T | null> {
    setBusy(true);
    setProblem("");
    try {
      const response = await post(path, payload);
      const body = await response.json();
      if (response.ok) return body;
      setProblem(describeError(body.error, failure));
    } catch {
      setProblem(`${failure} Check the connection, then try again.`);
    } finally {
      setBusy(false);
    }
    return null;
  }
  async function choose(): Promise<void> {
    const picked = await ask<{ canceled: boolean; path?: string }>("/api/workspace/pick", { purpose: "build" }, "The folder chooser could not be opened.");
    if (picked?.path) { setFolder(picked.path); setHanded(null); }
  }
  async function start(): Promise<void> {
    setCopied("");
    const result = await ask<Omit<Handed, "app">>(`/api/runs/${encodeURIComponent(run.runId)}/build`, { app, folder }, "The plan could not be saved.");
    if (result) setHanded({ ...result, app });
  }
  return (
    <>
      <button type="button" class="btn btn-sm" onClick={() => setOpen(true)}><Hammer size={14} /> Start building</button>
      <Sheet open={open} onClose={() => setOpen(false)} class="build-sheet" labelledBy="build-title" closeLabel="Close start building"
        heading={<h2 id="build-title">Start building</h2>}>
        {open && <div class="build-body">
          <p>This saves the plan as a file in the folder you choose, then opens a coding app there with a short instruction filled in. Nothing starts until you send it.</p>
          {(!approved || issues.length > 0) && (
            <div class="build-warning">
              <p><strong>{approved ? "Both reviewers approved this plan, but it leaves something open."
                : "Both reviewers have not approved this plan."}</strong></p>
              {issues.length > 0 && <ul>{issues.slice(0, 5).map((issue) => <li key={issue}>{issue}</li>)}</ul>}
              {issues.length > 5 && <p>{issues.length - 5} more {issues.length === 6 ? "is" : "are"} listed in the plan.</p>}
            </div>
          )}
          <fieldset class="build-apps">
            <legend>Build with</legend>
            {(Object.keys(BUILD_APPS) as BuildApp[]).map((id) => (
              <label key={id}>
                <input type="radio" name="buildApp" value={id} checked={id === app} onChange={() => { setApp(id); setHanded(null); }} />
                {BUILD_APPS[id]}
              </label>
            ))}
          </fieldset>
          <div class="build-folder">
            <label>
              Folder
              <input type="text" value={folder} placeholder="/path/to/project"
                onInput={(event) => { setFolder(event.currentTarget.value); setHanded(null); }} />
            </label>
            <button type="button" class="btn" disabled={busy} onClick={() => void choose()}>{Icon.folder({ size: 15 })} Choose folder…</button>
          </div>
          {problem && <p class="field-error" role="alert">{problem}</p>}
          {!handed && <button type="button" class="btn btn-primary" disabled={busy || !folder.trim()} onClick={() => void start()}>
            Save plan and open {BUILD_APPS[app]}
          </button>}
          {handed && (
            <div class="build-done" role="status">
              <p>{Icon.check({ size: 14 })} Plan saved as <code>{handed.path}</code></p>
              <p>{handed.opened
                ? `${BUILD_APPS[handed.app]} should now be open with this instruction filled in. Read it, then press Return to start. If it did not open, copy the instruction and paste it there yourself.`
                : handed.app === "claude-code"
                  ? "Claude Code did not open. It can be opened from here once you have used it in Terminal on this Mac. For now, start it in this folder yourself and paste this instruction."
                  : `${BUILD_APPS[handed.app]} could not be opened. Open it in this folder yourself, then paste this instruction.`}</p>
              <blockquote>{handed.prompt}</blockquote>
              <button type="button" class="btn btn-sm" onClick={async () => {
                try { await navigator.clipboard.writeText(handed.prompt); setCopied("Copied"); } catch { setCopied("Copy failed"); }
              }}>{copied === "Copied" ? <Check size={14} /> : <Copy size={14} />} {copied || "Copy instruction"}</button>
            </div>
          )}
        </div>}
      </Sheet>
    </>
  );
}
