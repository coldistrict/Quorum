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

check("review check-ins leave the call running and stop only the chosen attempt", async ({ page, service, open }) => {
  const run = bothDrafting();
  const call = { id: "a2", role: "claude" as const, quiet: true, long: false, stopping: false };
  run.waitingCalls = [call];
  service.state.runs = [run];
  const path = "/api/runs/" + run.runId + "/stop-call";
  service.state.answer = (_, target) => target === path ? { body: run } : undefined;
  await open();
  const stop = page.getByRole("button", { name: "Stop this call" });
  await expect(page.getByText("Claude · 15 minutes without visible progress")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel review", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Keep waiting" }).click();
  await expect(stop).toHaveCount(0);
  assert.equal(service.state.requests.filter(r => r.path === path).length, 0);
  // Live check-ins are transient and do not increment the saved sequence.
  call.long = true;
  service.publish(run);
  await expect(page.getByText("Claude · 30 minutes on this call")).toBeVisible();
  await stop.click();
  await expect.poll(() => service.state.requests.filter(r => r.path === path).map(r => r.body))
    .toEqual([{ id: "a2" }]);
});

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

check("work in progress redraws only its clocks, and nothing when hidden", async ({ page, service, open, hide }) => {
  service.state.runs = [bothDrafting(), finishedRun("run_done")];
  await open();
  await page.waitForTimeout(300);
  // One animated dot cost ten times as much as both clocks together.
  assert.deepEqual(await animations(page), []);
  const clock = page.locator(".participant .timer").first();
  const shown = await clock.textContent();
  await expect(clock).not.toHaveText(shown!, { timeout: 2500 });
  await hide(true);
  assert.deepEqual(await animations(page), []);
  assert.deepEqual(await timers(page), []);
  await hide(false);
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
  await expect(page.locator(".run-item-status")).toHaveText("Both · Independent drafts");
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
  await expect(note).toHaveText("Your Mac is very low on memory. Steps already running will finish. New ones wait until there is room, then continue by themselves.");
  // It used to be read once, when the page loaded, and then stayed for ever.
  service.send("system", calm);
  await expect(note).toHaveCount(0);
  service.send("system", pressed);
  await expect(note).toHaveCount(1);
  // A milder shortage holds nothing up, so it is not blamed for a hold with another cause.
  service.send("system", { ...pressed, lastSample: { ...pressed.lastSample, memoryPressure: "yellow", eventLoopLagMs: 400 } });
  await expect(note).toContainText("Your Mac is under heavy load.");
  service.send("system", pressed);
  await expect(note).toContainText("very low on memory");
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

/* ---------- drafts ---------- */

const brief = (page: Page) => page.locator('textarea[name="goal"]').first();
const saves = (service: Service) => service.state.requests.filter(({ method, path }) => method === "POST" && path === "/api/ui-state");

check("typing while a saved draft still loads is not overwritten by it", async ({ page, service }) => {
  service.state.answer = (method, path) =>
    method === "GET" && path === "/api/ui-state" ? { delay: 700, body: { goal: "The old brief", workspace: "/old/project", theme: "dark" } } : undefined;
  await page.goto(service.launchUrl);
  await brief(page).fill("A new thought");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(brief(page)).toHaveValue("A new thought");
  await expect.poll(() => saves(service).at(-1)?.body.goal).toBe("A new thought");
});

check("a choice made while saved ones are being put back stays", async ({ page, service }) => {
  // Widens the moment between reading the saved choices and applying them.
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, ms?: number) => real(run, ms || 500)) as typeof window.setTimeout;
  });
  service.state.answer = (method, path) =>
    method === "GET" && path === "/api/ui-state" ? { delay: 500, body: { theme: "dark" } } : undefined;
  await page.goto(service.launchUrl);
  await brief(page).fill("A new thought");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("radio", { name: "Deep" }).check();
  await page.waitForTimeout(900);
  await expect(page.getByRole("radio", { name: "Deep" })).toBeChecked();
});

