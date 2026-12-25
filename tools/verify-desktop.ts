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
import { launch, page, productRoot, sandbox, testApp, type Driven, type Sandbox } from "./desktop-driver.ts";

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
