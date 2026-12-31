// Walks through what a person does around a review: their own document, a review
// left alone, longer answers, saved copies, remembered choices and the hand-off.
// Deterministic fixtures; no model is called and no other app is opened.
//
//   npm run verify:everyday
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Page } from "@playwright/test";
import { DECIDED_FOR_YOU } from "@collab/contracts";
import { createCollabServer } from "../packages/service/src/server.ts";
import { fixturePort } from "../packages/service/test/planning-fixture.ts";

const shots = resolve("artifacts/everyday/browser");
mkdirSync(shots, { recursive: true });
const root = realpathSync(mkdtempSync(join(tmpdir(), "everyday-browser-")));
const library = join(root, "Answers");
const project = join(root, "project");
for (const folder of [library, project]) mkdirSync(folder);

const links: string[] = [];
const revealed: string[] = [];
const purposes: string[] = [];
let fixture: Parameters<typeof fixturePort>[0] = {};
const app = createCollabServer({
  memoryPressure: async () => "green",
  stateFile: join(root, "events.sqlite"),
  uiDirectory: resolve("packages/ui/dist"),
  directoryPicker: async (purpose) => { purposes.push(purpose); return purpose === "save" ? library : project; },
  openLink: async (url) => { links.push(url); },
  reveal: async (path) => { revealed.push(path); },
  planning: {
    codexBinary: "/unused",
    portFactory: () => {
      const port = fixturePort(fixture);
      return { ...port, async call(call) {
        const response: any = await port.call(call);
        if (call.prompt.includes("The person is away") && response.output.result?.assumptions) {
          response.output.result.assumptions.push(`${DECIDED_FOR_YOU} five hours a week are available.`);
        }
        return response;
      } };
    },
  },
});
const address = await app.listen();
const browser = await chromium.launch({ headless: true });
const errors: string[] = [];

