// Real Duet UI, service, event store and project history. No provider prompts or account access.
import "./normal-memory.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import { chromiumSurface, webkitSurface } from "./scenario-surface.ts";
import { effectivePlanning, GEMINI_GATES, openPoints, withdrawnPoints, type CouncilPreview, type CriticPort } from "@collab/contracts";
import { councilId, digest } from "@collab/kernel";
import { createCollabServer } from "../packages/service/src/server.ts";
import type { PlanningCall } from "../packages/service/src/planning-runner.ts";
import {
  councilFixture,
  criticText,
  fakeCritic,
  finding,
  changedBody,
  type Scenario
} from "../packages/service/test/council-fixture.ts";
import { fixturePort } from "../packages/service/test/planning-fixture.ts";

const roundReply = (final: Trial["final"], round: number) => Array.isArray(final) ? final[round] : final;
interface Trial {
  name: string;
  primary?: Scenario;
  mode?: "opt-out" | "disagree" | "cancel" | "connection" | "no allowance" | "failed check" | "drift";
  critique?: object;
  /** Gemini's reply to its final check, or to the check after each round. */
  final?: object | object[];
  xhigh?: boolean;
  fable?: boolean;
  revised?: boolean;
  error?: RegExp;
  expected: [number, number]; // Automated Gemini calls and primary reconsideration calls
}
const minor = { ...finding, severity: "minor" };
const resolved = {
  verdicts: [{ id: "F1", verdict: "addressed", reason: "Recovery is covered." }],
  concerns: []
};
const cases: Trial[] = [
  {
    name: "Clean critique after first connection check",
    mode: "connection",
    critique: { findings: [] },
    expected: [1, 0]
  },
  { name: "Minor advice only", critique: { findings: [minor] }, expected: [1, 0] },
  { name: "Opus approves a revised answer", revised: true, final: resolved, expected: [2, 5] },
  {
    name: "Fable and Neon Extra High with final dissent",
    revised: true,
    xhigh: true,
    fable: true,
    expected: [3, 10]
  },
  {
    name: "Gemini accepts the second correction",
    revised: true,
    final: [{ ...resolved, verdicts: [{ id: "F1", verdict: "disputed", reason: "Still not covered." }] }, resolved],
    expected: [3, 10]
  },
  { name: "Both reviewers independently reaffirm", primary: { reject: true }, expected: [3, 4] },
  {
    name: "Gemini only repeats a rejected point",
    primary: { reject: true },
    final: { verdicts: [{ id: "F1", verdict: "disputed", reason: "Still not covered.", newReason: "" }], concerns: [] },
    expected: [2, 2]
  },
  { name: "Gemini concedes a rejected point", primary: { reject: true }, final: resolved, expected: [2, 2] },
  {
    name: "Mixed severities with one public decision",
    critique: { findings: [finding, { ...minor, id: "F2" }] },
    final: {
      ...resolved,
      verdicts: [...resolved.verdicts, { id: "F2", verdict: "uncertain", reason: "Still open." }]
    },
    revised: true,
    expected: [2, 5]
  },
  { name: "Agreed unresolved response keeps the original", primary: { unchanged: true }, expected: [3, 10] },
  {
    name: "Refusal prevents the final send",
    primary: { refuse: true },
    error: /did not agree/,
    expected: [1, 10]
  },
  {
    name: "Two rounds and one repair per reviewer reach the 15-call ceiling",
    primary: { recover: true },
    revised: true,
    expected: [3, 12]
  },
  {
    name: "Repeated invalid primary output stops work",
    primary: { fail: "claude" },
    error: /invalid/,
    expected: [1, 3]
  },
  {
    name: "Invented citation rejected",
    critique: {
      findings: [{ ...finding, references: [{ id: "document", quote: "fabricated quote", omission: "" }] }]
    },
    error: /cited/,
    expected: [1, 0]
  },
  {
    name: "Stale packet reference rejected",
    critique: { reference: "wrong" },
    error: /packet or phase/,
    expected: [1, 0]
  },
  {
    name: "Potential secret blocked before disclosure",
    primary: { body: "Synthetic password=abcdef123456" },
    error: /privacy/,
    expected: [0, 0]
  },
  {
    name: "Missing Gemini allowance blocks dispatch",
    mode: "no allowance",
    error: /allowance/,
    expected: [0, 0]
  },
  {
    name: "Failed synthetic check stops before the critique",
    mode: "failed check",
    error: /connection check failed/,
    expected: [0, 0]
  },
  {
    name: "Changed account binding stops the final send",
    mode: "drift",
    error: /session changed/,
    revised: true,
    expected: [1, 5]
  },
  {
    name: "Missing final verdict keeps the reapproved answer",
    final: { verdicts: [] },
    error: /required fields/,
    revised: true,
    expected: [2, 5]
  },
  { name: "Cancel an in-flight Gemini critique", mode: "cancel", expected: [1, 0] },
  { name: "Deep review with automatic Council off", mode: "opt-out", expected: [0, 0] },
  { name: "Deep disagreement never starts Council", mode: "disagree", expected: [0, 0] }
];

