/**
 * Measures the built app's service on its own, as history grows: startup time,
 * resident memory, the history request, and one Deep review with its Council.
 * Providers are simulated and every folder is temporary. Memory pressure is
 * reported normal, so the result does not depend on what else the Mac is doing.
 * Build the app first.
 *
 *   node --import tsx tools/build-app.ts
 *   node --import tsx tools/measure-service.ts [--app dist/Quorum.app] [--sizes 100,500] [--launches 5] [--keep]
 *
 * --keep leaves the seeded history in place and prints where it is.
 */
import { execFile, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { createCollabServer } from "../packages/service/src/server.ts";
import { simulatedCritic, simulatedPort } from "../packages/service/src/simulate.ts";
import type { PlanningPort } from "../packages/service/src/planning-runner.ts";

const option = (name: string, fallback: string) => {
  const at = process.argv.indexOf("--" + name);
  return at > 0 ? process.argv[at + 1]! : fallback;
};
const app = resolve(option("app", "dist/Quorum.app"));
const sizes = option("sizes", "100,500").split(",").map(Number);
const launches = Number(option("launches", "5"));
const node = join(app, "Contents/Resources/runtime/node");
const entry = join(app, "Contents/Resources/app/packages/service/src/desktop-entry.js");
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const MiB = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
const run = promisify(execFile);

/** Stands in for the two system readings of memory pressure. */
const calmMemory = `
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
const real = cp.execFile;
const calm = (...args) => real(...args);
calm[promisify.custom] = (file, args, options) =>
  file === "/usr/bin/memory_pressure" ? Promise.resolve({ stdout: "System-wide memory free percentage: 60%", stderr: "" })
  : args?.[1] === "kern.memorystatus_vm_pressure_level" ? Promise.resolve({ stdout: "1", stderr: "" })
  : real[promisify.custom](file, args, options);
cp.execFile = calm;
syncBuiltinESMExports();
`;

/** Text of the size real answers and reviews tend to be. */
const paragraph = (seed: string, words: number) =>
  Array.from({ length: words }, (_, i) => (i % 11 === 0 ? seed : "consider")).join(" ");

function realisticPort(log: string): PlanningPort {
  const port = simulatedPort({ log, delayMs: 0 });
  return {
    ...port,
    async call(input) {
      const reply = await port.call(input);
      const result = (reply.output as { result?: any }).result;
      if (result?.body) result.body = paragraph("plan", 800);
      if (result?.rationale) result.rationale = paragraph("reason", 150);
      return reply;
    }
  };
}

async function seed(root: string, state: string, from: number, to: number) {
  mkdirSync(state, { recursive: true });
  const log = join(root, "seed.jsonl");
  const server = createCollabServer({
    stateFile: join(state, "collab.sqlite"),
    desktop: true,
    planningOnly: true,
    memoryPressure: async () => "green",
    critic: simulatedCritic({ log, delayMs: 0 }),
    planning: { codexBinary: "/unused", portFactory: () => realisticPort(log) }
  });
  const started = performance.now();
  for (let n = from; n <= to; n++) {
    const workspace = join(root, "projects", "project-" + (n % 8));
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "README.md"), paragraph("readme", 900) + "\n");
    const id = server.coordinator.createRun({
      goal: `Task number ${n}: plan the next step. ` + "Constraints and acceptance notes. ".repeat(20),
      workspace,
      ...(n % 5 === 0 ? { planningProfile: "deep" as const } : {})
    });
    for (let waited = 0; !server.store.projection(id).completedAt; waited += 2) {
      if (waited > 60_000) throw new Error("seeding stopped: " + JSON.stringify(server.store.projection(id).actions));
      await pause(2);
    }
  }
  const taken = performance.now() - started;
  await server.close();
  return taken;
}

/** Resident memory and processor time of one process. */
async function usage(pid: number) {
  const { stdout } = await run("/bin/ps", ["-o", "rss=,time=", "-p", String(pid)]);
  const [rss, time] = stdout.trim().split(/\s+/);
  const parts = time!.split(":").map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return { bytes: Number(rss) * 1024, seconds };
}

/** Highest resident memory seen while `work` runs. */
async function peakDuring<T>(pid: number, work: () => Promise<T>) {
  let peak = 0;
  let going = true;
  const watching = (async () => {
    while (going) {
      peak = Math.max(peak, (await usage(pid)).bytes);
      await pause(10);
    }
  })();
  try {
    return { result: await work(), peak: () => peak };
  } finally {
    going = false;
    await watching;
    peak = Math.max(peak, (await usage(pid)).bytes);
  }
}

async function start(root: string, state: string) {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const began = performance.now();
  const preload = join(root, "calm-memory.mjs");
  writeFileSync(preload, calmMemory);
  const child = spawn(node, ["--import", preload, entry], {
    env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmpdir() },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let errors = "";
  child.stderr.on("data", (data) => (errors = (errors + data).slice(-4000)));
  const ready = new Promise<{ url: string; capability: string }>((done, fail) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.type === "ready") done(message);
      if (message.type === "blocked") fail(new Error(message.reason));
    });
    child.once("exit", () => fail(new Error("the service ended: " + errors)));
  });
  child.stdin.write(JSON.stringify({ type: "start", stateDir: state, supportDir: join(root, "support"), simulate: true, delayMs: 0 }) + "\n");
  const address = await ready;
  const readyMs = performance.now() - began;
  return {
    ...address,
    readyMs,
    pid: child.pid!,
    async stop() {
      const exited = new Promise((done) => child.once("exit", done));
      child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
      await exited;
    }
  };
}