check("a draft is saved while the typing goes on, and at once before the window can go", async ({ page, service, open, hide }) => {
  await open();
  await page.waitForTimeout(500);
  // Longer than the old pause of 300 ms, but never pausing that long.
  await brief(page).pressSequentially("A brief typed without a pause", { delay: 40 });
  assert.ok(saves(service).some(({ body }) => body.goal?.length > 4 && body.goal.length < 29), "nothing was saved while typing");
  const settled = async (text: string) => expect.poll(() => saves(service).at(-1)?.body.goal, { timeout: 150, intervals: [10] }).toBe(text);
  await page.waitForTimeout(500);
  // The Command key of the quit shortcut.
  await brief(page).press("End");
  await page.keyboard.type("!");
  await page.keyboard.down("Meta");
  await settled("A brief typed without a pause!");
  await page.keyboard.up("Meta");
  await page.keyboard.type("?");
  await hide(true);
  await settled("A brief typed without a pause!?");
});

check("a pasted document is still there after a restart, also without an instruction", async ({ page, service, open }) => {
  await open();
  await page.getByLabel("A document I have").check();
  await page.locator('[name="documentText"]').fill("# Garden plan\n\nDig the beds.");
  await expect.poll(() => saves(service).at(-1)?.body.fields?.documentText).toBe("# Garden plan\n\nDig the beds.");
  await page.reload();
  await expect(page.locator('[name="documentText"]')).toHaveValue("# Garden plan\n\nDig the beds.");
});

check("a slow save cannot land after a newer one", async ({ page, service, open }) => {
  service.state.answer = async (method, path, body) => {
    // The first words take a while to be written down, the rest does not.
    if (method === "POST" && path === "/api/ui-state" && body.goal === "First") await new Promise((done) => setTimeout(done, 1200));
    return undefined;
  };
  await open();
  await brief(page).fill("First");
  await page.waitForTimeout(500);
  await brief(page).fill("First and second");
  await page.waitForTimeout(1500);
  assert.equal((service.state.uiState as { goal?: string }).goal, "First and second");
});

check("a draft that cannot be read is never replaced by an empty one", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_done", { heavy: false }), finishedRun("run_other", { heavy: false })];
  let broken = true;
  service.state.uiState = { goal: "Keep me" };
  service.state.answer = (method, path) => broken && method === "GET" && path === "/api/ui-state" ? { status: 500, body: { error: "BROKEN" } } : undefined;
  await open();
  await page.locator(".run-item").nth(1).click();
  await page.waitForTimeout(600);
  assert.equal((service.state.uiState as { goal?: string }).goal, "Keep me");
  // It is read again once the service is back.
  broken = false;
  service.drop();
  await expect.poll(() => brief(page).inputValue(), { timeout: 8000 }).toBe("Keep me");
});

check("a save refused by an expired session is made again without another key", async ({ page, service, open }) => {
  await open();
  await page.waitForTimeout(500);
  let expired = true;
  service.state.answer = (method, path) => {
    if (path === "/bootstrap") expired = false;
    return expired && method === "POST" && path === "/api/ui-state" ? { status: 403, body: { error: "SESSION_INVALID_OR_EXPIRED" } } : undefined;
  };
  await brief(page).fill("The last words");
  await expect.poll(() => (service.state.uiState as { goal?: string }).goal, { timeout: 8000 }).toBe("The last words");
});

check("the app's menu starts, finds and wakes", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_done", { heavy: false })];
  await open();
  const command = (name: string) => page.evaluate(`window.dispatchEvent(new CustomEvent("quorum-command", { detail: "${name}" }))`);
  await command("new");
  await expect(page.locator('.composer-dialog[open] textarea[name="goal"]')).toBeFocused();
  await command("search");
  const search = page.getByLabel("Search projects and tasks");
  await expect(search).toBeFocused();
  await expect(page.locator(".composer-dialog[open]")).toHaveCount(0);
  const streams = () => service.state.requests.filter(({ path }) => path === "/api/events").length;
  const before = streams();
  // A finished review can have moved on while the Mac slept.
  service.state.runs[0]!.seq++;
  service.state.runs[0]!.goal!.goal = "Changed while asleep";
  await command("wake");
  await expect(page.locator("#run-goal-heading")).toContainText("Changed while asleep");
  assert.equal(streams(), before + 1);
  await expect(page.getByText(/Reconnecting/)).toHaveCount(0);
});

