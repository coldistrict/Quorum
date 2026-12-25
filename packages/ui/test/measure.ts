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
  await context.addInitScript(`{
    const Real = window.EventSource;
    window.streams = [];
    window.EventSource = class extends Real { constructor(...args) { super(...args); window.streams.push(this); } };
    Object.assign(window.EventSource, { CLOSED: 2 });
  }`);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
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

  // Timed inside the page: deliver it, let it render, force the layout.
  const inPage = async (name: string, code: string) => {
    const times = (await page.evaluate(`(async () => {
      const stream = window.streams.at(-1);
      const type = (box, text) => { box.value = text; box.dispatchEvent(new Event("input", { bubbles: true })); };
      const times = [];
      for (let i = 0; i < 40; i++) {
        const work = (${code})(i, stream, type);
        await new Promise((done) => setTimeout(done, 10));
        const start = performance.now();
        work();
        await new Promise((done) => queueMicrotask(() => queueMicrotask(done)));
        document.body.offsetHeight;
        times.push(performance.now() - start);
      }
      return times.slice(5).sort((a, b) => a - b);
    })()`)) as number[];
    return [name, +times[Math.floor(times.length / 2)]!.toFixed(2)] as const;
  };
  const event = (run: unknown) => {
    const text = JSON.stringify(run).replace('"seq":10', '"seq":SEQ');
    return `((text) => (i, stream) => { const data = text.replace('"seq":SEQ', '"seq":' + (100 + i));
      return () => stream.dispatchEvent(new MessageEvent("projection", { data })); })(${JSON.stringify(text)})`;
  };
  const other = structuredClone(runs.find((entry) => entry.runId === "run_7")!);
  Object.assign(other, { completedAt: null, state: "verifying" });
  other.workers.codex = { ...other.workers.codex, ...working("review") };
  const results = [
    await inPage("updateOfAnotherReview", event(other)),
    await inPage("updateOfTheOpenReview", event(runs[0])),
    await inPage("parsingAlone", `((text) => () => () => JSON.parse(text))(${JSON.stringify(JSON.stringify(runs[0]))})`),
    await inPage("searchKey", `(i, _, type) => () => type(document.querySelector('input[type="search"]'), "task run_" + (i % 2 ? 5 : ""))`),
  ];
  await page.evaluate(`(() => { const box = document.querySelector('input[type="search"]'); box.value = ""; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await page.getByRole("button", { name: "New collaboration", exact: true }).click();
  results.push(await inPage("composerKey", `(i, _, type) => () => type(document.querySelector('.composer-dialog[open] textarea[name="goal"]'), "Plan the next step".slice(0, i % 18 + 1))`));
  await page.evaluate("window.gc()");
  const heap = (await page.evaluate("performance.memory.usedJSHeapSize")) as number;
  const round = (n: number) => +n.toFixed(2);
  console.log(JSON.stringify({
    runs: runs.length, historyMiB: round(JSON.stringify(runs).length / 2 ** 20),
    loadMs: Math.round(loadMs), loadTaskMs: Math.round(loadTaskMs), heapMiB: round(heap / 2 ** 20),
    idle: { animations, mainThreadMsPerSecond: round(perSecond("TaskDuration") * 1000), styleRecalcsPerSecond: perSecond("RecalcStyleCount") },
    ms: Object.fromEntries(results),
  }, null, 2));
} finally {
  await browser.close();
  await service.close();
}