async function session(service: { url: string; capability: string }) {
  const response = await fetch(service.url + "/bootstrap", {
    method: "POST",
    headers: { Origin: service.url, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: service.capability })
  });
  const { csrf } = (await response.json()) as { csrf: string };
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { Cookie: cookie, Origin: service.url, "x-collab-csrf": csrf, "Content-Type": "application/json" };
}

/** Reads a response without keeping it, so the measuring process does not matter. */
const size = (url: string, headers: Record<string, string>) =>
  new Promise<number>((done, fail) => {
    request(url, { headers }, (response) => {
      let bytes = 0;
      response.on("data", (chunk: Buffer) => (bytes += chunk.length));
      response.on("end", () => (response.statusCode === 200 ? done(bytes) : fail(new Error("HTTP " + response.statusCode))));
    }).on("error", fail).end();
  });

/** A Deep review and the Council that follows it, watched over the event stream. */
async function deepReview(url: string, headers: Record<string, string>) {
  const abort = new AbortController();
  const stream = await fetch(url + "/api/events", { headers, signal: abort.signal });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let bytes = 0;
  let events = 0;
  const started = performance.now();
  const created = await fetch(url + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ goal: "Measure a deep review", planningProfile: "deep", autoCouncil: { version: 1, effort: "high" } })
  });
  if (created.status !== 201) throw new Error(await created.text());
  let buffered = "";
  let held = 0;
  for (let done = false; !done;) {
    const next = await reader.read();
    if (next.done) throw new Error("the event stream ended");
    bytes += Buffer.byteLength(next.value);
    buffered += next.value;
    for (let end = buffered.indexOf("\n\n"); end >= 0; end = buffered.indexOf("\n\n")) {
      const block = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      if (!block.startsWith("event: projection")) continue;
      events++;
      const projection = JSON.parse(block.slice(block.indexOf("data: ") + 6));
      // A slow service can report pressure from its own event-loop lag.
      const card = projection.actions?.find((action: { title: string }) => /system resources/.test(action.title));
      if (card) {
        held++;
        await pause(1_500);
        await fetch(`${url}/api/runs/${projection.runId}/actions/${card.id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "Retry collaboration" })
        });
      }
      if (performance.now() - started > 120_000) throw new Error("the review did not finish: " + JSON.stringify(projection.actions));
      if (projection.goal?.workflow === "council" && projection.completedAt) done = true;
    }
  }
  abort.abort();
  return { ms: Math.round(performance.now() - started), events, streamedMiB: MiB(bytes), heldForResources: held };
}

async function measure(root: string, state: string, tasks: number) {
  // The first opening backs up and adopts the history; it is timed apart.
  const first = await start(root, state);
  await first.stop();
  const times: number[] = [];
  for (let i = 0; i < launches; i++) {
    const service = await start(root, state);
    times.push(service.readyMs);
    await service.stop();
  }
  const copy = join(root, "measured");
  cpSync(state, copy, { recursive: true, filter: (path) => !path.endsWith(".sock") });
  const service = await start(root, copy);
  try {
    const headers = await session(service);
    await pause(3_000);
    const idle = (await usage(service.pid)).bytes;
    const listTimes: number[] = [];
    let listBytes = 0;
    const list = await peakDuring(service.pid, async () => {
      for (let i = 0; i < 5; i++) {
        const began = performance.now();
        listBytes = await size(service.url + "/api/runs", headers);
        listTimes.push(performance.now() - began);
      }
    });
    await pause(2_000);
    const after = (await usage(service.pid)).bytes;
    const before = (await usage(service.pid)).seconds;
    const review = await peakDuring(service.pid, () => deepReview(service.url, headers));
    const cpuSeconds = Math.round(((await usage(service.pid)).seconds - before) * 100) / 100;
    return {
      tasks,
      historyMiB: MiB(statSync(join(state, "collab.sqlite")).size),
      startupMs: { median: Math.round(median(times)), firstWithBackup: Math.round(first.readyMs) },
      idleMiB: MiB(idle),
      historyRequest: { MiB: MiB(listBytes), medianMs: Math.round(median(listTimes)), peakMiB: MiB(list.peak()), settledMiB: MiB(after) },
      deepReview: { ...review.result, cpuSeconds, peakMiB: MiB(review.peak()) }
    };
  } finally {
    await service.stop();
  }
}

// Short, because Duet's launcher socket lives inside the history folder.
const root = mkdtempSync("/tmp/qm-");
try {
  const results = [];
  let seeded = 0;
  const state = join(root, "state");
  for (const tasks of sizes) {
    const seedMs = await seed(root, state, seeded + 1, tasks);
    const added = tasks - seeded;
    seeded = tasks;
    rmSync(join(root, "support"), { recursive: true, force: true });
    rmSync(join(root, "measured"), { recursive: true, force: true });
    results.push({ ...(await measure(root, state, tasks)), seededMsPerTask: Math.round(seedMs / added) });
    console.error("measured", tasks);
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (process.argv.includes("--keep")) console.error("kept", root);
  else rmSync(root, { recursive: true, force: true });
}
