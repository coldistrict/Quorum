// Processor time the page and the painting process use while nothing happens:
// one finished review and one waiting for an answer, on screen. Not a test.
//
//   PLAYWRIGHT_BROWSERS_PATH=.playwright node --import tsx packages/ui/test/measure-idle.ts [ui folder] [working]
import { execFileSync } from "node:child_process";
import { chromium } from "@playwright/test";
import { bothDrafting, finishedRun, waitingRun } from "./projections.ts";
import { mockService } from "./mock-service.ts";

const working = process.argv[3] === "working";
const active = working ? bothDrafting("run_active") : waitingRun("run_active");
const finished = finishedRun("run_done");
finished.goal!.workspace = active.goal!.workspace;
finished.goal!.projectName = active.goal!.projectName!;
const service = await mockService({ ui: process.argv[2] ?? "packages/ui/dist", runs: [active, finished] });
service.state.uiState = { selectedRunId: "run_active" };
const server = await chromium.launchServer({ headless: true });
const browser = await chromium.connect(server.wsEndpoint());
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  await page.goto(service.launchUrl);
  await page.locator(".run-header").waitFor();
  await page.waitForTimeout(2000);
  const root = server.process().pid!;
  // Only this browser's own children are looked at.
  const seconds = () => {
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,time=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
      .split("\n").map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter((row) => row !== null);
    const total = { page: 0, painting: 0 };
    for (const [, , parent, time, command] of rows) {
      if (Number(parent) !== root) continue;
      const kind = command!.includes("--type=renderer") ? "page" : command!.includes("--type=gpu-process") ? "painting" : null;
      if (kind) total[kind] += time!.split(":").map(Number).reduce((sum, part) => sum * 60 + part, 0);
    }
    return total;
  };
  const before = seconds();
  const wait = 15;
  await page.waitForTimeout(wait * 1000);
  const after = seconds();
  const percent = (a: number, b: number) => +(((b - a) / wait) * 100).toFixed(1);
  console.log(JSON.stringify({
    state: working ? "both providers working" : "one finished, one waiting",
    pagePercent: percent(before.page, after.page), paintingPercent: percent(before.painting, after.painting),
    animations: await page.evaluate(() => document.getAnimations().map((a) => {
      const effect = a.effect as KeyframeEffect;
      return `${(a as CSSAnimation).animationName} on ${(effect.target as Element).className} (${effect.getKeyframes().flatMap((k) => Object.keys(k)).filter((k) => !["offset", "easing", "composite", "computedOffset"].includes(k)).filter((k, i, all) => all.indexOf(k) === i).join(", ")})`;
    })),
  }, null, 2));
} finally {
  await browser.close();
  await server.close();
  await service.close();
}
