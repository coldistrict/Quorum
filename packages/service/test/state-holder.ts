// Subprocess fixture for ownership tests. It only ever touches temporary folders.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EventStore } from "@collab/kernel";
import { claimLauncher } from "../src/launcher.ts";
import { DATABASE, claimState, openDatabase } from "../src/state.ts";
import { addRun } from "./state-fixture.ts";

const [mode, root, support] = process.argv.slice(2) as [string, string, string];
if (!root.includes("quorum-state-test-")) throw new Error("Temporary fixture required");
const say = (line: string) => process.stdout.write(line + "\n");
const hold = () => setInterval(() => {}, 1000);

try {
  if (mode === "quorum") {
    const claim = (await claimState({ root, support, kind: "desktop", reopen: () => say("reopen") }))!;
    await openDatabase(claim);
    say("held");
    hold();
  } else if (mode === "legacy" || mode === "legacy-open") {
    // Duet from before the guard: a socket only when started from Finder.
    if (mode === "legacy-open" && !(await claimLauncher(root, () => say("reopen")))) {
      say("reused");
      process.exit(0);
    }
    new EventStore(join(root, DATABASE));
    say("held");
    hold();
  } else if (mode === "legacy-die") {
    // Committed data left only in the journal, as after a crash.
    addRun(new EventStore(join(root, DATABASE)), "run_journal");
    process.kill(process.pid, "SIGKILL");
  } else if (mode === "migrate-die") {
    const claim = (await claimState({ root, support, kind: "desktop" }))!;
    await openDatabase(claim, { beforeCommit: () => process.kill(process.pid, "SIGKILL") });
  }
} catch (error) {
  const code = (error as { code?: string }).code;
  say("blocked " + (code && !code.startsWith("ERR_") ? code : (error as Error).message));
  process.exit(3);
}
if (!existsSync(root)) throw new Error("fixture vanished");