const home = realpathSync(mkdtempSync(join(tmpdir(), "duet-scenarios-")));
const folders = ["one", "two"].map((dir) => join(home, dir, "Practice"));
for (const folder of folders) mkdirSync(folder, { recursive: true });
const report: {
  name: string;
  passed: boolean;
  observedState: string;
  gemini: number;
  reconsiderations: number;
  checks: number;
}[] = [];
// Reopen the same isolated database between scenarios. Two unrelated
// projects deliberately share the same display name.
const history = new Map<string, string[]>();
const saved = new Map<string, string>();
const geminiHistory = new Map<string, string[]>();
const surface = await (process.argv.includes("--webkit") ? webkitSurface() : chromiumSurface());
const q = JSON.stringify;
const shown = `const shown = (e) => e && e.getClientRects().length > 0;`;
/** Clicks the visible button with exactly this name, waiting for it. */
const press = (name: string) =>
  expect.poll(() => surface.eval(`${shown}
    const found = [...document.querySelectorAll('button')].find(b => shown(b) && !b.disabled &&
      (b.getAttribute('aria-label') ?? b.textContent).trim().replace(/\\s+/g, ' ') === ${q(name)});
    found?.click(); return Boolean(found)`)).toBe(true);
/** Sets a named form field the way typing or choosing would. */
const set = (name: string, value: string) =>
  expect.poll(() => surface.eval(`${shown}
    const field = [...document.querySelectorAll('[name="${name}"]')].find(shown);
    if (!field) return false;
    field.value = ${q(value)};
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    return true`)).toBe(true);
/** Ticks or clears a named box or radio button. */
const tick = (selector: string, on = true) =>
  expect.poll(() => surface.eval(`const field = document.querySelector(${q(selector)});
    if (!field) return false;
    if (field.checked !== ${on}) field.click();
    return field.checked === ${on}`)).toBe(true);
const texts = (selector: string) =>
  surface.eval<string[]>(`return [...document.querySelectorAll(${q(selector)})].map(e => e.textContent)`);
