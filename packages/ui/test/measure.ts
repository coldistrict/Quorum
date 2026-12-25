// Measures the page with a long history: the cost of loading it, of one
// update, of typing, and of standing still. Not part of the tests.
//
//   PLAYWRIGHT_BROWSERS_PATH=.playwright node --import tsx packages/ui/test/measure.ts [ui folder] [runs]
import { chromium } from "@playwright/test";
import { finishedRun, waitingRun, working } from "./projections.ts";
import { mockService } from "./mock-service.ts";

const count = Number(process.argv[3] ?? 100);
const runs = [finishedRun("run_selected", { secondsAgo: 60 }), waitingRun(),
  ...Array.from({ length: count - 2 }, (_, n) => finishedRun(`run_${n}`, { secondsAgo: 4000 + n * 900 }))];
const service = await mockService({ ui: process.argv[2] ?? "packages/ui/dist", runs });
service.state.uiState = { selectedRunId: "run_selected" };
const browser = await chromium.launch({ args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"] });
try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript("window.webkit = { messageHandlers: { quorum: { postMessage: async () => ({}) } } };");
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  /** Main-thread time spent while `work` runs, in ms. */
  const cost = async (work: () => Promise<unknown>) => {
    const before = await metrics();
    await work();
    await page.evaluate("new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)))");
    const after = await metrics();
    return (after.TaskDuration! - before.TaskDuration!) * 1000;
  };
  const started = performance.now();
  await page.goto(service.launchUrl);
  await page.locator(".run-item").nth(1).waitFor();
  await page.locator(".document-markdown").first().waitFor();
  const loadMs = performance.now() - started;
  const loadTaskMs = (await metrics()).TaskDuration! * 1000;
  await page.waitForTimeout(1000);

  const animations = await page.evaluate("document.getAnimations().map(a => a.animationName + ' on ' + a.effect.target.className)");
  const idleBefore = await metrics();
  await page.waitForTimeout(5000);
  const idleAfter = await metrics();
  const perSecond = (name: string) => +((idleAfter[name]! - idleBefore[name]!) / 5).toFixed(3);

  const each = 20;
  let seq = 100;
  const events = async (id: string, change: () => ReturnType<typeof finishedRun>) =>
    (await cost(async () => {
      for (let i = 0; i < each; i++) {
        const run = change();
        run.seq = ++seq;
        service.publish(run);
        await page.waitForTimeout(25);
      }
    })) / each;
  const background = await events("run_7", () => {
    const run = structuredClone(runs.find((entry) => entry.runId === "run_7")!);
    run.workers.codex = { ...run.workers.codex, ...working("review") };
    return run;
  });
  const selected = await events("run_selected", () => structuredClone(runs[0]!));

  const search = page.getByLabel("Search projects and tasks");
  const searching = (await cost(() => search.pressSequentially("task run_57", { delay: 20 }))) / 11;
  await search.fill("");
  await page.getByRole("button", { name: "New collaboration", exact: true }).click();
  const goal = page.locator('textarea[name="goal"]');
  const typing = (await cost(() => goal.pressSequentially("Plan the next step for the team", { delay: 20 }))) / 31;
  await page.evaluate("window.gc()");
  const heap = (await page.evaluate("performance.memory.usedJSHeapSize")) as number;
  const round = (n: number) => +n.toFixed(2);
  console.log(JSON.stringify({
    runs: runs.length, historyMiB: round(JSON.stringify(runs).length / 2 ** 20),
    loadMs: Math.round(loadMs), loadTaskMs: Math.round(loadTaskMs), heapMiB: round(heap / 2 ** 20),
    idle: { animations, mainThreadMsPerSecond: round(perSecond("TaskDuration") * 1000), styleRecalcsPerSecond: perSecond("RecalcStyleCount") },
    msPerBackgroundUpdate: round(background), msPerSelectedUpdate: round(selected),
    msPerSearchKey: round(searching), msPerComposerKey: round(typing),
  }, null, 2));
} finally {
  await browser.close();
  await service.close();
}