async function check(page: Page, name: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
    const { violations } = await new AxeBuilder({ page: page as any }).analyze();
    assert.deepEqual(violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")).map((v) => [v.id, v.nodes.map((n) => n.target)]), [], `${name} ${colorScheme}`);
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`), fullPage: true });
  }
  await page.emulateMedia({ colorScheme: "light" });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `${name}: ${overflow}px too wide on a phone`);
  await page.screenshot({ path: join(shots, `${name}-phone.png`), fullPage: true });
  await page.setViewportSize(size);
}

try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const ready = () => page.getByText("Ready for your consideration", { exact: true }).waitFor({ timeout: 20_000 });
  await page.goto(address.launchUrl);
  await page.getByRole("heading", { name: "New collaboration" }).waitFor();

  // The person's own document, from a file.
  fixture = { reject: true };
  await page.getByLabel("A document I have").check();
  assert.equal(await page.getByRole("radiogroup", { name: "Review mode" }).count(), 0);
  await page.getByRole("button", { name: "Start review" }).click();
  assert.equal(app.store.listRunIds().length, 0, "an empty document must not start");
  await page.setInputFiles('input[type="file"]', { name: "scan.pdf", mimeType: "application/pdf", buffer: Buffer.from([0x25, 0x50, 0xff, 0xfe, 0]) });
  await page.getByText("is not a plain text or Markdown file").waitFor();
  // A long document gets the longer limit.
  await page.getByText("Context and limits").click();
  await page.locator('[name="documentText"]').fill("word ".repeat(1_200));
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[name="maxDurationMinutes"]')!.value === "");
  // A longer paste is refused, never cut short.
  await page.locator('[name="documentText"]').fill("x".repeat(100_001));
  await page.getByRole("button", { name: "Start review" }).click();
  await page.getByText("This document is too long.").waitFor();
  await page.setInputFiles('input[type="file"]', { name: "garden.md", mimeType: "text/markdown", buffer: Buffer.from("# Garden plan\n\nDig the beds in March.\n\nPlant everything in one weekend.\n") });
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[name="documentName"]')!.value === "garden.md");
  await check(page, "composer-document");
  await page.getByRole("button", { name: "Start review" }).click();
  await ready();
  await page.getByRole("heading", { name: "Garden plan" }).first().waitFor();
  await page.getByText("What changed in your document").waitFor();
  await page.getByRole("heading", { name: "How objections were handled" }).waitFor();
  assert.equal(await page.getByText("Raised by Claude").count(), 1);
  assert.ok(!(await page.getByText("Practical next steps").count()));
  await page.getByText("Document review", { exact: false }).first().waitFor();
  await check(page, "result-document");
  for (const label of ["First review", "Suggested changes", "Check of the changes"]) await page.locator(".activity, aside").getByText(label).first().waitFor();
  assert.equal(await page.getByText("Final review").count(), 0);
  await page.getByLabel("Document revision").selectOption("1");
  await page.getByText("Written by you").waitFor();
  assert.equal(await page.locator(".objection-quote").innerText(), "Plant everything in one weekend.");
  await page.getByLabel("Document revision").selectOption("2");
  await page.getByRole("button", { name: "Copy answer" }).click();
  await page.getByText("Copied", { exact: true }).waitFor();
  assert.equal(await clipboard(), "# Garden plan\n\nDig the beds in March.\n\nPlant everything in one weekend. Two short sessions per week are enough.");

  // A change that leaves a problem says so before the text, and wrapped lines and italics read as written.
  fixture = { alwaysReject: true };
  await page.getByRole("button", { name: "New collaboration" }).click();
  await page.getByRole("dialog").getByLabel("A document I have").check();
  await page.getByRole("dialog").locator('input[type="file"]').setInputFiles({ name: "wrapped.md", mimeType: "text/markdown", buffer: Buffer.from(
    "# Wrapped plan\n\n- *Small beds:* dig these in March when the ground is soft enough,\n  and leave 2 * 3 metres free.\n\nWater the beds each evening in the dry weeks of early\nsummer, and stop in September.\n") });
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[role="dialog"] [name="documentName"], dialog [name="documentName"]')?.value === "wrapped.md");
  await page.getByRole("dialog").getByRole("button", { name: "Start review" }).click();
  await page.locator(".still-open").getByText("Claude: The schedule exceeds the available time.").waitFor({ timeout: 20_000 });
  const body = page.locator(".document > .document-markdown");
  assert.equal(await body.locator("li").innerText(), "Small beds: dig these in March when the ground is soft enough, and leave 2 * 3 metres free.");
  assert.equal(await body.locator("li em").innerText(), "Small beds:");
  assert.match(await body.locator("p").last().innerText(), /early summer, and stop/);
  assert.equal(await page.getByText("Remaining questions and disagreements").count(), 0);
  const widths = await page.locator(".doc-sections > *").evaluateAll((all) => all.map((one) => Math.round(one.getBoundingClientRect().width / one.parentElement!.getBoundingClientRect().width * 100)));
  assert.deepEqual([...new Set(widths)], [100], "each box takes the full width under a document of one's own");
  await check(page, "result-document-open");
  await page.getByLabel("Document revision").selectOption("1");
  assert.equal(await page.locator(".still-open").count(), 0);

  // A long plan, left alone, saved to a folder.
  fixture = {};
  await page.getByRole("button", { name: "New collaboration" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("What would you like help answering, deciding, or planning?").fill("Plan my move.");
  await sheet.getByRole("radio", { name: "Quick" }).check();
  await sheet.getByRole("radio", { name: "Full plan" }).check();
  await sheet.getByLabel("Claude effort").selectOption("medium");
  await sheet.getByLabel("Keep going without me").check();
  await sheet.getByText("Context and limits").click();
  assert.match(await sheet.locator(".limits-summary").innerText(), /No time limit/);
  await sheet.getByRole("group", { name: "Save finished answers to a folder" }).getByRole("button", { name: "Choose folder…" }).click();
  await sheet.getByText(library, { exact: true }).waitFor();
  await check(page, "composer-plan");
  await sheet.getByRole("button", { name: "Start collaboration" }).click();
  await page.getByRole("heading", { name: "Plan my move." }).waitFor();
  await ready();
  const decided = page.locator(".decided");
  await decided.getByText("Five hours a week are available.").waitFor();
  await page.locator(".saved-note").waitFor();
  const [saved] = readdirSync(library);
  assert.match(saved!, /^\d{4}-\d\d-\d\d A practical starting plan\.md$/);
  assert.match(readFileSync(join(library, saved!), "utf8"), /Decided for you: five hours/);
  await page.locator(".saved-note").getByRole("button", { name: "Show in Finder" }).click();
  await page.getByRole("button", { name: "Export Markdown", exact: true }).click();
  await page.locator(".export-note").getByRole("button", { name: "Show in Finder" }).click();
  await page.waitForTimeout(100);
  assert.deepEqual(revealed.map((path) => path.startsWith(library)), [true, false]);
  await page.getByRole("button", { name: "Copy answer" }).click();
  await page.getByText("Copied", { exact: true }).waitFor();
  assert.match(await clipboard(), /^# A practical starting plan\n[^]*## Next steps\n[^]*## Assumptions\n[^]*Decided for you/);
  await check(page, "result-plan");

  // Hand it on.
  await page.getByRole("button", { name: "Start building" }).click();
  await sheet.getByRole("button", { name: "Choose folder…" }).click();
  await sheet.getByRole("button", { name: "Save plan and open Claude Desktop" }).click();
  await sheet.getByText("Plan saved as").waitFor();
  await check(page, "start-building");
  await sheet.getByRole("button", { name: "Copy instruction" }).click();
  await sheet.getByText("Copied", { exact: true }).waitFor();
  assert.equal(await clipboard(), new URL(links[0]!).searchParams.get("q"));
  assert.deepEqual(readdirSync(project), ["Plan - A practical starting plan.md"]);
  await sheet.getByRole("button", { name: "Close start building" }).click();

  // The next review starts from the last choices, but is not left alone by itself.
  await page.reload();
  await page.getByRole("button", { name: "New collaboration" }).click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('dialog[open] [name="planningLength"][value="full"]')?.checked);
  assert.ok(await sheet.getByRole("radio", { name: "Quick" }).isChecked());
  assert.equal(await sheet.getByLabel("Claude effort").inputValue(), "medium");
  assert.ok(!(await sheet.getByLabel("Keep going without me").isChecked()));
  assert.ok(await sheet.getByLabel("A question or goal").isChecked());
  assert.deepEqual(purposes, ["save", "build"]);
  assert.deepEqual(errors, []);
  writeFileSync(join(shots, "result.json"), JSON.stringify({ kind: "deterministic browser fixtures", modelStarts: 0, passed: true }, null, 2) + "\n");
  console.log("RESULT everyday-browser passed; zero model starts");
} finally {
  await browser.close();
  await app.close();
}
