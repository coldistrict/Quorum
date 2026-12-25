/**
 * One small set of page operations, so the Council scenarios run unchanged in
 * Chromium and in the packaged app's own WebKit window.
 */
import { chromium } from "@playwright/test";
import { resolve } from "node:path";
import { launch, sandbox, productRoot, testApp } from "./desktop-driver.ts";

export interface Surface {
  name: string;
  uiDirectory: string;
  /** Run a function body in the page. */
  eval<T = any>(body: string): Promise<T>;
  open(launchUrl: string): Promise<void>;
  reload(): Promise<void>;
  errors(): Promise<string[]>;
  closePage(): Promise<void>;
  close(): Promise<void>;
}

const watchErrors = `window.__errors ??= (() => { const seen = [];
  addEventListener('error', e => seen.push(e.message));
  addEventListener('unhandledrejection', e => seen.push(String(e.reason))); return seen; })(); return true;`;
const ready = `return Boolean(document.querySelector('.app') &&
  (document.querySelector('[name=goal]') || document.querySelector('.run-workspace')))`;

async function settle(surface: Surface) {
  const end = Date.now() + 20_000;
  for (;;) {
    if (await surface.eval<boolean>(ready).catch(() => false)) break;
    if (Date.now() > end) throw new Error("The page did not load");
    await new Promise((r) => setTimeout(r, 50));
  }
  await surface.eval(watchErrors);
}

export async function chromiumSurface(): Promise<Surface> {
  const browser = await chromium.launch();
  let page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const thrown: string[] = [];
  const surface: Surface = {
    name: "chromium",
    uiDirectory: resolve(productRoot, "packages/ui/dist"),
    eval: (body) => page.evaluate(`(async () => { ${body} })()`),
    async open(launchUrl) {
      if (page.isClosed()) page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
      thrown.length = 0;
      page.on("pageerror", (e) => thrown.push(e.message));
      await page.goto(launchUrl);
      await settle(surface);
    },
    async reload() {
      await page.reload();
      await settle(surface);
    },
    errors: async () => thrown,
    closePage: () => page.close(),
    close: () => browser.close()
  };
  return surface;
}

export async function webkitSurface(): Promise<Surface> {
  const box = sandbox();
  const app = launch(box);
  await app.waitFor(`return Boolean(document.querySelector('[name=goal]'))`, "the app");
  await app.send("resize", { width: 1440, height: 940 });
  const surface: Surface = {
    name: "webkit",
    uiDirectory: resolve(testApp, "Contents/Resources/app/packages/ui/dist"),
    eval: (body) => app.eval(body),
    async open(launchUrl) {
      const [url, capability] = launchUrl.split("/#") as [string, string];
      await app.send("load", { url, capability });
      await app.waitFor(`return location.origin === ${JSON.stringify(url)}`, "the scenario service");
      await settle(surface);
    },
    async reload() {
      await app.eval(`window.__stale = true; setTimeout(() => location.reload(), 0); return true`);
      await app.waitFor(`return !window.__stale`, "a reload");
      await settle(surface);
    },
    errors: () => app.eval(`return window.__errors ?? []`),
    closePage: async () => {},
    async close() {
      await app.quit();
      box.remove();
    }
  };
  return surface;
}
