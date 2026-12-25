// Holds the page in states the service only passes through, and checks what a
// person would see and what the page costs while it stands still.
//
//   npm test -w @collab/ui            all of them, then the accessibility suite
//   node --import tsx packages/ui/test/states.ts [--ui folder] [words from a name]
import assert from "node:assert/strict";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { mockService } from "./mock-service.ts";
import { bothDrafting, callSteps, draft, finishedRun, waitingRun, worker, working } from "./projections.ts";

const args = process.argv.slice(2);
const at = args.indexOf("--ui");
const ui = at >= 0 ? args.splice(at, 2)[1] : new URL("../dist", import.meta.url).pathname;
const wanted = args.join(" ").toLowerCase();

type Service = Awaited<ReturnType<typeof mockService>>;
interface Scene {
  page: Page;
  service: Service;
  /** Opens the page and waits until history has arrived. */
  open: () => Promise<void>;
  /** Hides or shows the window, as minimising it would. */
  hide: (hidden: boolean) => Promise<void>;
}
interface Options {
  desktop?: boolean;
  /** Leave the page's own errors to the check. */
  errors?: boolean;
}
const checks: Array<{ name: string; options: Options; run: (scene: Scene) => Promise<void> }> = [];
const check = (name: string, run: (scene: Scene) => Promise<void>, options: Options = {}) =>
  checks.push({ name, options, run });

async function stage(browser: Browser, { options, run }: (typeof checks)[number]) {
  const service = await mockService({ ui: ui! });
  // Motion stays on: most suites turn it off and so cannot see what moves.
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, reducedMotion: "no-preference" });
  if (options.desktop !== false) {
    await context.addInitScript("window.webkit = { messageHandlers: { quorum: { postMessage: async () => ({ capability: 'renewed' }) } } };");
  }
  // Repeating timers are counted, so a check can tell when none is left.
  await context.addInitScript(`{
    const live = window.liveTimers = new Map();
    const start = window.setInterval, stop = window.clearInterval;
    window.setInterval = (run, every, ...rest) => { const id = start(run, every, ...rest); live.set(id, every); return id; };
    window.clearInterval = (id) => { live.delete(id); stop(id); };
  }`);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text());
  });
  try {
    await run({
      page,
      service,
      open: async () => {
        await page.goto(service.launchUrl);
        await page.locator(service.state.runs.length ? ".run-header" : ".hero-composer").waitFor();
      },
      hide: (hidden) => page.evaluate(`
        Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hidden} });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => ${hidden} ? "hidden" : "visible" });
        document.dispatchEvent(new Event("visibilitychange"));`),
    });
    if (!options.errors) assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await service.close();
  }
}

/** Every animation on the page, what it is on, and the properties it changes. */
const animations = (page: Page) => page.evaluate(() => document.getAnimations().map((animation) => {
  const effect = animation.effect as KeyframeEffect;
  const own = ["offset", "easing", "composite", "computedOffset"];
  return {
    on: String((effect.target as Element).className),
    properties: [...new Set(effect.getKeyframes().flatMap((frame) => Object.keys(frame)))].filter((key) => !own.includes(key)).sort(),
    endless: effect.getComputedTiming().iterations === Infinity,
  };
}));
const timers = (page: Page) => page.evaluate(() => [...(window as unknown as { liveTimers: Map<number, number> }).liveTimers.values()]);

/* ---------- standing still ---------- */

check("a waiting review and a finished one stand completely still", async ({ page, service, open }) => {
  service.state.runs = [waitingRun(), finishedRun("run_done")];
  await open();
  for (const run of ["run_waiting", "run_done"]) {
    await page.locator(".run-item").nth(run === "run_waiting" ? 0 : 1).click();
    await page.waitForTimeout(400);
    assert.deepEqual(await animations(page), [], run);
    // The only timer left is the slow one behind "5 min ago".
    assert.deepEqual(await timers(page), [30_000], run);
  }
  // A window behind the composer must not have to be blurred again and again.
  await page.getByRole("button", { name: "New collaboration", exact: true }).click();
  await page.waitForTimeout(400);
  assert.deepEqual(await animations(page), []);
  assert.equal(await page.locator(".composer-dialog[open]").first().evaluate((dialog) => getComputedStyle(dialog, "::backdrop").backdropFilter), "none");
});

