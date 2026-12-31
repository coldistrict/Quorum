/**
 * Verification of the packaged app. Build both copies first:
 *
 *   node --import tsx tools/build-app.ts && node --import tsx tools/build-app.ts --automation
 *   node --import tsx tools/verify-desktop.ts [check-name-filter]
 *
 * Nothing here reaches a provider: runs are simulated, or the runtimes are made
 * to mismatch so they stop before any account is read. The app is sandboxed
 * away from the network, this checkout, Homebrew, sign-ins and the keychain.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import {
  chmodSync, cpSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventStore } from "../packages/kernel/src/index.ts";
import { verifyDatabase } from "../packages/service/src/state.ts";
import { addRun } from "../packages/service/test/state-fixture.ts";
import { launch, page, productRoot, sandbox, standIns, testApp, type Driven, type Sandbox } from "./desktop-driver.ts";
import { installApp, runningFrom } from "./install-app.ts";
import { runningProcesses } from "../packages/service/src/processes.ts";

export type Check = { name: string; run: () => Promise<void> };
const checks: Check[] = [];
const check = (name: string, run: Check["run"]) => checks.push({ name, run });

/** A copy of the test app outside the checkout. */
export function detach(box: Sandbox) {
  const copy = join(box.root, "Quorum.app");
  cpSync(testApp, copy, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  return copy;
}

check("M1 the bundle is signed, self-contained and free of checkout paths", async () => {
  const app = join(productRoot, "dist/Quorum.app");
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const needle = Buffer.from(productRoot);
  let files = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isFile() && info.size < 8_000_000) {
        files++;
        assert.ok(!readFileSync(path).includes(needle), `${path} mentions the checkout`);
      }
    }
  };
  walk(app);
  assert.ok(files > 100);
  // Automation exists only in the test copy.
  const binary = readFileSync(join(app, "Contents/MacOS/Quorum"));
  for (const word of ["close-window", "takeSnapshot"]) assert.ok(!binary.includes(word), word);
});

check("M1 runs outside the checkout with no network, Homebrew or development tools", async () => {
  const box = sandbox();
  const copy = detach(box);
  const profile = join(box.root, "offline.sb");
  writeFileSync(
    profile,
    `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))
(deny file-read* (subpath ${JSON.stringify(productRoot)}) (subpath "/opt/homebrew") (subpath "/usr/local")
  (subpath "/Library/Developer"))
`
  );
  const app = launch(box, {}, copy, ["/usr/bin/sandbox-exec", "-f", profile]);
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Plan a two week reading habit"));
    await app.eval(page.submit);
    const run = await finished(app);
    assert.equal(run.state, "completed_consensus");
    assert.ok(box.dispatches().length >= 6);
    const state = await app.state();
    const processes = execFileSync("/bin/ps", ["-o", "command=", "-p", String(state.servicePID)], { encoding: "utf8" });
    assert.ok(processes.startsWith(join(copy, "Contents/Resources/runtime/node")) || processes.includes("Quorum.app/Contents/Resources/runtime/node"), processes);
    assert.equal(await app.quit(), 0);
    assert.throws(() => process.kill(state.servicePID, 0), "the service outlived the app");
  } finally {
    app.process.kill("SIGKILL");
    box.remove();
  }
});

/** What a new review ends with when the tested versions differ from the installed ones. Sign-ins cannot be read. */
async function withOtherVersions(change: (pins: any) => void, shown: string, verify: (blocked: any) => void) {
  const box = sandbox();
  const copy = detach(box);
  try {
    // First, save a review.
    let app = launch(box, {}, copy);
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("A saved question"));
    await app.eval(page.submit);
    await finished(app);
    await app.quit();

    const pinFile = join(copy, "Contents/Resources/app/pin-manifest.json");
    const pins = JSON.parse(readFileSync(pinFile, "utf8"));
    change(pins);
    writeFileSync(pinFile, JSON.stringify(pins));
    const profile = join(box.root, "signed-out.sb");
    const real = homedir();
    writeFileSync(
      profile,
      `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*") (remote unix-socket))
(deny file-read* (subpath ${JSON.stringify(join(real, ".codex"))}) (subpath ${JSON.stringify(join(real, ".claude"))})
  (subpath ${JSON.stringify(join(real, "Library/Keychains"))}) (subpath "/Library/Keychains"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
`
    );
    app = launch(box, { QUORUM_SIMULATE: "0" }, copy, ["/usr/bin/sandbox-exec", "-f", profile]);
    try {
      await app.waitFor(page.ready, "the composer");
      await app.waitFor(`return document.body.innerText.includes('A saved question')`, "saved history");
      await app.eval(`[...document.querySelectorAll('button')].find(b => /New collaboration/.test(b.textContent))?.click(); return true;`);
      await app.waitFor(page.ready, "the composer");
      await app.eval(page.typeGoal("A new question"));
      await app.eval(page.submit);
      await app.waitFor(shown, "the outcome", 60_000);
      const runs = await app.eval<any[]>(page.runs);
      const blocked = runs.find((run) => run.goal.goal === "A new question");
      assert.equal(Object.values(blocked.budgets.provider).reduce((n: number, b: any) => n + b.consumed, 0), 0);
      verify(blocked.billing);
    } finally {
      await app.quit();
    }
  } finally {
    box.remove();
  }
}

check("M1 mismatched runtimes block new reviews and keep history readable", () => withOtherVersions((pins) => {
  pins.codex.version = "codex-cli 0.0.1";
  pins.codex.combinedSchemaCanonicalSha256 = "0".repeat(64);
  pins.claude.bundledCliVersion = "0.0.0";
}, `return document.body.innerText.includes('A compatible app update is needed')`, ({ codex, claude }) => {
  assert.equal(codex.blockingPredicate, "codex.pin_drift");
  assert.equal(claude.blockingPredicate, "claude.pin_drift");
}));

// The sign-in is asked for only after the version was accepted.
check("M1 a newer Codex with the same interface is accepted", () => withOtherVersions((pins) => {
  pins.codex.version = "codex-cli 0.0.1";
}, `return document.body.innerText.includes('codex account authentication required')`, ({ codex }) => {
  assert.equal(codex?.blockingPredicate, undefined);
}));

