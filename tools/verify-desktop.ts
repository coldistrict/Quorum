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
import { cpSync, constants, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