check("work in progress moves only what the compositor can move alone, and nothing when hidden", async ({ page, service, open, hide }) => {
  service.state.runs = [bothDrafting(), finishedRun("run_done")];
  await open();
  await page.waitForTimeout(300);
  const moving = await animations(page);
  assert.ok(moving.length > 0, "nothing shows that work is going on");
  for (const { on, properties } of moving) {
    assert.ok(properties.every((property) => ["opacity", "transform"].includes(property)), `${on} animates ${properties}`);
  }
  assert.ok((await timers(page)).includes(1000), "the elapsed time does not count");
  await hide(true);
  assert.deepEqual(await animations(page), []);
  assert.deepEqual(await timers(page), []);
  await hide(false);
  assert.ok((await animations(page)).length > 0);
  assert.ok((await timers(page)).includes(1000));
});

/* ---------- two providers at once ---------- */

check("both running calls are shown, each with its own time, and end one by one", async ({ page, service, open }) => {
  const run = bothDrafting();
  service.state.runs = [run];
  await open();
  const rail = page.getByLabel("Provider activity");
  await expect(rail.locator(".live-note strong")).toHaveText("Codex and Claude are writing independent drafts");
  await expect(rail.locator(".live-note small")).toHaveText("Next · Cross-review");
  await expect(rail.locator(".call-log .running")).toHaveText([/Independent drafts\s*Codex/, /Independent drafts\s*Claude/]);
  // Started 75 and 12 seconds ago.
  await expect(rail.locator(".participant-now .timer")).toHaveText([/1m 1\ds/, /1\ds/]);
  await expect(page.locator(".now-line")).toContainText("Codex and Claude are writing independent drafts");
  await expect(page.locator(".now-line .provider-mark")).toHaveCount(2);
  await expect(page.locator(".phase-progress .active i.active")).toHaveCount(2);
  await expect(page.locator(".run-item-status")).toHaveText("Codex and Claude · Independent drafts");
  await expect(rail.getByText("Some attempts have no saved response.")).toHaveCount(0);

  // Claude started last and finishes first; Codex keeps its place and time.
  run.seq++;
  run.workers.claude.state = "waiting_handoff";
  run.planning!.steps = callSteps("claude", "proposal", "0|proposal:claude", "a2", draft("Claude draft"));
  service.publish(run);
  await expect(rail.locator(".live-note strong")).toHaveText("Codex is writing an independent draft");
  await expect(rail.locator(".live-note small")).toHaveText("Next · Cross-review");
  await expect(rail.locator(".call-log .running")).toHaveText([/Codex/]);
  await expect(rail.locator(".call-log button")).toHaveText([/Independent draft\s*Claude · 42s/]);
  await expect(page.locator(".run-item-status")).toHaveText("Codex · Independent drafts");

  // The other way round, records of both calls arrive mixed together.
  const [identity, usage, response, output] = callSteps("codex", "proposal", "0|proposal:codex", "a1", draft("Codex draft"));
  const claude = run.planning!.steps;
  run.seq++;
  run.workers = { codex: { ...run.workers.codex, ...working("cross_review", 3) }, claude: { ...run.workers.claude, ...working("cross_review", 2) } };
  run.planning!.steps = [claude[0]!, identity!, usage!, claude[1]!, response!, output!, ...claude.slice(2)];
  run.budgets.provider.codex.consumed = run.budgets.provider.claude.consumed = 2;
  service.publish(run);
  await expect(rail.locator(".live-note strong")).toHaveText("Codex and Claude are reviewing each other’s drafts");
  await expect(rail.locator(".call-log button")).toHaveCount(2);
  await rail.locator(".call-log button").filter({ hasText: "Claude" }).click();
  await expect(page.getByRole("dialog")).toContainText("Claude draft body.");
  await expect(page.getByRole("dialog")).toContainText("claude-model-a2");
});