check("M2 the window stays on the app's own origin and refuses popups", async () => {
  const box = sandbox();
  const app = launch(box);
  try {
    await app.waitFor(page.ready, "the composer");
    const { url } = await app.state();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    // The one-time credential is gone from the address.
    assert.equal(await app.eval(`return location.hash`), "");
    assert.equal(await app.eval(`return window.open('http://example.com') === null`), true);
    const port = Number(new URL(url).port);
    for (const target of ["http://example.com/", `http://localhost:${port}/`, "data:text/html,left"]) {
      await app.eval(`location.assign(${JSON.stringify(target)}); return true`).catch(() => {});
      await new Promise((done) => setTimeout(done, 500));
      assert.equal(await app.eval(`return location.origin`), url, target);
    }
    assert.equal(
      await app.eval(`try { await fetch('http://example.com/'); return 'sent' } catch { return 'refused' }`),
      "refused"
    );
    assert.equal(await app.eval(`return document.cookie`), "");
    assert.equal(await app.eval(`return document.querySelector('h1').textContent`), "Quorum");
    // A link in an answer is offered to the browser, both kinds, and only after asking.
    for (const target of ["_blank", "_self"]) {
      await app.eval(`const a = Object.assign(document.createElement('a'), {href:'https://example.com/page', target:'${target}', textContent:'link'});
        document.body.append(a); a.click(); a.remove(); return true`);
      await until(async () => (await sheetText(app)).includes("Open this link in your browser?"), `the ${target} link question`, 5_000);
      await app.send("press", { button: "Cancel" });
      await until(async () => !(await sheetText(app)).includes("example.com"), "the question to close", 5_000);
      assert.equal(await app.eval(`return location.origin`), url);
    }
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M2 an expired session is replaced and the refused Start is not replayed", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SESSION_MS: "8000" });
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Sent after expiry"));
    await new Promise((done) => setTimeout(done, 8500));
    await app.eval(page.submit);
    await app.waitFor(`return document.body.innerText.includes('It has been renewed')`, "the renewal notice");
    await new Promise((done) => setTimeout(done, 700));
    assert.equal(box.dispatches().length, 0);
    assert.equal(await app.eval(`return document.querySelector('textarea[name="goal"]').value`), "Sent after expiry");
    assert.equal((await app.eval<any[]>(page.runs)).length, 0);
    // The person resends, once, with the new session.
    await app.eval(page.submit);
    await finished(app, "Sent after expiry");
    assert.equal((await app.eval<any[]>(page.runs)).length, 1);
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M2 sign-in runs outside the page, after consent, and can be cancelled", async () => {
  const box = sandbox();
  const record = join(box.root, "login.env");
  const program = join(box.root, "provider");
  writeFileSync(program, `#!/bin/sh\necho "$@" >> ${record}\nenv >> ${record}\nif [ -f ${record}.slow ]; then exec /bin/sleep 30; fi\n`);
  chmodSync(program, 0o755);
  const app = launch(box, { QUORUM_LOGIN_PROGRAM: program, ANTHROPIC_API_KEY: "test-key-not-real", OPENAI_API_KEY: "test-key-not-real" });
  const sheet = () => app.send<{ open: boolean; text: string[]; buttons: string[] }>("sheet");
  const until = async (wanted: string) => {
    for (let i = 0; i < 100; i++) {
      const now = await sheet();
      if (now.text.some((line) => line.includes(wanted))) return now;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("No dialog saying " + wanted);
  };
  try {
    await app.waitFor(page.ready, "the composer");
    await app.send("signin", { provider: "claude" });
    const consent = await until("Sign in to Claude?");
    assert.ok(consent.buttons.includes("Cancel"));
    assert.ok(!existsSync(record), "ran before consent");
    assert.equal(await app.send("press", { button: "Continue" }), true);
    await until("reports it is signed in");
    const written = readFileSync(record, "utf8");
    assert.match(written, /^auth login --claudeai$/m);
    assert.ok(!written.includes("test-key-not-real"), "an API key reached the sign-in");
    await app.send("press", { button: "OK" });

    // Left to itself, Gemini's program replaces its own file with a version that is not accepted.
    writeFileSync(record, "");
    await new Promise((done) => setTimeout(done, 500));
    await app.send("signin", { provider: "gemini" });
    await until("Sign in to Gemini?");
    await app.send("press", { button: "Continue" });
    await until("Gemini reports it is signed in");
    assert.match(readFileSync(record, "utf8"), /^login$[^]*^AGY_CLI_DISABLE_AUTO_UPDATE=true$/m);
    await app.send("press", { button: "OK" });

    writeFileSync(record + ".slow", "");
    await new Promise((done) => setTimeout(done, 500));
    await app.send("signin", { provider: "codex" });
    await until("Sign in to Codex?");
    await app.send("press", { button: "Continue" });
    await until("in your browser");
    await app.send("press", { button: "Cancel Sign-In" });
    for (let i = 0; i < 50 && (await sheet()).open; i++) await new Promise((done) => setTimeout(done, 100));
    assert.equal((await sheet()).open, false);
    await new Promise((done) => setTimeout(done, 300));
    assert.throws(() => execFileSync("/usr/bin/pgrep", ["-f", "/bin/sleep 30"]), "the cancelled sign-in kept running");
  } finally {
    await app.quit();
    box.remove();
  }
});

/** A stand-in for Duet's folder, holding one saved review in the old schema. */
function duetFixture() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "quorum-state-test-")));
  const file = join(folder, "collab.sqlite");
  const store = new EventStore(file);
  addRun(store, "run_from_duet");
  store.close();
  const db = new DatabaseSync(file);
  db.exec("UPDATE schema_meta SET value='1' WHERE key='version'");
  db.close();
  mkdirSync(join(folder, "documents"));
  writeFileSync(join(folder, "documents", "kept.md"), "kept");
  return { folder, file, remove: () => rmSync(folder, { recursive: true, force: true }) };
}

