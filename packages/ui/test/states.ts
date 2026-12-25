// Holds the page in states the service only passes through, and checks what a
// person would see and what the page costs while it stands still.
//
//   npm test -w @collab/ui            all of them, then the accessibility suite
//   node --import tsx packages/ui/test/states.ts [--ui folder] [words from a name]
import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "@playwright/test";
import { mockService } from "./mock-service.ts";
import { bothDrafting, finishedRun, waitingRun } from "./projections.ts";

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
