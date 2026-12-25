/**
 * Screenshots of the main interface states, for reviewing layout changes.
 * Deterministic fixtures, temporary state, zero model calls.
 *
 *   npm run build
 *   PLAYWRIGHT_BROWSERS_PATH=.playwright node --import tsx tools/ux-shots.ts <output folder>
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "@playwright/test";
import { createCollabServer } from "../packages/service/src/server.ts";
import { fixturePort } from "../packages/service/test/planning-fixture.ts";
import { councilFixture, fakeCritic } from "../packages/service/test/council-fixture.ts";
import { mockService } from "../packages/ui/test/mock-service.ts";
import { bothDrafting, finishedRun, waitingRun } from "../packages/ui/test/projections.ts";

const out = resolve(process.argv[2] ?? "artifacts/ux-shots");
mkdirSync(out, { recursive: true });
const root = realpathSync(mkdtempSync(join(tmpdir(), "quorum-ux-shots-")));
const mode = { clarify: false, reject: true, delay: 0 };
const app = createCollabServer({
  stateFile: join(root, "events.sqlite"),
  uiStateFile: join(root, "ui-state.json"),
  uiDirectory: resolve("packages/ui/dist"),
  directoryPicker: async () => root,
  critic: fakeCritic([]),
  // The review must not pause because this Mac happens to be busy.
  memoryPressure: async () => "green",
  planning: {
    codexBinary: "/unused",
    portFactory: () => {
      // The council fixture answers every phase of a Gemini review.
      const port = fixturePort();
      const council = councilFixture([]);
      let reviewingCouncil = false;
      return {
        ...port,
        async call(input) {
          await new Promise((done) => setTimeout(done, mode.delay));
          // Read the switches per call: a port can outlive the run that made it.
          reviewingCouncil ||= input.authorization.kind === "council";
          return reviewingCouncil ? council.call(input)
            : fixturePort({ clarify: mode.clarify, reject: mode.reject }).call(input);
        },
      };
    },
  },
});
const address = await app.listen();
const held = await mockService({ runs: [bothDrafting(), finishedRun("run_done"), waitingRun()] });
const browser = await chromium.launch();
const problems: string[] = [];
const errors: string[] = [];
try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, reducedMotion: "reduce", colorScheme: "light" });
  // Show the page as the Mac app shows it.
  // A string, so the TypeScript loader cannot add helpers the page does not have.
  await context.addInitScript("window.webkit = { messageHandlers: { quorum: { postMessage: async () => ({}) } } };");
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(address.launchUrl);
  const goal = page.getByLabel("What would you like help answering, deciding, or planning?");
  await goal.waitFor();

  async function shot(name: string, options: { full?: boolean; schemes?: ("light" | "dark")[] } = {}) {
    for (const scheme of options.schemes ?? ["light"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(out, `${name}-${scheme}.png`), fullPage: options.full ?? false });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 1) problems.push(`${name} ${scheme}: horizontal overflow ${overflow}px`);
      const axe = await new AxeBuilder({ page: page as any }).analyze();
      for (const violation of axe.violations)
        problems.push(`${name} ${scheme}: ${violation.impact} ${violation.id} ${violation.nodes.map((n) => n.target.join(" ")).slice(0, 4).join(", ")}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  const size = (width: number, height: number) => page.setViewportSize({ width, height });
  const newBrief = async () => {
    await page.getByRole("button", { name: "New collaboration", exact: true }).click();
    await goal.waitFor();
  };
  const start = () => page.getByRole("button", { name: /^Start collaboration$/ }).click();
  const top = () => page.evaluate(() => { window.scrollTo(0, 0); document.querySelector(".main")?.scrollTo(0, 0); });

  await shot("01-first-run", { schemes: ["light", "dark"] });
  await size(720, 520);
  await shot("02-first-run-min", { full: true });
  await size(390, 844);
  await shot("03-first-run-phone", { full: true });
  await size(1180, 820);

  await goal.fill("Plan the migration of our team wiki\nKeep the old links working\nFinish within two weeks with one person working part time on it, and write down how to roll back if search quality drops.");
  await page.getByText("Context and limits", { exact: true }).click();
  await page.getByRole("radio", { name: "Deep review" }).check();
  await shot("04-composer-deep", { full: true });
  await page.getByRole("radio", { name: "Standard" }).check();
  await page.getByText("Context and limits", { exact: true }).click();

  mode.delay = 2500;
  await start();
  await page.locator(".run-header").waitFor();
  await page.waitForTimeout(3200);
  await shot("05-running", { schemes: ["light", "dark"] });
  await size(720, 520);
  await top();
  await shot("06-running-min", { full: true });
  await size(1180, 820);
  mode.delay = 0;
  await page.getByText("Ready for your consideration", { exact: true }).waitFor({ timeout: 40_000 });
  await top();
  await shot("07-finished", { schemes: ["light", "dark"] });
  await shot("08-finished-full", { full: true });
  await size(720, 520);
  await top();
  await shot("09-finished-min");
  await shot("09-finished-min-full", { full: true });
  await size(1180, 820);

  mode.clarify = true;
  await newBrief();
  await shot("10-composer-dialog");
  await goal.fill("Choose a practice schedule for learning the cello.");
  await start();
  await page.getByRole("heading", { name: "A decision needs your input" }).waitFor();
  await top();
  await shot("11-needs-attention", { schemes: ["light", "dark"] });
  mode.clarify = false;

  mode.reject = false;
  await newBrief();
  await goal.fill("Decide how to recover the reporting service\nafter a failed deployment");
  await page.getByRole("radio", { name: "Deep review" }).check();
  await start();
  await page.getByText("Council activity").waitFor({ timeout: 40_000 });
  await page.waitForTimeout(2500);
  await top();
  await shot("12-council", { schemes: ["light", "dark"] });
  await shot("13-council-full", { full: true });
  await size(720, 520);
  await top();
  await shot("13-council-min-full", { full: true });
  await size(1180, 820);

  await newBrief();
  await page.keyboard.press("Escape");
  const search = page.getByLabel("Search projects and tasks");
  await top();
  await shot("14-history");
  await search.fill("Plan the migration of our team wiki\nKeep the old links working");
  await shot("15-search-title");
  await search.fill("nothing matches this");
  await shot("16-search-empty");
  await search.fill("");
  await page.getByRole("button", { name: /Needs attention/ }).click();
  await shot("17-attention-filter");
  await page.getByRole("button", { name: /Needs attention/ }).click();
  await size(390, 844);
  await top();
  await page.locator(".history-toggle").click();
  await shot("18-history-phone", { full: true });
  await size(1180, 820);
  await page.getByRole("button", { name: /How .* works/ }).click();
  await shot("19-guide");
  await page.keyboard.press("Escape");

  // States that pass too quickly in the real service to be photographed.
  held.state.uiState = { selectedRunId: "run_both" };
  await page.goto(held.launchUrl);
  await page.getByText("Codex and Claude are writing", { exact: false }).first().waitFor();
  await shot("20-both-working", { schemes: ["light", "dark"] });
  await size(720, 520);
  await top();
  await shot("20-both-working-min", { full: true });
  await size(1180, 820);
  held.send("system", { ...held.state.system, degraded: true, serializeAgents: true, admitHeavyWork: false,
    lastSample: { rssBytes: 1, memoryPressure: "red", eventLoopLagMs: 0 } });
  await page.locator(".banner-warn").waitFor();
  await shot("21-low-memory");
  held.send("system", held.state.system);
  await page.locator(".run-item").nth(1).click();
  await page.locator(".call-log button").first().click();
  await shot("22-contribution");
  await page.keyboard.press("Escape");
  held.state.streams = false;
  held.drop();
  await page.getByText(/Reconnecting to the local service/).waitFor();
  await shot("23-connection-lost", { schemes: ["light", "dark"] });
} catch (error) {
  console.error(app.store.listRunIds().map((id) => {
    const run = app.store.projection(id);
    return { state: run.state, actions: run.actions.map((a) => a.title + ": " + a.body), status: run.planning?.status, steps: run.planning?.steps.map((s) => s.key) };
  }));
  for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: join(out, "failure.png"), fullPage: true });
  throw error;
} finally {
  await browser.close();
  await held.close();
  await app.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`Screenshots in ${out}`);
console.log(problems.length ? problems.join("\n") : "No overflow or accessibility violations.");
if (errors.length) console.log("Page errors:\n" + errors.join("\n"));