type Sheet = { open: boolean; text: string[]; buttons: string[] };
async function dialog(app: Driven, wanted: string) {
  for (let i = 0; i < 150; i++) {
    const now = await app.send<Sheet>("sheet");
    if (now.open && now.text.some((line) => line.includes(wanted))) return now;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("No dialog saying " + wanted);
}
const showsSavedReview = `return document.body.innerText.includes('Saved question run_from_duet')`;

check("M3 Duet history is adopted only after consent, backed up, upgraded and remembered", async () => {
  const box = sandbox();
  const duet = duetFixture();
  const env = { QUORUM_STATE_DIR: undefined, QUORUM_DUET_DIR: duet.folder };
  const started: Driven[] = [];
  try {
    let app = launch(box, env);
    started.push(app);
    const consent = await dialog(app, "Open your Duet history in Quorum?");
    assert.deepEqual(consent.buttons.sort(), ["Back Up and Open", "Quit", "Start Empty"]);
    assert.ok(consent.text.some((line) => line.includes(duet.folder)));
    assert.equal(verifyDatabase(duet.file).version, 1, "changed before consent");
    assert.ok(!existsSync(join(box.support, "backups")));
    await app.send("press", { button: "Back Up and Open" });
    await app.waitFor(showsSavedReview, "the saved review");
    await app.quit();
    assert.equal(verifyDatabase(duet.file).version, 2);
    const [key] = readdirSync(join(box.support, "backups"));
    const [stamp] = readdirSync(join(box.support, "backups", key!));
    const backup = join(box.support, "backups", key!, stamp!);
    assert.equal(verifyDatabase(join(backup, "collab.sqlite")).version, 1);
    assert.equal(readFileSync(join(backup, "files/documents/kept.md"), "utf8"), "kept");

    app = launch(box, env);
    started.push(app);
    await app.waitFor(showsSavedReview, "the saved review again");
    assert.equal((await app.send<Sheet>("sheet")).open, false);
    await app.quit();
    assert.equal(readdirSync(join(box.support, "backups", key!)).length, 1);
  } finally {
    for (const left of started) left.process.kill("SIGKILL");
    duet.remove();
    box.remove();
  }
});

check("M3 a running Duet is left alone and empty storage is offered", async () => {
  const box = sandbox();
  const duet = duetFixture();
  const env = { QUORUM_STATE_DIR: undefined, QUORUM_DUET_DIR: duet.folder };
  const db = new DatabaseSync(duet.file);
  db.exec("UPDATE schema_meta SET value='2' WHERE key='version'");
  db.close();
  const older = spawn(
    process.execPath,
    ["--import", "tsx", join(productRoot, "packages/service/test/state-holder.ts"), "legacy", duet.folder, box.support],
    { stdio: ["ignore", "pipe", "inherit"], cwd: productRoot }
  );
  let app: Driven | undefined;
  try {
    await new Promise((done) => older.stdout.once("data", done));
    const before = readFileSync(duet.file);
    app = launch(box, env);
    await dialog(app, "Open your Duet history");
    await app.send("press", { button: "Back Up and Open" });
    const blocked = await dialog(app, "Quorum could not open your history");
    assert.ok(blocked.text.some((line) => line.includes("probably Duet")), blocked.text.join(" | "));
    assert.deepEqual(blocked.buttons.sort(), ["Quit", "Retry", "Use Empty History"]);
    assert.equal(older.exitCode, null, "Duet was stopped");
    assert.deepEqual(readFileSync(duet.file), before);
    await app.send("press", { button: "Use Empty History" });
    await app.waitFor(page.ready, "the composer");
    assert.equal((await app.eval<any[]>(page.runs)).length, 0);
    await app.quit();

    older.kill("SIGKILL");
    await new Promise((done) => older.once("exit", done));
    app = launch(box, env);
    await app.waitFor(showsSavedReview, "the history after Duet quit");
    await app.quit();
  } finally {
    older.kill("SIGKILL");
    app?.process.kill("SIGKILL");
    duet.remove();
    box.remove();
  }
});

check("M3 Start Empty leaves Duet's history untouched", async () => {
  const box = sandbox();
  const duet = duetFixture();
  const env = { QUORUM_STATE_DIR: undefined, QUORUM_DUET_DIR: duet.folder };
  try {
    const before = readFileSync(duet.file);
    const app = launch(box, env);
    await dialog(app, "Open your Duet history");
    await app.send("press", { button: "Start Empty" });
    await app.waitFor(page.ready, "the composer");
    assert.equal((await app.eval<any[]>(page.runs)).length, 0);
    await app.quit();
    assert.deepEqual(readFileSync(duet.file), before);
    assert.deepEqual(readdirSync(duet.folder).sort(), ["collab.sqlite", "documents"]);
  } finally {
    duet.remove();
    box.remove();
  }
});

check("M3 a second copy finds the history taken and brings the first forward", async () => {
  const box = sandbox();
  const first = launch(box);
  let second: Driven | undefined;
  try {
    await first.waitFor(page.ready, "the composer");
    await first.send("close-window");
    assert.equal((await first.state()).windowVisible, false);
    second = launch(box);
    const blocked = await dialog(second, "Quorum could not open your history");
    assert.ok(blocked.text.some((line) => line.includes("already using")), blocked.text.join(" | "));
    for (let i = 0; i < 50 && !(await first.state()).windowVisible; i++) await new Promise((done) => setTimeout(done, 100));
    assert.equal((await first.state()).windowVisible, true);
    await second.send("press", { button: "Quit" });
    assert.equal(await second.exited, 0);
  } finally {
    second?.process.kill("SIGKILL");
    await first.quit();
    box.remove();
  }
});

const field = (name: string) => `document.querySelector('[name="${name}"]')`;

check("M4 familiar defaults, and an unsent brief that survives a restart", async () => {
  const box = sandbox();
  let app = launch(box);
  try {
    await app.waitFor(page.ready, "the composer");
    const defaults = await app.eval(`return [
      document.querySelector('[name="planningProfile"]:checked').value,
      ${field("codexModel")}.value, ${field("claudeModel")}.selectedOptions[0].textContent,
      ${field("codexEffort")}.value, ${field("claudeEffort")}.value,
      Boolean(${field("advisorEnabled")}) ]`);
    assert.deepEqual(defaults, ["standard", "default", "Opus 5.6", "high", "high", false]);
    await app.eval(`document.querySelector('[name="planningProfile"][value="deep"]').click(); return true`);
    const deep = await app.waitFor(`return ${field("autoCouncil")} && document.querySelector('.automatic-council').innerText`, "Deep options");
    assert.match(deep, /Starting shares the brief, constraints, conditions, clarifications and agreed text with Google/);
    assert.equal(await app.eval(`return ${field("councilEffort")}.value + ${field("autoCouncil")}.checked`), "hightrue");

    await app.eval(page.typeGoal("An unfinished thought"));
    await app.eval(`const s = ${field("claudeEffort")}; s.value = 'xhigh'; s.dispatchEvent(new Event('change', {bubbles:true}));
      ${field("autoCouncil")}.click();
      [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Dark').click(); return true`);
    await new Promise((done) => setTimeout(done, 900));
    await app.quit();

    app = launch(box);
    await app.waitFor(`return document.querySelector('textarea[name="goal"]')?.value === 'An unfinished thought'`, "the saved brief");
    await app.waitFor(`return ${field("claudeEffort")}?.value === 'xhigh'`, "the saved effort");
    assert.equal(await app.eval(`return document.querySelector('[name="planningProfile"]:checked').value`), "deep");
    assert.equal(await app.eval(`return ${field("autoCouncil")}.checked`), false);
    assert.equal(await app.eval(`return document.documentElement.dataset.theme`), "dark");
    assert.equal(box.dispatches().length, 0, "restoring a draft sent something");

    await app.eval(page.submit);
    await finished(app, "An unfinished thought");
    await new Promise((done) => setTimeout(done, 900));
    await app.quit();
    app = launch(box);
    await app.waitFor(`return document.body.innerText.includes('An unfinished thought')`, "history");
    assert.equal(await app.eval(`return document.documentElement.dataset.theme`), "dark");
    assert.equal(await app.eval(`return [...document.querySelectorAll('textarea[name="goal"]')].map(t => t.value).join('')`), "");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M4 a document of one's own is reviewed, and its plan is saved where it will be built", async () => {
  const box = sandbox();
  const app = launch(box);
  const type = (name: string, value: string) => `const box = document.querySelector(${JSON.stringify(name)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value').set.call(box, ${JSON.stringify(value)});
    box.dispatchEvent(new Event('input', { bubbles: true })); return true;`;
  const press = (label: string) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(label)})).click(); return true;`;
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(`document.querySelector('[name="start"][value="document"]').click(); return true`);
    await app.waitFor(`return Boolean(${field("documentText")})`, "the document field");
    await app.eval(type('[name="documentText"]', "# Garden plan\n\nDig the beds in March."));
    await app.eval(page.submit);
    const run = await finished(app);
    assert.equal(run.goal.document.text, "# Garden plan\n\nDig the beds in March.");
    assert.equal(box.dispatches().length, 2, "a document without objections takes two calls");
    await app.waitFor(`return [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Start building')`, "Start building");
    await app.eval(press("Start building"));
    const project = join(box.root, "garden project");
    mkdirSync(project);
    await app.waitFor(`return Boolean(document.querySelector('.build-folder input'))`, "the folder field");
    await app.eval(type(".build-folder input", project));
    await app.waitFor(`return [...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Save plan and open') && !b.disabled)`, "the save button");
    await app.eval(press("Save plan and open"));
    await app.waitFor(`return document.body.innerText.includes('Plan saved as')`, "the saved plan");
    assert.deepEqual(readdirSync(project), ["Plan - Garden plan.md"]);
    assert.match(readFileSync(join(project, "Plan - Garden plan.md"), "utf8"), /^# Garden plan\n\nDig the beds in March\./);
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M4 a second review waits its turn and Cancel answers at once", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "3000" });
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("The long one"));
    await app.eval(page.submit);
    await app.waitFor(`return document.querySelector('.run-header')?.innerText.includes('The long one')`, "the first review");
    for (let i = 0; i < 50 && (await app.state()).badge !== "1"; i++) await new Promise((done) => setTimeout(done, 100));
    assert.equal((await app.state()).badge, "1");
    await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
    await app.waitFor(`return Boolean(document.querySelector('.composer-dialog[open] textarea[name="goal"]'))`, "a new brief");
    await app.eval(`const box = document.querySelector('.composer-dialog[open] textarea[name="goal"]');
      box.value = 'The waiting one'; box.dispatchEvent(new Event('input', {bubbles:true})); return true`);
    await app.eval(`document.querySelector('.composer-dialog[open] form').requestSubmit(); return true`);
    await app.waitFor(`return document.querySelector('.run-header')?.innerText.includes('Waiting its turn')`, "the queued label");
    assert.equal(box.dispatches().filter((c) => c.runId && c.at).map((c) => c.runId).filter((v, i, all) => all.indexOf(v) === i).length, 1);
    const shown = await app.eval<{ label: string; ms: number }>(`
      const button = [...document.querySelectorAll('.run-header button')].find(b => b.textContent.includes('Cancel'));
      const start = performance.now();
      button.click();
      for (;;) {
        const text = document.querySelector('.run-header')?.innerText ?? '';
        const label = text.match(/Cancell\\w+/)?.[0];
        if (label || performance.now() - start > 3000) return { label: label ?? text, ms: performance.now() - start };
        await new Promise(next => setTimeout(next, 10));
      }`);
    assert.ok(shown.ms < 1000, `feedback took ${shown.ms} ms`);
    await app.waitFor(`return document.querySelector('.run-header')?.innerText.includes('Cancelled')`, "cancellation");
  } finally {
    await app.quit();
    box.remove();
  }
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(test: () => boolean | Promise<boolean>, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
    await pause(100);
  }
}
/** Provider stand-ins the service has on record, as process ids. */
function recorded(box: Sandbox): number[] {
  const folder = join(box.support, "processes");
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => (JSON.parse(readFileSync(join(folder, name), "utf8")) as { processes: Array<{ pid: number }> }).processes)
    .map((entry) => entry.pid);
}
const sheetText = async (app: Driven) => JSON.stringify(await app.send("sheet"));
const slow = { QUORUM_SIMULATE_DELAY_MS: "2500", ...standIns() };

