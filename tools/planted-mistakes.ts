/**
 * Do two different models find more mistakes than the same model twice, and does
 * the review checklist help? Real plans are reviewed twice each, as they are and
 * with mistakes planted in them, by each model with and without the checklist.
 *
 *   --dir <folder>             holds cases.json: [{ id, source, text, mistakes: [{ id, kind, what, find, replace }] }]
 *   (nothing else)             writes the documents and the list of calls; calls no model
 *   --live --max-calls <n>     makes the calls that have not been made; never more than n in all
 *          --only codex|claude  leaves the other one alone
 *   --blind                    writes the findings in a random order, without who made them
 *   --score                    reads ratings.json and prints the result
 *
 * A call is written down before it is sent and is never sent again, so a stop,
 * a failure or a second start cannot go over the limit. The one exception is a
 * line { id, neverSent } added to sent.jsonl by hand, with the reason, for a call
 * that was shown never to have reached a provider.
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { codexBinary } from "@collab/adapters";
import { COMPOSER_CLAUDE_MODEL, DEFAULT_PLANNING_EFFORT, PROVIDER_ROLES, type PlanningObjection, type PlanningProjection, type ProviderRole } from "@collab/contracts";
import { applyEdits, suppliedDocument } from "@collab/kernel";
import { planningPrompt, planningSchema, realPlanningPort, type PlanningPort } from "../packages/service/src/planning-runner.ts";

export interface Mistake { id: string; kind: string; what: string; find: string; replace: string }
export interface Case { id: string; source: string; text: string; mistakes: Mistake[] }
export interface Review { id: string; case: string; flawed: boolean; role: ProviderRole; checklist: boolean }
export interface Finding { key: string; severity: string; issue: string; correction: string; quote?: string; missing?: string }
export interface Rating { /** The planted mistake it describes. */ mistake?: string; /** A problem the plan really has. */ real?: boolean }

const BRIEF = "Check this plan before someone carries it out. Find mistakes, gaps and contradictions that would make it fail or mislead them. It is an excerpt: a section it refers to but does not include exists elsewhere and is not a gap.";

export const flawedText = (item: Case) => applyEdits(item.text, item.mistakes.map(({ find, replace, what }) => ({ find, replace, reason: what })));
export const plannedReviews = (cases: Case[]): Review[] => cases.flatMap((item) => [false, true].flatMap((flawed) =>
  [false, true].flatMap((checklist) => PROVIDER_ROLES.map((role) => ({
    id: [item.id, flawed ? "flawed" : "clean", role, checklist ? "checklist" : "plain"].join("."), case: item.id, flawed, role, checklist,
  })))));

export function reviewPrompt(item: Case, review: Review): string {
  const document = suppliedDocument({ name: item.id, text: review.flawed ? flawedText(item) : item.text }, new Date(0).toISOString());
  const planning = { context: [], contextNotes: [], answers: [] } as unknown as PlanningProjection;
  return planningPrompt({
    goal: { goal: BRIEF, constraints: [], completionEvidence: [], planningProfile: "quick", document: { name: item.id, text: document.body } },
    planning, phase: "review", words: 0, checklist: review.checklist,
    content: { document, crossReviews: [], priorReviews: [] },
  });
}

