/**
 * Measurements of the packaged app on this Mac, with simulated providers and
 * throwaway folders. Build the test copy first:
 *
 *   node --import tsx tools/build-app.ts --automation
 *   node --import tsx tools/measure-desktop.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { createCollabServer } from "../packages/service/src/server.ts";
import { runningProcesses } from "../packages/service/src/processes.ts";
import { simulatedCritic, simulatedPort } from "../packages/service/src/simulate.ts";
import { launch, page, productRoot, sandbox, standIns, type Driven, type Sandbox } from "./desktop-driver.ts";

const TASKS = 100;
const LAUNCHES = 20;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.ceil((p / 100) * values.length) - 1]!;

async function seed(box: Sandbox) {
  mkdirSync(box.state, { recursive: true });
  const log = join(box.root, "seed.jsonl");
  const server = createCollabServer({
    stateFile: join(box.state, "collab.sqlite"),
    desktop: true,
    planningOnly: true,
    critic: simulatedCritic({ log, delayMs: 0 }),
    planning: { codexBinary: "/unused", portFactory: () => simulatedPort({ log, delayMs: 0 }) }
  });
  const background = "Constraints, history and acceptance notes for this task. ".repeat(40);
  for (let n = 1; n <= TASKS; n++) {
    const workspace = join(box.root, "projects", "project-" + (n % 8));
    mkdirSync(workspace, { recursive: true });
    const id = server.coordinator.createRun({
      goal: `Task number ${String(n).padStart(3, "0")}: plan the next step. ${background}`,
      workspace,
      planningModels: { codex: { model: "a", effort: "high" }, claude: { model: "b", effort: "high" } }
    });
    while (!server.store.projection(id).completedAt) await pause(2);
  }
  await server.close();
}

const searchable = `const box = document.querySelector('input[type="search"]');
  return Boolean(box) && document.querySelectorAll('.run-item').length === ${TASKS}`;

async function coldLaunches(box: Sandbox) {
  const times: number[] = [];
  let first = 0;
  // One extra launch first: it backs up and adopts the seeded history.
  for (let i = 0; i <= LAUNCHES; i++) {
    const started = performance.now();
    const app = launch(box);
    try {
      await app.waitFor(searchable, "history", 60_000);
      await app.eval(`const box = document.querySelector('input[type="search"]'); box.value = 'Task number 057';
        box.dispatchEvent(new Event('input', { bubbles: true })); return true`);
      await app.waitFor(`return document.querySelectorAll('.run-item').length === 1`, "a search result");
      const taken = performance.now() - started;
      if (i === 0) first = taken;
      else times.push(taken);
    } finally {
      await app.quit();
    }
  }
  const ms = (value: number) => Math.round(value);
  return {
    tasks: TASKS,
    launches: LAUNCHES,
    firstLaunchWithBackupMs: ms(first),
    medianMs: ms(percentile(times, 50)),
    p95Ms: ms(percentile(times, 95)),
    maxMs: ms(Math.max(...times)),
    targetMs: 5000
  };
}

/** WebKit's helper processes are not children of the app, so note which are new. */
const webkitProcesses = () =>
  [...runningProcesses().values()].filter((p) => /com\.apple\.WebKit\./.test(p.program)).map((p) => p.pid);

function tree(root: number, others: number[]): number[] {
  const all = [...runningProcesses().values()];
  const found = new Set([root, ...others]);
  for (let added = true; added;) {
    added = false;
    for (const p of all) if (found.has(p.parent) && !found.has(p.pid) && !/\/ps$/.test(p.program)) (found.add(p.pid), (added = true));
  }
  return [...found];
}

function resident(pids: number[]): number {
  try {
    const out = execFileSync("/bin/ps", ["-o", "rss=", "-p", pids.join(",")], { encoding: "utf8" });
    return out.split("\n").reduce((sum, line) => sum + (Number(line) || 0), 0) * 1024;
  } catch {
    return 0;
  }
}

const pressure = () =>
  Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8" }));
const MiB = (bytes: number) => Math.round(bytes / 1024 / 1024);