/** Provider stand-ins the service has started, whether or not it noted them yet. */
function startedBy(service: number): number[] {
  return [...runningProcesses().values()].filter((p) => p.parent === service && p.program.endsWith("/runtime/node")).map((p) => p.pid);
}

/** Starts a review and waits until every provider stand-in at work is on record. */
async function startReview(app: Driven, box: Sandbox, goal: string) {
  await app.waitFor(page.ready, "the composer");
  await app.eval(page.typeGoal(goal));
  await app.eval(page.submit);
  await until(async () => (await app.state()).active === 1, "the review to be counted");
  const { servicePID } = await app.state();
  let helpers: number[] = [];
  await until(() => {
    // Two can start at once, and each takes a moment to be written down.
    helpers = startedBy(servicePID);
    const known = recorded(box);
    return helpers.length > 0 && helpers.every((pid) => known.includes(pid)) && box.dispatches().length >= helpers.length;
  }, "the provider stand-ins");
  return { helpers, sent: box.dispatches().length };
}
/** After an interruption: nothing sent on reopening, nothing left behind. */
async function assertQuiet(app: Driven, box: Sandbox, goal: string, helpers: number[], sent: number) {
  await app.waitFor(`return document.body.innerText.includes(${JSON.stringify(goal)}) &&
    document.body.innerText.includes('Resume saved planning work')`, "the saved review");
  await pause(3_000);
  assert.equal(box.dispatches().length, sent, "something was sent again without being asked");
  assert.deepEqual(helpers.filter(alive), [], "a provider stand-in survived");
}
async function resume(app: Driven, box: Sandbox, goal: string) {
  await app.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Retry collaboration').click(); return true`);
  await finished(app, goal);
  const keys = box.dispatches().map((call) => call.role + " " + call.key);
  assert.equal(new Set(keys).size, 7);
  // Codex and Claude work on a stage at the same time, so one crash can lose the
  // answers of two calls. Both are asked again; nothing already saved is.
  assert.ok(keys.length <= 9, `${keys.length} calls for 7 stages`);
}

