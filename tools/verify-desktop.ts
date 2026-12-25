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

check("M1 mismatched runtimes block new reviews and keep history readable", async () => {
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
    pins.codex.version = "codex-cli 0.0.0-mismatch";
    pins.claude.bundledCliVersion = "0.0.0";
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
      await app.waitFor(`return document.body.innerText.includes('A compatible app update is needed')`, "the update notice", 60_000);
      const runs = await app.eval<any[]>(page.runs);
      const blocked = runs.find((run) => run.goal.goal === "A new question");
      assert.equal(Object.values(blocked.budgets.provider).reduce((n: number, b: any) => n + b.consumed, 0), 0);
      assert.equal(blocked.billing.codex.blockingPredicate, "codex.pin_drift");
      assert.equal(blocked.billing.claude.blockingPredicate, "claude.pin_drift");
    } finally {
      await app.quit();
    }
  } finally {
    box.remove();
  }
});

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

/** Starts a review and waits until a provider stand-in is working on it. */
async function startReview(app: Driven, box: Sandbox, goal: string) {
  await app.waitFor(page.ready, "the composer");
  await app.eval(page.typeGoal(goal));
  await app.eval(page.submit);
  await until(async () => (await app.state()).active === 1, "the review to be counted");
  await until(() => recorded(box).some(alive) && box.dispatches().length > 0, "a provider stand-in");
  return { helpers: recorded(box), sent: box.dispatches().length };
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
  assert.ok(keys.length <= 8, `${keys.length} calls for 7 stages`);
}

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
    await app.send("quit");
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

export async function finished(app: Driven, goal?: string) {
  await app.waitFor(
    `const runs = await (await fetch('/api/runs')).json();
     return runs.some(r => r.completedAt && ${goal ? `r.goal.goal === ${JSON.stringify(goal)}` : "true"});`,
    "a finished review",
    60_000
  );
  const runs = await app.eval<any[]>(page.runs);
  return runs.find((run) => run.completedAt && (!goal || run.goal.goal === goal));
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