try {
  for (const [index, t] of cases.entries()) {
    const folder = folders[index % folders.length]!;
    const calls: PlanningCall[] = [];
    const sent: CouncilPreview[] = [];
    const test = fakeCritic([]);
    let checks = 0;
    const critic: CriticPort = {
      async inspect(effort) {
        const info = await test.inspect(effort);
        if (t.mode === "no allowance") info.blockers.push(GEMINI_GATES.quota);
        if (t.mode === "drift" && sent.length) info.fingerprint = digest("changed");
        if ((t.mode === "connection" || t.mode === "failed check") && !checks) delete info.synthetic;
        return info;
      },
      async synthetic(effort, fingerprint) {
        checks++;
        assert.equal(fingerprint, digest(effort));
        if (t.mode === "failed check") throw new Error("Fixture connection failure");
        return test.inspect(effort);
      },
      async call(packet, _, signal) {
        sent.push(packet);
        if (t.mode === "cancel")
          await new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
          );
        return {
          identity: {
            model: packet.model,
            effort: packet.effort,
            reported: { model: packet.model, effort: packet.effort }
          },
          output: criticText(packet, packet.phase === "critique" ? t.critique : roundReply(t.final, sent.length - 2))
        };
      }
    };
    const stateFile = join(home, "fixture.sqlite");
    const app = createCollabServer({
      stateFile,
      critic,
      uiDirectory: surface.uiDirectory,
      // Configured as the app configures it.
      ...(surface.name === "webkit" ? { desktop: true, planningOnly: true, serialReviews: true } : {}),
      planning: {
        codexBinary: "/unused",
        portFactory: () =>
          t.mode === "disagree" ? fixturePort({ disagree: true }) : councilFixture(calls, t.primary)
      }
    });
    const actions: string[] = [];
    app.server.on("request", (request) => {
      if (request.method === "POST" && request.url?.includes("/council/")) actions.push("Unexpected Council action");
    });
    try {
      const address = await app.listen();
      await surface.open(address.launchUrl);
      /** Projects and the titles listed under each, by the project's folder. */
      const listed = () =>
        surface.eval<Array<[string, string[]]>>(`return [...document.querySelectorAll('.project-group')].map(group => [
          group.querySelector('.project-row').getAttribute('title'),
          [...group.querySelectorAll('.run-item')].map(row => row.getAttribute('title')).sort()])`);
      const checkHistory = async (entries = history) => {
        const expected = [...entries].map(([path, titles]) => [path, [...titles].sort()]).sort();
        await expect.poll(async () => (await listed()).sort()).toEqual(expected);
        for (const [id, hash] of saved) assert.equal(digest(app.store.projection(id)), hash);
      };
      if (index > 0) {
        await checkHistory();
        await press("New collaboration");
      }
      const brief = "Review practice plan " + (index + 1) + ".";
      await set("goal", brief);
      await set("workspace", folder);
      await tick('input[name="planningProfile"][value="deep"]');
      await expect.poll(() => surface.eval(`return document.querySelector('[name="autoCouncil"]')?.checked`)).toBe(true);
      assert.match((await texts("#automatic-summary"))[0]!, /No per-answer cutoff/);
      if (t.mode === "opt-out") await tick('[name="autoCouncil"]', false);
      // Chosen each time, because the model of the last review is filled in.
      await set("claudeModel", t.fable ? "claude-fable-5-2" : "claude-opus-5-6");
      if (t.xhigh) await set("councilEffort", "xhigh");
      await press("Start collaboration");
      const sourceId = () =>
        app.store
          .listRunIds()
          .find((id) => !saved.has(id) && app.store.projection(id).goal?.workflow === "planning");
      await expect
        .poll(() => sourceId() && app.store.projection(sourceId()!).state)
        .toBe(t.mode === "disagree" ? "completed_disagreement" : "completed_consensus");
      const source = app.store.projection(sourceId()!);
      const original = source.planning!.documents.at(-1)!;
      const child = councilId(source.runId, original.revision);
      const get = () => app.store.projection(child);
      const linked = t.mode !== "opt-out" && t.mode !== "disagree";
      const expectedState = t.mode === "no allowance" ? "waiting_user" : t.error ? "failed" : t.mode === "cancel" ? "cancelled" : "completed_consensus";
      if (linked) {
        await expect.poll(() => surface.eval(`return new URLSearchParams(location.search).get("run")`)).toBe(child);
        if (t.mode === "cancel") {
          await expect.poll(() => sent.length).toBe(1);
          await press("Cancel");
        }
        await expect.poll(() => get().state).toBe(expectedState);
        const run = get(),
          c = run.council!;
        assert.equal(run.goal!.workspace, source.goal!.workspace);
        assert.equal(run.goal!.council?.version, 3);
        for (const attempt of c.attempts)
          assert.equal(attempt.deadline, null);
        assert.equal(run.goal!.planningModels?.claude?.model, t.fable ? "claude-fable-5-2" : "claude-opus-5-6");
        if (t.mode === "no allowance") {
          assert.equal(c.paused, true);
          assert.equal(c.subscriptionPause?.resetAt, null);
          await expect.poll(async () => (await texts(".council")).join(" ")).toMatch(/Subscription allowance is unavailable/);
        } else if (t.error) assert.match(c.reason!, t.error);
        assert.equal(c.attempts.length, t.expected[0] + t.expected[1]);
        assert.equal(
          c.usedMs,
          c.attempts.reduce((n, a) => n + a.durationMs!, 0)
        );
        const rounds = [...(c.earlier ?? []), c];
        const body = effectivePlanning(run)!.documents[0]!.body;
        assert.equal(body, !t.revised ? original.body : rounds.length > 1 ? `${changedBody} Round ${rounds.length}.` : changedBody);
        if (t.expected[0] >= 2) {
          assert.equal(c.outcome?.confirmed, true);
          assert.equal(sent[1]!.phase, "final");
          assert(sent[1]!.message.includes(t.revised ? changedBody : original.body));
          if (!t.error) assert.deepEqual(c.final?.verdicts, JSON.parse(criticText(sent.at(-1)!, roundReply(t.final, sent.length - 2))).verdicts);
        }
        if (calls.length >= 2 && !t.primary?.recover && calls[1]!.key === "respond:claude")
          assert.deepEqual(calls[0]!.prompt, calls[1]!.prompt);
        for (const packet of sent) {
          assert.equal(packet.effort, t.xhigh ? "xhigh" : "high");
          assert.deepEqual(packet.evidence, []);
          assert(!packet.message.includes(folder));
        }
        saved.set(child, digest(run));
        await surface.reload();
        await expect.poll(() => surface.eval(
          `return [...document.querySelectorAll('a, button')].some(e => /Return to source/.test(e.textContent))`)).toBe(true);
        await expect.poll(async () => (await texts(".gemini-history > details")).length).toBe(sent.length);
        // What stays open and what was given up are listed apart from what was corrected.
        await expect.poll(async () => [(await texts(".council-open li")).length, (await texts(".council-withdrawn li")).length])
          .toEqual([openPoints(c).length, withdrawnPoints(c).length]);
        const early = (await texts(".council-open")).join("").includes("another round was not started");
        assert.equal(early, t.name === "Gemini only repeats a rejected point");
        if (t.name === "Gemini concedes a rejected point") assert.equal(withdrawnPoints(c).length, 1);
        const confirmations = c.attempts.filter((a) => a.role === "gemini" && a.identity?.reported);
        await expect.poll(async () =>
          (await texts(".council-log")).join("").split(/Antigravity confirmed these settings for the session/).length - 1)
          .toBe(confirmations.length);
        for (const [i, packet] of sent.entries()) {
          const session = `document.querySelectorAll('.gemini-history > details')[${i}]`;
          await surface.eval(`const session = ${session}; session.querySelector(':scope > summary').click();
            [...session.querySelectorAll('summary')].find(e => e.textContent.trim() === 'Exact review request')?.click(); return true`);
          const content = () => surface.eval<string>(`return ${session}.textContent`);
          await expect.poll(content).toContain(packet.model);
          await expect.poll(() => surface.eval(`return ${session}.querySelector('pre')?.textContent`)).toBe(packet.message);
          const valid = c.attempts.filter((a) => a.role === "gemini")[i]!.status === "ok";
          const reply = !valid ? "No validated reply"
            : packet.phase === "final" ? rounds[i - 1]!.final!.verdicts[0]!.reason : rounds[0]!.findings?.[0]?.issue ?? "No findings.";
          await expect.poll(content).toContain(reply);
        }
        if (sent.length) geminiHistory.set(folder, [...(geminiHistory.get(folder) ?? []), brief]);
        assert.deepEqual(get(), run);
        app.store.verifyHashChain(child);
      } else {
        await surface.reload();
        await expect.poll(() => surface.eval(`return document.querySelector('.run-item-selected')?.getAttribute('title')`)).toBe(brief);
        assert.equal(get().goal, null);
      }
      assert.equal(source.goal?.workspace, folder);
      saved.set(source.runId, digest(source));
      history.set(folder, [...(history.get(folder) ?? []), brief, ...(linked ? [brief] : [])]);
      await checkHistory();
      const filter = () => surface.eval(
        `[...document.querySelectorAll('button')].find(b => /Gemini history/.test(b.textContent)).click(); return true`);
      const search = (value: string) => surface.eval(`const box = document.querySelector('input[type="search"]');
        box.value = ${q(value)}; box.dispatchEvent(new Event('input', { bubbles: true })); return true`);
      await filter();
      await checkHistory(geminiHistory);
      await search("Antigravity");
      await checkHistory(geminiHistory);
      await search("");
      await filter();
      await checkHistory();
      assert.deepEqual(app.store.projection(source.runId), source);
      app.store.verifyHashChain(source.runId);
      assert.deepEqual([sent.length, calls.length], t.expected);
      assert.equal(checks, t.mode === "connection" || t.mode === "failed check" ? 1 : 0);
      assert.deepEqual([...actions, ...(await surface.errors())], []);
      report.push({
        name: t.name,
        passed: true,
        observedState: linked ? get().state : source.state,
        gemini: sent.length,
        reconsiderations: calls.length,
        checks
      });
      console.log("PASS", index + 1, t.name);
    } catch (error) {
      console.error("FAIL", index + 1, t.name);
      throw error;
    } finally {
      await surface.closePage();
      await app.close();
    }
  }
  const summary = {
    suite: "automatic-council",
    passed: report.length,
    liveModelStarts: 0,
    sameNameProjects: history.size,
    restarts: cases.length - 1,
    verifiedRecords: saved.size,
    geminiReviews: [...geminiHistory.values()].flat().length,
    providers: "deterministic fixtures",
    engine: surface.name === "webkit" ? "WebKit in the packaged test app" : "Chromium",
    checkedAt: new Date().toISOString(),
    scenarios: report
  };
  const out = resolve("artifacts/verification");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, surface.name === "webkit" ? "automatic-council-scenarios-webkit.json" : "automatic-council-scenarios.json"), JSON.stringify(summary, null, 2) + "\n", {
    mode: 0o600
  });
  console.log("RESULT", summary.passed, surface.name, "scenarios passed with zero live model starts.");
} finally {
  await surface.close();
  rmSync(home, { recursive: true, force: true });
}