check("M6 the packaged Deep composer and service agree on Council deadlines", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "50" });
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Check Council timing"));
    await app.eval(`document.querySelector('[name=planningProfile][value=deep]').click(); return true`);
    await app.waitFor(`return document.querySelector('[name=autoCouncil]')?.checked &&
      document.querySelector('#automatic-summary')?.textContent.includes('15 minutes per call')`, "the Council limits");
    await app.eval(page.submit);
    await app.waitFor(`return (await (await fetch('/api/runs')).json()).some(r => r.council && r.completedAt)`,
      "the final check", 60_000);
    const runs = await app.eval<import("@collab/contracts").RunProjection[]>(page.runs);
    const child = runs.find(r => r.council)!;
    assert.equal(child.state, "completed_consensus");
    assert.equal(child.goal?.council?.version, 2);
    assert.deepEqual(child.council!.attempts.map(a => a.deadline - a.started),
      [15, 6, 6, 6, 6, 6, 15].map(minutes => minutes * 60_000));
    assert.deepEqual(box.dispatches().filter(call => call.role === "gemini").map(call => call.key),
      ["critique", "final"]);
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 a review started from the composer has Codex and Claude work at the same time", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "1500" });
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Both at once"));
    // The real button, so that what the composer sends is part of the check.
    await app.eval(`const start = document.querySelector('textarea[name="goal"]').form.querySelector('button[type="submit"]');
      if (start.disabled) throw new Error('Start is disabled');
      start.click(); return true`);
    await app.waitFor(`return document.querySelectorAll('.participant-now').length === 2`, "both providers shown at work");
    await finished(app, "Both at once");
    const { degraded } = await app.eval<{ degraded: boolean }>(`return (await fetch('/api/system')).json()`);
    const calls = box.dispatches().filter((call) => call.key);
    const alone = calls.filter((call) => !call.during.length).map((call) => call.key);
    const beside = calls.filter((call) => call.during.length).map((call) => [call.key, ...call.during]);
    const seen = JSON.stringify({ degraded, alone, beside });
    assert.equal(calls.length, 7, seen);
    // Drafts, critiques and final reviews are pairs. The combined draft has one author.
    assert.equal(beside.length, 3, "each pair overlaps, unless this Mac is short of memory: " + seen);
    for (const pair of beside) {
      assert.equal(pair.length, 2, seen);
      const stage = (key: string) => key.replace(/codex|claude/, "*");
      assert.equal(stage(pair[0]), stage(pair[1]), "only calls of one stage may overlap: " + seen);
    }
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 quitting during a review asks; keep running finishes it in the background", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "900" });
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Keep going"));
    await app.eval(page.submit);
    await until(async () => (await app.state()).active === 1, "the review to be counted");
    await app.send("quit");
    await until(async () => (await sheetText(app)).includes("A review is still running"), "the question");
    await app.send("press", { button: "Keep Running" });
    await until(async () => !(await app.state()).windowVisible, "the window to close");
    await until(async () => (await app.state()).active === 0, "the review to finish", 40_000);
    await app.send("reopen");
    await finished(app, "Keep going");
    assert.equal(box.dispatches().length, 7);
    // Waking the Mac refreshes the page and sends nothing.
    await app.send("system", { notice: "wake" });
    await pause(1_500);
    assert.equal(box.dispatches().length, 7);
    await app.send("quit");
    assert.equal(await app.exited, 0, "an idle app quits without asking");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 stop and quit ends every provider process, and nothing repeats on reopening", async () => {
  const box = sandbox();
  let app = launch(box, slow);
  try {
    const { helpers, sent } = await startReview(app, box, "Stop me");
    await app.send("quit");
    await until(async () => (await sheetText(app)).includes("Stop and Quit"), "the question");
    const asked = Date.now();
    await app.send("press", { button: "Stop and Quit" });
    await app.exited;
    assert.ok(Date.now() - asked < 25_000, "providers took too long to stop");
    await until(() => !helpers.some(alive), "the stand-ins to end", 5_000);

    app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "200" });
    await assertQuiet(app, box, "Stop me", helpers, sent);
    await resume(app, box, "Stop me");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 logging out stops the review without asking", async () => {
  const box = sandbox();
  const app = launch(box, slow);
  try {
    const { helpers } = await startReview(app, box, "Shutting down");
    await app.send("system", { notice: "power-off" });
    // As macOS asks: an event that gives its reason.
    await app.send("quit", { event: "log-out" });
    const code = await Promise.race([app.exited, pause(25_000).then(() => "still running")]);
    assert.equal(code, 0);
    await until(() => !helpers.some(alive), "the stand-ins to end", 5_000);
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 a crashed service is restarted once and cleans up before anything else", async () => {
  const box = sandbox();
  const app = launch(box, slow);
  try {
    const { helpers, sent } = await startReview(app, box, "Service crash");
    const first = (await app.state()).servicePID;
    process.kill(first, "SIGKILL");
    await until(async () => (await sheetText(app)).includes("stopped and was restarted"), "the notice");
    await app.send("press", { button: "OK" });
    assert.notEqual((await app.state()).servicePID, first);
    await assertQuiet(app, box, "Service crash", helpers, sent);
    await resume(app, box, "Service crash");
    // A second crash straight after waits for the person.
    process.kill((await app.state()).servicePID, "SIGKILL");
    await until(async () => (await sheetText(app)).includes("service stopped"), "the second notice");
    await pause(2_000);
    assert.equal((await app.state()).servicePID, 0);
    await app.send("press", { button: "Retry" });
    await finished(app, "Service crash");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 a force-quit app leaves no processes and repeats nothing", async () => {
  const box = sandbox();
  let app = launch(box, slow);
  try {
    const { helpers, sent } = await startReview(app, box, "Force quit");
    const service = (await app.state()).servicePID;
    app.process.kill("SIGKILL");
    await app.exited;
    await until(() => !alive(service) && !helpers.some(alive), "the service and stand-ins to end", 30_000);
    app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "200" });
    await assertQuiet(app, box, "Force quit", helpers, sent);
    await resume(app, box, "Force quit");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M5 app and service both killed: the next launch clears what was left", async () => {
  const box = sandbox();
  let app = launch(box, slow);
  try {
    const { helpers, sent } = await startReview(app, box, "Power cut");
    const service = (await app.state()).servicePID;
    // The service first, so it cannot tidy up.
    process.kill(service, "SIGKILL");
    app.process.kill("SIGKILL");
    await app.exited;
    assert.ok(helpers.some(alive), "expected an orphan for the next launch to clear");
    app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "200" });
    await assertQuiet(app, box, "Power cut", helpers, sent);
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 a log-out that was called off leaves the quit question in place", async () => {
  const box = sandbox();
  const app = launch(box, slow);
  try {
    const { helpers } = await startReview(app, box, "Still here");
    // Another app refused, so the session goes on. Nothing says so.
    await app.send("system", { notice: "power-off" });
    await app.send("quit");
    await until(async () => (await sheetText(app)).includes("A review is still running"), "the question", 5_000);
    // An event with no reason, moments after the notice, is still the log-out.
    // It does not wait for an answer to the question that is open.
    await app.send("system", { notice: "power-off" });
    await app.send("quit", { event: "plain" });
    assert.equal(await Promise.race([app.exited, pause(25_000).then(() => "still running")]), 0);
    await until(() => !helpers.some(alive), "the stand-ins to end", 5_000);
  } finally {
    await app.quit();
    box.remove();
  }
});

const logs = (box: Sandbox) => readdirSync(join(box.support, "logs")).sort();

