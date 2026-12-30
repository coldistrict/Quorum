import { Icon } from "./ui.tsx";
import { appName } from "./desktop.ts";

/** Off until a folder is chosen. */
export function SaveFolder({ folder, busy, onChoose, onStop }: {
  folder: string | undefined;
  busy: boolean;
  onChoose: () => void;
  onStop: () => void;
}) {
  return (
    <div class="save-folder settings-wide" role="group" aria-labelledby="save-folder-title">
      <strong id="save-folder-title">Save finished answers to a folder</strong>
      {folder && <p class="save-folder-path">{Icon.folder({ size: 14 })} <span>{folder}</span></p>}
      <div class="save-folder-row">
        <button type="button" class="btn btn-sm" disabled={busy} onClick={onChoose}>{folder ? "Change folder…" : "Choose folder…"}</button>
        {folder && <button type="button" class="btn btn-sm" disabled={busy} onClick={onStop}>Stop saving</button>}
      </div>
      <small>
        {folder
          ? `${appName} puts a Markdown copy of every answer here when its review finishes.`
          : "Off. Once you choose a folder, every answer is also saved there as a Markdown file."}
        {" "}It applies to every review. If the folder syncs with iCloud, Dropbox or a similar service, that service gets a copy too.
      </small>
    </div>
  );
}