check("taking turns still reads as one provider at a time", async ({ page, service, open }) => {
  const run = bothDrafting();
  run.workers.claude = worker("claude");
  run.budgets.provider.claude.consumed = 0;
  service.state.runs = [run];
  await open();
  await expect(page.locator(".live-note strong")).toHaveText("Codex is writing an independent draft");
  await expect(page.locator(".live-note small")).toHaveText("Next · Claude · Independent drafts");
  await expect(page.locator(".participant-now")).toHaveCount(1);
});

check("a question from one provider does not claim that the other one stopped", async ({ page, service, open }) => {
  const run = waitingRun();
  service.state.runs = [run];
  await open();
  await expect(page.locator(".live-note small")).toHaveText("No call is running. Your progress is saved.");
  run.seq++;
  run.workers.claude = { ...run.workers.claude, ...working("proposal") };
  service.publish(run);
  await expect(page.locator(".live-note small")).toHaveText("Claude’s call may still finish. Your progress is saved.");
  assert.deepEqual(await animations(page), []);
});

/* ---------- memory ---------- */

check("the memory note follows the service, and only while there is work to slow down", async ({ page, service, open }) => {
  const pressed = { degraded: true, reason: "Resource pressure: red; RSS 74 MiB; event-loop lag 0.0 ms", serializeAgents: true,
    admitHeavyWork: false, lastSample: { rssBytes: 1, memoryPressure: "red", eventLoopLagMs: 0 }, legacyTasksEnabled: false };
  const calm = { ...pressed, degraded: false, reason: null, serializeAgents: false, admitHeavyWork: true };
  const busy = bothDrafting();
  service.state.runs = [busy, waitingRun(), finishedRun("run_done", { heavy: false })];
  service.state.system = pressed;
  service.state.uiState = { selectedRunId: busy.runId };
  await open();
  const note = page.locator(".banner-warn");
  await expect(note).toHaveText("Your Mac is low on memory. Steps already running will finish. New ones wait until there is room, then continue by themselves.");
  // It used to be read once, when the page loaded, and then stayed for ever.
  service.send("system", calm);
  await expect(note).toHaveCount(0);
  service.send("system", pressed);
  await expect(note).toHaveCount(1);
  // The review itself says the same, with what to do about it.
  busy.seq++;
  busy.waitingForMemory = true;
  busy.actions = [{ id: "resource_1", kind: "needs_input", title: "Planning paused for system resources", body: "Memory pressure.", actions: ["Retry collaboration", "Cancel"] }] as typeof busy.actions;
  service.publish(busy);
  await expect(page.getByRole("heading", { name: "This continues by itself" })).toBeVisible();
  await expect(note).toHaveCount(0);
  // Nothing left but a finished review and one that waits for its person.
  busy.seq++;
  Object.assign(busy, { waitingForMemory: undefined, actions: [], state: "cancelled", completedAt: new Date().toISOString() });
  service.publish(busy);
  await expect(page.locator(".state-chip")).toHaveText("Cancelled");
  await expect(note).toHaveCount(0);
});

/* ---------- run ---------- */

const browser = await chromium.launch();
const chosen = checks.filter(({ name }) => !wanted || name.toLowerCase().includes(wanted));
let failed = 0;
try {
  for (const entry of chosen) {
    try {
      await stage(browser, entry);
      console.log("PASS", entry.name);
    } catch (error) {
      failed++;
      console.error("FAIL", entry.name, "\n", error instanceof Error ? error.stack : error);
    }
  }
} finally {
  await browser.close();
}
console.log(`RESULT ${JSON.stringify({ suite: "ui-states", passed: failed === 0 && chosen.length > 0, checks: chosen.length, failed, modelStarts: 0 })}`);
if (failed || !chosen.length) process.exit(1);