/** What every arm found, from the ratings of single findings. */
export function score(cases: Case[], findings: Map<string, Finding[]>, ratings: Record<string, Rating>) {
  const reviews = plannedReviews(cases);
  const all = cases.flatMap((item) => item.mistakes.map((mistake) => `${item.id}/${mistake.id}`));
  const arm = (role: ProviderRole, checklist: boolean) => {
    const own = reviews.filter((review) => review.role === role && review.checklist === checklist && findings.has(review.id));
    const found = new Set<string>();
    let falseAlarms = 0;
    let otherReal = 0;
    for (const review of own) {
      for (const finding of findings.get(review.id)!) {
        const rating = ratings[finding.key] ?? {};
        if (rating.mistake) found.add(`${review.case}/${rating.mistake}`);
        else if (rating.real) otherReal++;
        // Only on the plan as it was: in the other copy a planted mistake can cause a second complaint.
        else if (!review.flawed && finding.severity === "material") falseAlarms++;
      }
    }
    return { reviews: own.length, found, falseAlarms, otherReal };
  };
  const arms = {
    "codex plain": arm("codex", false), "codex checklist": arm("codex", true),
    "claude plain": arm("claude", false), "claude checklist": arm("claude", true),
  };
  const both = (a: keyof typeof arms, b: keyof typeof arms) => ({
    found: new Set([...arms[a].found, ...arms[b].found]).size, falseAlarms: arms[a].falseAlarms + arms[b].falseAlarms,
  });
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const pairs = [both("codex plain", "claude checklist"), both("codex checklist", "claude plain")];
  return {
    planted: all.length,
    arms: Object.fromEntries(Object.entries(arms).map(([name, { found, ...rest }]) => [name, { found: found.size, ...rest }])),
    codexTwice: both("codex plain", "codex checklist"), claudeTwice: both("claude plain", "claude checklist"),
    pair: { found: mean(pairs.map((p) => p.found)), falseAlarms: mean(pairs.map((p) => p.falseAlarms)) },
    checklist: { found: mean([arms["codex checklist"].found.size, arms["claude checklist"].found.size]), falseAlarms: mean([arms["codex checklist"].falseAlarms, arms["claude checklist"].falseAlarms]) },
    plain: { found: mean([arms["codex plain"].found.size, arms["claude plain"].found.size]), falseAlarms: mean([arms["codex plain"].falseAlarms, arms["claude plain"].falseAlarms]) },
    missedByAll: all.filter((id) => !Object.values(arms).some(({ found }) => found.has(id))),
  };
}

const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** Makes the calls that were never started, one at a time per provider. */
export async function runReviews(cases: Case[], dir: string, maxCalls: number, port: () => PlanningPort, roles: readonly ProviderRole[] = PROVIDER_ROLES): Promise<void> {
  const sent = join(dir, "sent.jsonl");
  const answers = join(dir, "answers.jsonl");
  const started = new Set<string>();
  for (const entry of lines(sent)) entry.neverSent ? started.delete(entry.id) : started.add(entry.id);
  // Mixed, so a slow or bad moment does not fall on one arm alone.
  const waiting = plannedReviews(cases).filter((review) => !started.has(review.id));
  for (let i = waiting.length - 1; i > 0; i--) { const j = randomInt(i + 1); [waiting[i], waiting[j]] = [waiting[j]!, waiting[i]!]; }
  let stopped = "";
  const lane = async (role: ProviderRole) => {
    const own = port();
    let failures = 0;
    try {
      // Two failures in a row mean that something is wrong with the test itself.
      while (!stopped && failures < 2) {
        const at = waiting.findIndex((review) => review.role === role);
        if (at < 0 || started.size >= maxCalls) return;
        const [review] = waiting.splice(at, 1);
        started.add(review!.id);
        appendFileSync(sent, JSON.stringify({ id: review!.id, at: new Date().toISOString() }) + "\n");
        const begun = Date.now();
        let result: Record<string, unknown>;
        try {
          const runId = `run_${randomUUID()}`;
          const response = await own.call({
            runId, role, key: review!.id, phase: "review", schema: planningSchema("review", true),
            prompt: reviewPrompt(cases.find((item) => item.id === review!.case)!, review!),
            authorization: { id: randomBytes(12).toString("hex"), kind: "user_goal", runId, providers: [role], recordedAt: new Date().toISOString() },
            signal: AbortSignal.timeout(10 * 60_000),
          });
          const output: any = typeof response.output === "string"
            ? JSON.parse(response.output.replace(/^```(?:json)?\s*/, "").replace(/\s*```\s*$/, "")) : response.output;
          result = { output, usage: response.usage, identity: response.identity };
          failures = 0;
        } catch (error) {
          result = { error: error instanceof Error ? error.message.slice(0, 500) : "failed" };
          failures++;
          // Nothing more is sent once an allowance, a sign-in or billing is in question.
          if (/BILLING|SUBSCRIPTION|limit|quota|credit|auth/i.test(String(result.error))) stopped = String(result.error);
        }
        appendFileSync(answers, JSON.stringify({ id: review!.id, ms: Date.now() - begun, ...result }) + "\n");
        console.log(`${started.size}/${maxCalls} ${review!.id} ${Math.round((Date.now() - begun) / 1000)}s ${result.error ?? "ok"}`);
      }
    } finally { await own.close(); }
  };
  await Promise.all(roles.map(lane));
  if (stopped) console.log(`Stopped: ${stopped}`);
}