check("a clicked notice opens its review and keeps the draft; an unknown one is left to the app", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_done", { heavy: false }), waitingRun()];
  service.state.uiState = { selectedRunId: "run_done" };
  await open();
  const title = page.locator("#run-goal-heading");
  await expect(title).toContainText("Task run_done");
  /** What the app sees: whether the page took the notice. */
  const notice = (runId: string) => page.evaluate(
    `!window.dispatchEvent(new CustomEvent("quorum-open-run", { detail: { runId: "${runId}" }, cancelable: true }))`);
  await page.getByRole("button", { name: "New collaboration", exact: true }).click();
  await brief(page).fill("Half a thought");
  assert.equal(await notice("run_unknown"), false);
  await expect(page.locator(".composer-dialog[open]")).toHaveCount(1);
  assert.equal(await notice("run_waiting"), true);
  await expect(title).toContainText("Choose a practice schedule");
  await expect(title).toBeFocused();
  await expect(page.locator(".composer-dialog[open]")).toHaveCount(0);
  await expect.poll(() => service.state.uiState).toMatchObject({ goal: "Half a thought", selectedRunId: "run_waiting" });
  await page.getByRole("button", { name: "New collaboration", exact: true }).click();
  await expect(brief(page)).toHaveValue("Half a thought");
});

check("a review named in the address wins over the saved one, and a reload stays where it was", async ({ page, service }) => {
  service.state.runs = [finishedRun("run_done", { heavy: false }), waitingRun(), finishedRun("run_other", { heavy: false })];
  service.state.uiState = { selectedRunId: "run_done" };
  const title = page.locator("#run-goal-heading");
  // The app starts without an address of its own: the last selection returns.
  await page.goto(service.launchUrl);
  await expect(title).toContainText("Task run_done");
  await page.goto(new URL("/?run=run_waiting", service.launchUrl).href);
  await expect(title).toContainText("Choose a practice schedule");
  await page.locator(".run-item").nth(2).click();
  await expect(title).toContainText("Task run_other");
  await page.reload();
  await expect(title).toContainText("Task run_other");
  // A review that is gone falls back to the last one.
  await page.goto(new URL("/?run=run_gone", service.launchUrl).href);
  await expect(title).toContainText("Task run_other");
});

check("a brief too long to be kept as a draft says so", async ({ page, service, open }) => {
  // The real limit is a megabyte, which takes long to type.
  service.state.answer = (method, path, body) =>
    method === "POST" && path === "/api/ui-state" && JSON.stringify(body).length > 65_536 ? { status: 400, body: { error: "REQUEST_TOO_LARGE" } } : undefined;
  await open();
  await brief(page).fill("Long. ".repeat(12_000));
  await expect(page.getByRole("alert")).toContainText("too long to keep as a draft");
});

/* ---------- reading one review at a time ---------- */

const readings = (service: Service, id: string) =>
  service.state.requests.filter(({ method, path }) => method === "GET" && path === "/api/runs/" + id).length;

check("a review is read when it is opened, once, and survives a new connection", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_one"), finishedRun("run_two"), finishedRun("run_three")];
  await open();
  const answer = page.locator(".reading-pane");
  await expect(answer).toContainText("A practical starting plan");
  assert.deepEqual(["run_one", "run_two", "run_three"].map((id) => readings(service, id)), [1, 0, 0]);
  await page.locator(".run-item").nth(1).click();
  await expect(page.locator("#run-goal-heading")).toContainText("Task run_two");
  await expect(page.locator("#run-goal-heading")).toBeFocused();
  await page.locator(".run-item").nth(0).click();
  await expect(page.locator("#run-goal-heading")).toContainText("Task run_one");
  assert.deepEqual(["run_one", "run_two", "run_three"].map((id) => readings(service, id)), [1, 1, 0]);
  // Waking the Mac reads the list again. The open review stays as it is, down to its elements.
  await page.evaluate(() => document.querySelector(".reading-pane")!.setAttribute("data-kept", "yes"));
  const lists = () => service.state.requests.filter(({ path }) => path === "/api/runs").length;
  const before = lists();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("quorum-command", { detail: "wake" })));
  await expect.poll(lists).toBe(before + 1);
  await page.waitForTimeout(200);
  await expect(answer).toHaveAttribute("data-kept", "yes");
  assert.deepEqual(["run_one", "run_two", "run_three"].map((id) => readings(service, id)), [1, 1, 0]);
});