check("M6 writing to a service that has just died is survived, and the log of it is kept", async () => {
  const box = sandbox();
  let app = launch(box);
  try {
    await app.waitFor(page.ready, "the composer");
    const first = (await app.state()).servicePID;
    assert.equal(await app.send("crash-service"), true);
    await until(async () => (await sheetText(app)).includes("stopped and was restarted"), "the notice");
    await app.send("press", { button: "OK" });
    await app.waitFor(page.ready, "the composer again");
    assert.notEqual((await app.state()).servicePID, first);
    // The restarted service has a log of its own beside it.
    const kept = join(box.support, "logs/service.1.log");
    const evidence = /The service ended unexpectedly \(signal 9\)\. Quorum build [0-9a-f]{10}/;
    assert.match(readFileSync(kept, "utf8"), evidence);
    assert.equal(lstatSync(kept).mode & 0o777, 0o600);
    await app.quit();

    // Ordinary launches write nothing, so they do not push it out.
    for (let i = 0; i < 2; i++) {
      app = launch(box);
      await app.waitFor(page.ready, "the composer");
      assert.equal(await app.quit(), 0);
    }
    assert.match(readFileSync(kept, "utf8"), evidence);
    assert.deepEqual(logs(box), ["service.1.log", "service.log"]);

    // Logs with something in them are kept up to a number and a size.
    const folder = join(box.support, "logs");
    for (let i = 2; i <= 5; i++) writeFileSync(join(folder, `service.${i}.log`), "older " + i);
    writeFileSync(join(folder, "service.log"), "start\n" + "x".repeat(6 * 1024 * 1024) + "\nthe end\n");
    app = launch(box);
    await app.waitFor(page.ready, "the composer");
    await app.quit();
    assert.deepEqual(logs(box), [1, 2, 3, 4, 5].map((i) => `service.${i}.log`).concat("service.log"));
    assert.equal(lstatSync(kept).size, 1024 * 1024);
    assert.ok(readFileSync(kept, "utf8").endsWith("the end\n"));
    assert.match(readFileSync(join(folder, "service.2.log"), "utf8"), evidence);
    assert.equal(readFileSync(join(folder, "service.5.log"), "utf8"), "older 4");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 a chosen history or Gemini program is used at once, or offered after the review", async () => {
  const box = sandbox();
  const other = duetFixture();
  const app = launch(box, { QUORUM_STATE_DIR: undefined, QUORUM_SIMULATE_DELAY_MS: "300" });
  const settings = () => JSON.parse(readFileSync(join(box.support, "settings.json"), "utf8"));
  const choose = async (path: string) => {
    await app.send("choose-history", { path });
    await dialog(app, "Use this history?");
    await app.send("press", { button: "Use This Folder" });
  };
  try {
    await app.waitFor(page.ready, "the composer");
    const first = (await app.state()).servicePID;
    await choose(other.folder);
    await dialog(app, "Quorum now uses the history you chose");
    await app.send("press", { button: "OK" });
    await app.waitFor(showsSavedReview, "the chosen history");
    const second = (await app.state()).servicePID;
    assert.ok(!alive(first) && second !== first, "the service was not replaced");

    // During a review the choice is saved, nothing is interrupted, and the
    // person decides afterwards.
    await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
    await app.waitFor(`return Boolean(document.querySelector('.composer-dialog[open] [name="goal"]'))`, "a new brief");
    await app.eval(`const box = document.querySelector('.composer-dialog[open] [name="goal"]');
      box.value = 'Not to be interrupted'; box.dispatchEvent(new Event('input', {bubbles:true})); box.form.requestSubmit(); return true`);
    await until(async () => (await app.state()).active === 1, "the review to be counted");
    await app.send("choose-gemini", { path: "/bin/echo" });
    await dialog(app, "Saved for when the review has finished");
    assert.equal(settings().antigravityPath, "/bin/echo");
    await app.send("press", { button: "OK" });
    await dialog(app, "No review is running now. Switch?");
    assert.equal((await app.state()).servicePID, second, "the review was interrupted");
    const run = await finished(app, "Not to be interrupted");
    assert.equal(run.state, "completed_consensus");
    await app.send("press", { button: "Switch Now" });
    await until(async () => ![0, second].includes((await app.state()).servicePID), "the new service");
    await app.waitFor(showsSavedReview, "the same history");

    // A folder that will not open leaves a way back.
    const unknown = join(box.root, "unknown");
    mkdirSync(unknown);
    const db = new DatabaseSync(join(unknown, "collab.sqlite"));
    db.exec("CREATE TABLE something_else (id)");
    db.close();
    await choose(unknown);
    const blocked = await dialog(app, "Quorum could not open your history");
    assert.deepEqual(blocked.buttons.sort(), ["Quit", "Retry", "Use Empty History", "Use Previous History"]);
    await app.send("press", { button: "Use Previous History" });
    await app.waitFor(showsSavedReview, "the previous history");
    assert.equal(settings().historyPath, other.folder);
    assert.equal(settings().antigravityPath, "/bin/echo", "an unrelated choice was undone");
  } finally {
    await app.quit();
    other.remove();
    box.remove();
  }
});

check("M6 someone away from the window hears once that a review needs them, finished or stopped", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "300" });
  const news = async () => (await app.state()).notices.filter((notice) => notice.headline);
  const start = async (goal: string) => {
    await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
    await app.waitFor(`return Boolean(document.querySelector('.composer-dialog[open] [name="goal"], .composer [name="goal"]'))`, "a brief");
    await app.eval(`const box = document.querySelector('.composer-dialog[open] [name="goal"]') ?? document.querySelector('[name="goal"]');
      box.value = ${JSON.stringify(goal)}; box.dispatchEvent(new Event('input', {bubbles:true})); return true`);
    await app.waitFor(`const box = document.querySelector('.composer-dialog[open] [name="goal"]') ?? document.querySelector('[name="goal"]');
      return !box.form.querySelector('[type="submit"]').disabled`, "Start");
    await app.eval(`const box = document.querySelector('.composer-dialog[open] [name="goal"]') ?? document.querySelector('[name="goal"]');
      box.form.requestSubmit(); return true`);
    await until(async () => (await app.state()).active === 1, "the review to be counted");
  };
  const idOf = async (goal: string) => (await app.eval<any[]>(page.runs)).find((run) => run.goal.goal === goal).runId;
  try {
    await app.waitFor(page.ready, "the composer");
    // Permission is not asked for at launch, only once there is something to say.
    assert.deepEqual((await app.state()).notices.filter((notice) => notice.asked), []);
    const expected = [
      ["Plan the garden", "Review finished"],
      ["Ask me first: which tone", "Review needs your input"],
      ["Fail this: on purpose", "Review stopped"]
    ] as const;
    for (const [goal, headline] of expected) {
      await start(goal);
      await app.send("close-window");
      const before = (await news()).length;
      await until(async () => (await news()).length > before, headline);
      await pause(500);
      const heard = await news();
      assert.equal(heard.length, before + 1, "said more than once");
      assert.deepEqual(heard.at(-1), { headline, title: goal, runId: await idOf(goal) });
      await app.send("reopen");
    }
    assert.equal((await app.state()).notices.filter((notice) => notice.asked).length, 1);

    // Clicking a notice opens the window and asks the page for that review. A page
    // that does not take the event is loaded again with the review in its address.
    const shows = (goal: string) => `return document.querySelector('.run-header')?.innerText.includes(${JSON.stringify(goal)})`;
    await app.waitFor(shows("Fail this"), "the latest review");
    const wanted = await idOf("Plan the garden");
    await app.eval(`window.sameOne = true; addEventListener('quorum-open-run', (event) => {
      window.askedFor = event.detail.runId; event.preventDefault(); }, { capture: true, once: true }); return true`);
    await app.send("close-window");
    await app.send("notice", { runId: wanted });
    await until(async () => (await app.state()).windowVisible, "the window");
    await pause(1_000);
    assert.deepEqual(await app.eval(`return [window.sameOne, window.askedFor]`), [true, wanted], "the page took the event, so it stays");
    await app.eval(`addEventListener('quorum-open-run', (event) => event.stopImmediatePropagation(), { capture: true }); return true`);
    await app.send("close-window");
    await app.send("notice", { runId: wanted });
    await app.waitFor(`return performance.getEntriesByType('navigation')[0].name.includes("/?run=" + ${JSON.stringify(wanted)})
      && document.querySelector('.run-header') !== null`, "the page to be loaded on that review");
    assert.equal((await app.state()).windowVisible, true);

    // Nothing is announced to someone already looking.
    if ((await app.state()).windowInFront) {
      const before = (await news()).length;
      await start("Watched");
      await finished(app, "Watched");
      await pause(500);
      if ((await app.state()).windowInFront) assert.equal((await news()).length, before);
    }
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 the page comes back when WebKit ends its process, and asks before trying for ever", async () => {
  const box = sandbox();
  const app = launch(box);
  try {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal("Saved before"));
    await app.eval(page.submit);
    await finished(app, "Saved before");
    for (let i = 0; i < 3; i++) {
      const { page: pid } = (await app.state()).processes;
      assert.ok(pid > 1, "WebKit did not say which process shows the page");
      process.kill(pid, "SIGKILL");
      await until(async () => ![0, pid].includes((await app.state()).processes.page), "another process");
      await app.waitFor(`return document.body.innerText.includes('Saved before')`, "the history");
    }
    process.kill((await app.state()).processes.page, "SIGKILL");
    await until(async () => (await sheetText(app)).includes("This window stopped working"), "the question");
    await app.send("press", { button: "Reload" });
    await app.waitFor(`return document.body.innerText.includes('Saved before')`, "the history");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 closing a full-screen window leaves no empty Space behind", async () => {
  const box = sandbox();
  const app = launch(box);
  try {
    await app.waitFor(page.ready, "the composer");
    await app.send("full-screen");
    await until(async () => (await app.state()).fullScreen, "full screen");
    await pause(1_500);
    await app.send("close-window");
    await until(async () => !(await app.state()).windowVisible, "the window to close");
    assert.equal((await app.state()).fullScreen, false, "closed while still in full screen");
    await app.send("reopen");
    await until(async () => (await app.state()).windowVisible, "the window to open again");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 menus offer only what can be done, and the usual Mac commands", async () => {
  const box = sandbox();
  const app = launch(box);
  const enabled = async (item: string) => {
    const found = await app.send<{ enabled: boolean } | null>("menu", { item, look: true });
    assert.ok(found, item + " is missing");
    return found.enabled;
  };
  try {
    await app.waitFor(page.ready, "the composer");
    assert.equal(await enabled("File/Export Markdown"), false, "nothing is open to export");
    for (const item of ["File/New Collaboration", "Edit/Search History", "Help/How Quorum Works"]) assert.equal(await enabled(item), true, item);
    for (const item of ["Quorum/Services", "Window/Bring All to Front", "Edit/Paste and Match Style"]) await enabled(item);
    await app.eval(page.typeGoal("Something to export"));
    await app.eval(page.submit);
    await finished(app, "Something to export");
    await until(() => enabled("File/Export Markdown"), "Export to become available", 5_000);
    assert.equal(await enabled("Quorum/Choose History Folder…"), true);
    await app.send("signin", { provider: "claude" });
    await dialog(app, "Sign in to Claude?");
    assert.equal(await enabled("Quorum/Choose History Folder…"), false, "a second dialog would wait unseen");
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 an open dialog does not stop Quorum from quitting", async () => {
  const box = sandbox();
  // Stands in for a sign-in command that waits for the browser.
  const record = join(box.root, "signing-in");
  const program = join(box.root, "login.sh");
  writeFileSync(program, `#!/bin/sh\necho $$ > "${record}"\nexec /bin/sleep 600\n`, { mode: 0o755 });
  for (const event of [undefined, "log-out"]) {
    rmSync(record, { force: true });
    const app = launch(box, { QUORUM_LOGIN_PROGRAM: program });
    try {
      await app.waitFor(page.ready, "the composer");
      await app.send("signin", { provider: "claude" });
      await dialog(app, "Sign in to Claude?");
      await app.send("press", { button: "Continue" });
      await dialog(app, "Finish signing in to Claude");
      await until(() => existsSync(record) && readFileSync(record, "utf8").trim() !== "", "the sign-in command");
      const signingIn = Number(readFileSync(record, "utf8"));
      await app.send("quit", { event });
      assert.equal(await Promise.race([app.exited, pause(10_000).then(() => "still running")]), 0);
      await until(() => !alive(signingIn), "the sign-in command to end", 5_000);
    } finally {
      app.process.kill("SIGKILL");
    }
  }
  box.remove();
});

check("M6 installing replaces a closed app and refuses a running one", async () => {
  const box = sandbox();
  const target = join(box.root, "Applications", "Quorum.app");
  const commit = (app: string) =>
    execFileSync("/usr/bin/plutil", ["-extract", "QuorumCommit", "raw", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  let app: Driven | undefined;
  try {
    assert.match(commit(testApp), /^[0-9a-f]{10}(\+changes)?$/);
    installApp(testApp, target);
    app = launch(box, {}, target);
    await app.waitFor(page.ready, "the composer");
    const { servicePID } = await app.state();
    const before = lstatSync(target).ino;
    assert.throws(() => installApp(testApp, target), /is running \(process .*\)\. Quit Quorum, then install again/);
    assert.equal(lstatSync(target).ino, before);
    assert.ok(alive(servicePID));
    // Even the service on its own, which is still using the files.
    assert.deepEqual(runningFrom(target).includes(servicePID), true);
    await app.quit();
    await until(() => !runningFrom(target).length, "every process to end", 5_000);
    installApp(testApp, target);
    assert.notEqual(lstatSync(target).ino, before);
    assert.deepEqual(readdirSync(join(box.root, "Applications")), ["Quorum.app"]);
    // A copy that does not verify never reaches the target.
    const broken = join(box.root, "broken.app");
    cpSync(testApp, broken, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    writeFileSync(join(broken, "Contents/Resources/app/package.json"), "changed");
    const kept = lstatSync(target).ino;
    assert.throws(() => installApp(broken, target));
    assert.equal(lstatSync(target).ino, kept);
    assert.deepEqual(readdirSync(join(box.root, "Applications")), ["Quorum.app"]);
  } finally {
    app?.process.kill("SIGKILL");
    box.remove();
  }
});

/** Whether macOS lists this app among the reasons not to sleep when idle. */
function keepsAwake(app: Driven): boolean {
  return execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" }).split("\n")
    .some((line) => line.includes(`pid ${app.process.pid}(`) && /PreventUserIdleSystemSleep|PreventSystemSleep|NoIdleSleep/.test(line));
}

check("M6 the Mac stays awake for a review that is working, and for nothing else", async () => {
  const box = sandbox();
  // Loaded into the service: reports a shortage of memory while the file exists.
  const low = join(box.root, "low-memory");
  const preload = join(box.root, "low-memory.mjs");
  writeFileSync(preload, `
    import child from "node:child_process";
    import { existsSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { promisify } from "node:util";
    const real = child.execFile, run = promisify(real);
    child.execFile = (...input) => real(...input);
    child.execFile[promisify.custom] = async (program, ...rest) => program === "/usr/bin/memory_pressure" && existsSync(${JSON.stringify(low)})
      ? { stdout: "System-wide memory free percentage: 5%", stderr: "" } : run(program, ...rest);
    syncBuiltinESMExports();
  `);
  const env = { QUORUM_SERVICE_PRELOAD: preload, QUORUM_SIMULATE_DELAY_MS: "1500" };
  // Memory is read every five seconds. The review must not be over by then.
  let app = launch(box, { ...env, QUORUM_SIMULATE_DELAY_MS: "3500" });
  const begin = async (goal: string) => {
    await app.waitFor(page.ready, "the composer");
    await app.eval(page.typeGoal(goal));
    await app.eval(page.submit);
    await until(() => keepsAwake(app), "the Mac to be kept awake", 10_000);
  };
  try {
    await app.waitFor(page.ready, "the composer");
    assert.equal(keepsAwake(app), false, "nothing is running yet");
    await begin("Held for memory");
    writeFileSync(low, "");
    await until(() => !keepsAwake(app), "a held review to let the Mac sleep");
    assert.equal((await app.state()).active, 1, "it still counts, and continues by itself");
    assert.ok((await app.eval<any[]>(page.runs))[0].waitingForMemory);
    assert.equal(await app.quit(), 0);
    rmSync(low);

    // At its end, when it asks something, and when the service is lost.
    for (const [goal, end] of [["Runs to its end", "finished"], ["Ask me first: anything", "asked"], ["Cut short", "killed"]] as const) {
      const fresh = sandbox();
      app = launch(fresh, env);
      try {
        await begin(goal);
        if (end === "killed") process.kill((await app.state()).servicePID, "SIGKILL");
        await until(() => !keepsAwake(app), `the Mac to be released: ${end}`);
        await until(async () => (await app.state()).active === 0, "the count", 2_000);
      } finally {
        await app.quit();
        fresh.remove();
      }
    }
  } finally {
    await app.quit();
    box.remove();
  }
});

check("M6 the test copy ends with the test that drives it", async () => {
  const box = sandbox();
  const app = launch(box, slow);
  try {
    const { helpers } = await startReview(app, box, "Abandoned");
    const { servicePID } = await app.state();
    // Nobody reads its answers any more, then nobody is there at all.
    app.process.stdout!.destroy();
    app.process.stdin!.write(JSON.stringify({ id: 0, cmd: "state" }) + "\n");
    await pause(500);
    app.process.stdin!.end();
    const ended = await Promise.race([
      new Promise((done) => app.process.once("exit", (code, signal) => done([code, signal]))),
      pause(25_000).then(() => "still running")
    ]);
    assert.deepEqual(ended, [0, null]);
    await until(() => !alive(servicePID) && !helpers.some(alive), "the service and stand-ins to end", 5_000);
  } finally {
    app.process.kill("SIGKILL");
    box.remove();
  }
});

/** Processor seconds used so far by each process. */
function processorTime(pids: Record<string, number>): Record<string, number> {
  const table = execFileSync("/bin/ps", ["-o", "pid=,time=", "-p", Object.values(pids).join(",")], { encoding: "utf8" });
  const used = new Map(table.trim().split("\n").map((line) => {
    const [pid, time] = line.trim().split(/\s+/) as [string, string];
    return [Number(pid), time.split(/[:-]/).reduce((total, part) => total * 60 + Number(part), 0)] as const;
  }));
  return Object.fromEntries(Object.entries(pids).map(([name, pid]) => {
    assert.ok(used.has(pid), `the ${name} process (${pid}) ended during the measurement`);
    return [name, used.get(pid)!];
  }));
}

check("M6 an open window with nothing running costs almost nothing", async () => {
  const box = sandbox();
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "50" });
  const showing = (goal: string, state: string) => app.waitFor(
    `const run = (await (await fetch('/api/runs')).json()).find(r => r.goal.goal === ${JSON.stringify(goal)});
     return Boolean(run && ${state}) && document.querySelector('.run-header')?.innerText.includes(${JSON.stringify(goal.slice(0, 12))})`, goal);
  // WebKit draws nothing on a display that is asleep, which would prove nothing.
  const display = spawn("/usr/bin/caffeinate", ["-du", "-t", "180"], { stdio: "ignore" });
  /** Something endless costs as much in every period, a passing disturbance does not. */
  const measure = async (what: string) => {
    // Let the page settle: saving the draft, fading in, collecting garbage.
    await pause(6_000);
    let least = await period(what);
    for (let i = 1; i < 3 && least.total > 2; i++) {
      const next = await period(what);
      if (next.total < least.total) least = next;
    }
    return least;
  };
  const period = async (what: string) => {
    const { processes, servicePID, windowUncovered, active } = await app.state();
    assert.equal(active, 0);
    assert.ok(windowUncovered, "the window must be on screen: WebKit draws nothing it can hide. Is the display asleep?");
    const pids = { app: app.process.pid!, service: servicePID, ...processes };
    assert.ok(Object.values(pids).every((pid) => pid > 1), "some process is unaccounted for: " + JSON.stringify(pids));
    const [before, began] = [processorTime(pids), performance.now()];
    await pause(10_000);
    const [after, seconds] = [processorTime(pids), (performance.now() - began) / 1000];
    const percent = Object.fromEntries(Object.keys(pids).map((name) => [name, Math.round(((after[name]! - before[name]!) / seconds) * 1000) / 10]));
    const total = Object.values(percent).reduce((sum, value) => sum + value, 0);
    process.stdout.write(`     ${what}: ${total.toFixed(1)}% of a core ${JSON.stringify(percent)}\n`);
    return { what, total, percent };
  };
  try {
    await app.waitFor(page.ready, "the composer");
    await app.send("float");
    await app.eval(page.typeGoal("A finished review"));
    await app.eval(page.submit);
    await showing("A finished review", "run.completedAt");
    const results = [await measure("a finished review")];
    await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
    await app.waitFor(`return Boolean(document.querySelector('.composer-dialog[open] [name="goal"]'))`, "a new brief");
    await app.eval(`const box = document.querySelector('.composer-dialog[open] [name="goal"]');
      box.value = 'Ask me first: about length'; box.dispatchEvent(new Event('input', {bubbles:true})); box.form.requestSubmit(); return true`);
    await showing("Ask me first: about length", "run.actions.length");
    results.push(await measure("a review waiting for an answer"));
    const busy = results.filter((result) => result.total > 2);
    assert.deepEqual(busy, [], "an idle window should use under 2% of one core in all");
  } finally {
    display.kill();
    await app.quit();
    box.remove();
  }
});

export async function finished(app: Driven, goal?: string) {
  await app.waitFor(
    `const runs = await (await fetch('/api/runs')).json();
     return runs.some(r => r.completedAt && ${goal ? `r.goal.goal === ${JSON.stringify(goal)}` : "true"});`,
    "a finished review",
    60_000
  );
  const runs = await app.eval<any[]>(page.runs);
  const { runId } = runs.find((run) => run.completedAt && (!goal || run.goal.goal === goal));
  return app.eval<any>(`return await (await fetch('/api/runs/${runId}')).json()`);
}

export async function runChecks(all: Check[], filters: string[]) {
  const wanted = all.filter((c) => !filters.length || filters.some((f) => c.name.includes(f)));
  let failed = 0;
  for (const { name, run } of wanted) {
    const began = Date.now();
    try {
      await run();
      process.stdout.write(`ok   ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)\n`);
    } catch (error) {
      failed++;
      process.stdout.write(`FAIL ${name}\n${error instanceof Error ? error.stack : error}\n`);
    }
  }
  process.stdout.write(`${wanted.length - failed} of ${wanted.length} packaged checks passed\n`);
  return failed;
}

process.exit(await runChecks(checks, process.argv.slice(2)));