export function readFindings(dir: string): Map<string, Finding[]> {
  return new Map(lines(join(dir, "answers.jsonl")).filter((entry) => !entry.error).map((entry) => [entry.id,
    ((entry.output?.result?.objections ?? []) as PlanningObjection[]).map((o, i) => ({
      key: `${entry.id}#${i}`, severity: o.severity, issue: o.issue, correction: o.correction, ...(o.quote ? { quote: o.quote } : {}), ...(o.missing ? { missing: o.missing } : {}),
    }))]));
}

async function main() {
  const value = (name: string) => process.argv[process.argv.indexOf(name) + 1];
  if (!process.argv.includes("--dir")) throw new Error("--dir is required");
  const dir = resolve(value("--dir")!);
  const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as Case[];
  if (process.argv.includes("--live")) {
    const maxCalls = Number(value("--max-calls"));
    if (!process.argv.includes("--max-calls") || !Number.isInteger(maxCalls) || maxCalls < 1) throw new Error("--max-calls is required");
    const effort = DEFAULT_PLANNING_EFFORT;
    const models = { codex: { model: "default", effort }, claude: { model: COMPOSER_CLAUDE_MODEL, effort } };
    const only = process.argv.includes("--only") ? PROVIDER_ROLES.filter((role) => role === value("--only")) : PROVIDER_ROLES;
    // Codex refuses a folder that is reached through a link, as the temporary folder is on a Mac.
    const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "planted-")));
    await runReviews(cases, dir, maxCalls, () => realPlanningPort({ codexBinary, subscriptionOnly: true, models }, folder(), "quick", "full"), only);
  } else if (process.argv.includes("--blind")) {
    const rows = [...readFindings(dir)].flatMap(([id, findings]) => findings.map((finding) => ({ case: id.split(".")[0]!, finding })));
    for (let i = rows.length - 1; i > 0; i--) { const j = randomInt(i + 1); [rows[i], rows[j]] = [rows[j]!, rows[i]!]; }
    rows.sort((a, b) => a.case.localeCompare(b.case));
    const names: Record<string, string> = {};
    const shown = rows.map(({ case: from, finding: { key, ...finding } }, i) => { names[`f${i + 1}`] = key; return { id: `f${i + 1}`, case: from, ...finding }; });
    writeFileSync(join(dir, "blind.json"), JSON.stringify(shown, null, 1) + "\n");
    writeFileSync(join(dir, "blind-names.json"), JSON.stringify(names, null, 1) + "\n");
    console.log(`${shown.length} findings to rate, without who made them or which copy they are about.`);
  } else if (process.argv.includes("--score")) {
    const names = JSON.parse(readFileSync(join(dir, "blind-names.json"), "utf8")) as Record<string, string>;
    const rated = JSON.parse(readFileSync(join(dir, "ratings.json"), "utf8")) as Record<string, Rating>;
    const result = score(cases, readFindings(dir), Object.fromEntries(Object.entries(rated).map(([id, rating]) => [names[id]!, rating])));
    writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
  } else {
    mkdirSync(join(dir, "documents"), { recursive: true });
    for (const item of cases) {
      writeFileSync(join(dir, "documents", `${item.id}-clean.md`), item.text);
      writeFileSync(join(dir, "documents", `${item.id}-flawed.md`), flawedText(item));
    }
    console.log(`${cases.length} plans, ${cases.reduce((n, item) => n + item.mistakes.length, 0)} planted mistakes, ${plannedReviews(cases).length} calls planned. No model was called.`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