check("a slow reading says so, and an earlier one never takes over the page", async ({ page, service }) => {
  service.state.runs = [finishedRun("run_slow"), finishedRun("run_quick")];
  service.state.answer = (method, path) => method === "GET" && path === "/api/runs/run_slow" ? { delay: 1200 } : undefined;
  await page.goto(service.launchUrl);
  await expect(page.getByText("Opening the review…")).toBeVisible();
  await page.locator(".run-item").nth(1).click();
  const title = page.locator("#run-goal-heading");
  await expect(title).toContainText("Task run_quick");
  await page.waitForTimeout(1500);
  await expect(title).toContainText("Task run_quick");
  // It did arrive, so going back needs no wait.
  await page.locator(".run-item").nth(0).click();
  await expect(title).toContainText("Task run_slow", { timeout: 500 });
  assert.equal(readings(service, "run_slow"), 1);
});

check("a review that cannot be read offers another try", async ({ page, service }) => {
  service.state.runs = [finishedRun("run_done")];
  let broken = true;
  service.state.answer = (method, path) => broken && method === "GET" && path === "/api/runs/run_done" ? { status: 500, body: { error: "BROKEN" } } : undefined;
  await page.goto(service.launchUrl);
  await expect(page.getByRole("alert")).toContainText("could not be opened. It is still saved.");
  broken = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("#run-goal-heading")).toContainText("Task run_done");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

check("a session that expired is renewed when a review is opened", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_one"), finishedRun("run_two")];
  await open();
  await expect.poll(() => saves(service).length).toBeGreaterThan(0);
  await page.waitForTimeout(5100); // Renewals closer together than this are refused.
  let expired = true;
  service.state.answer = (_method, path) => {
    if (path === "/bootstrap") expired = false;
    return expired && path.startsWith("/api/runs/") ? { status: 403, body: { error: "SESSION_INVALID_OR_EXPIRED" } } : undefined;
  };
  await page.locator(".run-item").nth(1).click();
  await expect(page.locator("#run-goal-heading")).toContainText("Task run_two");
  assert.equal(expired, false);
});

check("finished reviews with the same brief are told apart by their answers", async ({ page, service, open }) => {
  const goal = "I have a lot of tokens. You know me a bit.";
  const [one, two] = [finishedRun("run_one", { goal }), finishedRun("run_two", { goal })];
  two.planning!.documents[0]!.title = "Another plan altogether";
  service.state.runs = [one, two];
  await open();
  await expect(page.locator(".run-item-goal")).toHaveText(["A practical starting plan", "Another plan altogether"]);
  await expect(page.locator(".run-item").first()).toHaveAttribute("title", goal);
  // The words of the brief still find both.
  await page.getByLabel("Search projects and tasks").fill("lot of tokens");
  await expect(page.locator(".run-item")).toHaveCount(2);
});

check("the name typed for a new project comes back with the draft", async ({ page, service, open }) => {
  service.state.uiState = { goal: "Half a thought", fields: { projectName: "Garden", planningProfile: "standard" } };
  await open();
  await expect(brief(page)).toHaveValue("Half a thought");
  await expect(page.getByLabel("Recent projects")).toHaveValue("fresh");
  await expect(page.getByLabel("Project name")).toHaveValue("Garden");
});

/* ---------- connection ---------- */