async function workload(box: Sandbox) {
  const before = new Set(webkitProcesses());
  const app = launch(box, { QUORUM_SIMULATE_DELAY_MS: "2000", ...standIns() });
  const samples: Array<{ bytes: number; processes: number; level: number; working: boolean }> = [];
  let sampling = true;
  try {
    await app.waitFor(searchable, "history", 60_000);
    const views = webkitProcesses().filter((pid) => !before.has(pid));
    const sample = async () => {
      while (sampling) {
        const state = await app.state().catch(() => null);
        if (!state) break;
        const pids = tree(app.process.pid!, views);
        samples.push({ bytes: resident(pids), processes: pids.length, level: pressure(), working: state.active > 0 });
        await pause(1_000);
      }
    };
    const watching = sample();
    await pause(10_000);
    const idle = samples.map((s) => s.bytes);

    // A Deep review with its Council, over the 100-task history.
    await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
    await app.waitFor(`return Boolean(document.querySelector('[name="goal"]'))`, "the composer");
    await app.eval(page.typeGoal("Measure a deep review"));
    await app.eval(`document.querySelector('[name="planningProfile"][value="deep"]').click(); return true`);
    await app.waitFor(`return document.querySelector('[name="autoCouncil"]')?.checked`, "the Council option");
    await app.eval(`document.querySelector('[name="goal"]').form.requestSubmit(); return true`);
    await app.waitFor(`return document.querySelector('.run-header')?.innerText.includes('Measure a deep review')`, "the review");
    for (let quiet = 0; quiet < 3;) {
      quiet = (await app.state()).active ? 0 : quiet + 1;
      await pause(2_000);
    }
    const stages = box.dispatches().length;
    const cancel = await cancelTiming(app, box);
    sampling = false;
    await watching;

    let red = 0, longestRed = 0;
    for (const s of samples) longestRed = Math.max(longestRed, (red = s.level >= 4 ? red + 1 : 0));
    const busy = samples.filter((s) => s.working).map((s) => s.bytes);
    assert.ok(views.length > 0, "no WebKit processes were found");
    return {
      memory: {
        measure: "resident memory of the app, service, stand-in providers and the window's WebKit processes",
        webkitProcesses: views.length,
        idleMiB: MiB(percentile(idle, 50)),
        duringReviewMiB: MiB(percentile(busy, 50)),
        peakMiB: MiB(Math.max(...samples.map((s) => s.bytes))),
        peakProcesses: Math.max(...samples.map((s) => s.processes)),
        targetMiB: 3072
      },
      pressure: {
        samples: samples.length,
        highestLevel: Math.max(...samples.map((s) => s.level)),
        longestRunOfRed: longestRed,
        targetLongestRed: 2
      },
      stagesDispatched: stages,
      cancel
    };
  } finally {
    sampling = false;
    await app.quit();
  }
}

async function cancelTiming(app: Driven, box: Sandbox) {
  await app.eval(`window.dispatchEvent(new CustomEvent('quorum-command', {detail: 'new'})); return true`);
  await app.waitFor(`return Boolean(document.querySelector('.composer-dialog[open] [name="goal"]'))`, "a new brief");
  await app.eval(`const box = document.querySelector('.composer-dialog[open] [name="goal"]');
    box.value = 'Measure a cancellation'; box.dispatchEvent(new Event('input', {bubbles:true}));
    box.form.requestSubmit(); return true`);
  await app.waitFor(`return document.querySelector('.run-header')?.innerText.includes('Measure a cancellation')`, "the review");
  const folder = join(box.support, "processes");
  const helpers = () =>
    (existsSync(folder) ? readdirSync(folder) : [])
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => (JSON.parse(readFileSync(join(folder, name), "utf8")) as { processes: Array<{ pid: number }> }).processes)
      .map((entry) => entry.pid)
      .filter((pid) => runningProcesses().has(pid));
  let running: number[] = [];
  for (let i = 0; i < 100 && !running.length; i++) (await pause(100), (running = helpers()));
  assert.ok(running.length, "no provider stand-in was running");
  const started = performance.now();
  const feedbackMs = await app.eval<number>(`const start = performance.now();
    [...document.querySelectorAll('.run-header button')].find(b => b.textContent.includes('Cancel')).click();
    while (!/Cancell/.test(document.querySelector('.run-header').innerText)) await new Promise(r => setTimeout(r, 5));
    return Math.round(performance.now() - start)`);
  while (running.some((pid) => runningProcesses().has(pid))) await pause(50);
  return { feedbackMs, providerExitMs: Math.round(performance.now() - started), targets: { feedbackMs: 1000, providerExitMs: 25000 } };
}

const box = sandbox();
try {
  console.log("seeding", TASKS, "tasks");
  await seed(box);
  const historyMiB = MiB(statSync(join(box.state, "collab.sqlite")).size);
  console.log("launching", LAUNCHES, "times");
  const launches = await coldLaunches(box);
  console.log("running reviews");
  const work = await workload(box);
  const report = {
    measuredAt: new Date().toISOString(),
    machine: { cpu: cpus()[0]?.model, memoryGiB: Math.round(totalmem() / 2 ** 30), darwin: release() },
    providers: "simulated; live provider processes are not included",
    build: "test copy of the app (the shipped code plus the automation pipe)",
    historyMiB,
    searchableHistory: launches,
    ...work
  };
  const out = join(productRoot, "artifacts/verification");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "desktop-measurements.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
} finally {
  box.remove();
}