check("a session that expires while the window reconnects is renewed instead of hanging", async ({ page, service, open }) => {
  service.state.runs = [waitingRun()];
  await open();
  // A save would find out first, by another way than the one checked here.
  await expect.poll(() => saves(service).length).toBeGreaterThan(0);
  await page.waitForTimeout(400);
  let expired = true;
  service.state.answer = (method, path) => {
    if (path === "/bootstrap") expired = false;
    return expired && path.startsWith("/api/") && path !== "/api/events" ? { status: 403, body: { error: "SESSION_INVALID_OR_EXPIRED" } } : undefined;
  };
  service.drop();
  // The old page waited for a lock that it held itself, and so did every later action.
  await expect.poll(() => expired, { timeout: 8000 }).toBe(false);
  await page.getByLabel("Your answer").fill("Two hours");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await expect.poll(() => service.state.requests.some(({ path }) => path.includes("/actions/"))).toBe(true);
});

for (const desktop of [true, false]) {
  check(`a refused event stream is opened again (${desktop ? "Mac window" : "browser"})`, async ({ page, service, open }) => {
    service.state.runs = [bothDrafting()];
    await open();
    service.state.streams = false;
    service.drop();
    const lost = page.getByText(/Reconnecting to the local service/);
    await expect(lost).toBeVisible();
    await page.waitForTimeout(3500);
    service.state.streams = true;
    await expect(lost).toBeHidden({ timeout: 10_000 });
    const run = bothDrafting();
    run.seq = 99;
    run.workers.claude.state = "waiting_handoff";
    service.publish(run);
    await expect(page.locator(".live-note strong")).toHaveText("Codex is writing an independent draft");
  }, { desktop });
}

check("a first reading that fails offers another try", async ({ page, service }) => {
  let broken = true;
  service.state.runs = [finishedRun("run_done", { heavy: false })];
  service.state.answer = (_method, path) => broken && path === "/api/runs" ? { status: 500, body: { error: "BROKEN" } } : undefined;
  await page.goto(service.launchUrl);
  await expect(page.getByRole("alert")).toContainText("Unable to load collaboration history");
  broken = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".run-header")).toBeVisible();
});

/* ---------- actions and dialogs ---------- */

check("an answer clicked twice is sent once, and can be sent again after a failure", async ({ page, service, open }) => {
  service.state.runs = [waitingRun()];
  const sent = () => service.state.requests.filter(({ path }) => path.includes("/actions/")).length;
  service.state.answer = (_method, path) => path.includes("/actions/") ? { delay: 300, status: 500, body: { error: "BROKEN" } } : undefined;
  await open();
  await page.getByLabel("Your answer").fill("Two hours");
  await page.getByRole("button", { name: "Answer", exact: true }).dblclick();
  await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
  await expect(page.getByRole("alert")).toBeVisible();
  assert.equal(sent(), 1);
  await expect(page.getByLabel("Your answer")).toHaveValue("Two hours");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await expect.poll(sent).toBe(2);
});

check("selecting text past the edge of a dialog keeps it open; a click beside it closes it", async ({ page, service, open }) => {
  service.state.runs = [finishedRun("run_done", { heavy: false })];
  await open();
  await page.locator(".call-log button").first().click();
  const dialog = page.getByRole("dialog");
  const text = (await dialog.locator(".document-markdown").boundingBox())!;
  await page.mouse.move(text.x + 40, text.y + 8);
  await page.mouse.down();
  await page.mouse.move(6, text.y + 8, { steps: 4 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await page.mouse.click(6, 400);
  await expect(dialog).toHaveCount(0);
});

check("an update to one review leaves every other row of history untouched", async ({ page, service, open }) => {
  const busy = bothDrafting();
  service.state.runs = [finishedRun("run_done", { heavy: false }), busy, finishedRun("run_other", { heavy: false })];
  service.state.uiState = { selectedRunId: "run_done" };
  await open();
  await page.evaluate(`{
    window.touched = [];
    new MutationObserver((list) => list.forEach(({ target }) => window.touched.push((target.nodeType === 1 ? target : target.parentElement).closest(".run-item, .reading-pane, .activity-rail")?.title || "elsewhere")))
      .observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  }`);
  busy.seq++;
  busy.workers.claude.state = "waiting_handoff";
  service.publish(busy);
  await expect(page.locator(".run-item-status").nth(1)).toHaveText("Codex · Independent drafts");
  assert.deepEqual([...new Set(await page.evaluate("window.touched") as string[])], [busy.goal!.goal]);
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
