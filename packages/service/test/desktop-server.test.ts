import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createCollabServer, type CollabServerOptions } from "../src/server.ts";
import { assertDisposable } from "../src/simulate.ts";
import { fixturePort } from "./planning-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(extra: Partial<CollabServerOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "quorum-desktop-"));
  const app = createCollabServer({
    memoryPressure: async () => "green",
    stateFile: join(directory, "collab.sqlite"),
    desktop: true,
    planning: { codexBinary: "/unused", portFactory: () => fixturePort() },
    ...extra
  });
  const address = await app.listen(0);
  cleanups.push(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { app, ...address, directory };
}

/** A raw request, so a test can claim any Host or Origin. */
function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<{ status: number; body: any; cookie: string }>((done, fail) => {
    const data = options.body === undefined ? "" : JSON.stringify(options.body);
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", ...options.headers }
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          done({
            status: response.statusCode!,
            body: text ? JSON.parse(text) : null,
            cookie: String(response.headers["set-cookie"]?.[0] ?? "").split(";")[0]!
          })
        );
      }
    );
    request.on("error", fail);
    request.end(data);
  });
}

async function signIn(port: number, capability: string) {
  const origin = `http://127.0.0.1:${port}`;
  const reply = await call(port, "/bootstrap", { method: "POST", headers: { Origin: origin }, body: { capability } });
  return { reply, origin, headers: { Cookie: reply.cookie, Origin: origin, "X-Collab-CSRF": reply.body.csrf } };
}

describe("private desktop access", () => {
  it("accepts a launch credential once", async () => {
    const { app, port } = await start();
    const capability = app.sessions.launchCapability();
    expect((await signIn(port, capability)).reply.status).toBe(200);
    const replay = await call(port, "/bootstrap", {
      method: "POST",
      headers: { Origin: `http://127.0.0.1:${port}` },
      body: { capability }
    });
    expect(replay.status).toBe(403);
  });

  it("refuses other origins, the localhost alias and browser-era cookies", async () => {
    const { app, port } = await start();
    const capability = app.sessions.launchCapability();
    for (const headers of [
      { Origin: "http://evil.test" },
      { Origin: `http://localhost:${port}`, Host: `localhost:${port}` },
      { Origin: `http://127.0.0.1:${port}`, Host: `rebound.test:${port}` }
    ]) {
      const reply = await call(port, "/bootstrap", { method: "POST", headers, body: { capability } });
      expect(reply.status).toBe(403);
    }
    const { headers } = await signIn(port, capability);
    const [name, value] = headers.Cookie.split("=") as [string, string];
    expect(name).not.toBe("collab_session");
    const legacy = await call(port, "/api/runs", { headers: { Cookie: `collab_session=${value}` } });
    expect(legacy.status).toBe(403);
    const hostile = await call(port, "/api/runs", {
      method: "POST",
      headers: { ...headers, Origin: "http://evil.test" },
      body: { goal: "x" }
    });
    expect(hostile.status).toBe(403);
    expect(app.store.listRunIds()).toHaveLength(0);
  });

  it("keeps sessions out of the database", async () => {
    const { app, port } = await start();
    await signIn(port, app.sessions.launchCapability());
    expect(app.store.db.prepare("SELECT count(*) AS n FROM security_sessions").get()).toMatchObject({ n: 0 });
  });

  it("replaces an expired session without replaying the refused Start", async () => {
    const { app, port } = await start({ sessionLifetimeMs: 150 });
    const first = await signIn(port, app.sessions.launchCapability());
    await new Promise((done) => setTimeout(done, 200));
    const refused = await call(port, "/api/runs", { method: "POST", headers: first.headers, body: { goal: "Plan" } });
    expect(refused.status).toBe(403);
    expect(app.store.listRunIds()).toHaveLength(0);
    app.sessions.revokeAll();
    const second = await signIn(port, app.sessions.launchCapability());
    expect(second.reply.status).toBe(200);
    expect(app.store.listRunIds()).toHaveLength(0);
  });

  it("invalidates the old window session on renewal", async () => {
    const { app, port } = await start();
    const first = await signIn(port, app.sessions.launchCapability());
    app.sessions.revokeAll();
    const second = await signIn(port, app.sessions.launchCapability());
    expect((await call(port, "/api/runs", { headers: first.headers })).status).toBe(403);
    expect((await call(port, "/api/runs", { headers: second.headers })).status).toBe(200);
  });
});

describe("packaged defaults", () => {
  it.each([undefined, "1", "2", "3", "4", "2, 1"])("binds only a current automatic disclosure (%s)", async disclosure => {
    const { app, port } = await start();
    const { headers } = await signIn(port, app.sessions.launchCapability());
    const reply = await call(port, "/api/runs", {
      method: "POST",
      headers: { ...headers, ...(disclosure ? { "X-Quorum-Council-Policy": disclosure } : {}) },
      body: {
        goal: "Check consent", planningProfile: "deep", autoCouncil: { version: 1, effort: "high" },
        // A request-body field cannot grant itself the longer reservation.
        councilPolicy: 2
      }
    });
    if (disclosure && !["1", "2", "3"].includes(disclosure)) {
      expect(reply.status).toBe(400);
      expect(app.store.listRunIds()).toHaveLength(0);
      return;
    }
    expect(reply.status).toBe(201);
    expect(reply.body.goal.councilPolicy).toBe(disclosure === "3" ? 3 : disclosure === "2" ? 2 : undefined);
    await expect.poll(() => app.store.listRunIds().length).toBe(2);
    const id = app.store.listRunIds().find(id => id !== reply.body.runId)!;
    expect(app.store.projection(id).goal!.council?.version).toBe(Number(disclosure ?? 1));
  });

  it("disables only Gemini when its runtime is not set up", async () => {
    const { app } = await start({ planning: { codexBinary: "/unused", portFactory: () => fixturePort() } });
    const id = app.coordinator.createRun({
      goal: "Plan a restart",
      planningProfile: "deep",
      autoCouncil: { version: 1, effort: "high" },
      planningModels: { codex: { model: "a", effort: "high" }, claude: { model: "b", effort: "high" } }
    });
    await expect
      .poll(() => app.store.projection(id).state, { timeout: 10_000 })
      .toBe("completed_consensus");
    await expect.poll(() => app.store.listRunIds().length, { timeout: 10_000 }).toBe(2);
    const council = app.store.listRunIds().find((run) => run !== id)!;
    await expect.poll(() => app.store.projection(council).completedAt, { timeout: 10_000 }).toBeTruthy();
    expect(app.store.projection(council).council).toMatchObject({ reason: expect.anything() });
    expect(app.store.projection(council).council!.attempts).toHaveLength(0);
  });

  it("will not simulate on top of real history", () => {
    const home = process.env.HOME!;
    for (const name of ["Collaboration", "Quorum", "quorum/history"]) {
      expect(() => assertDisposable(join(home, "Library/Application Support", name))).toThrow("SIMULATION_REFUSES");
    }
    expect(() => assertDisposable(join(tmpdir(), "throwaway"))).not.toThrow();
  });
});

describe("requests that make no sense", () => {
  it.each([
    ["an address that cannot be parsed", "GET // HTTP/1.1", ""],
    ["a host that cannot be parsed", "GET / HTTP/1.1", "a b"]
  ])("survives %s", async (_name, line, host) => {
    const { port, url } = await start();
    const crashed: unknown[] = [];
    const note = (error: unknown) => crashed.push(error);
    process.on("unhandledRejection", note);
    cleanups.push(() => void process.off("unhandledRejection", note));
    const reply = await new Promise<string>((done) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(`${line}\r\nHost: ${host || "127.0.0.1:" + port}\r\nConnection: close\r\n\r\n`));
      let text = "";
      socket.setTimeout(2_000, () => socket.destroy());
      socket.on("data", (data) => (text += data));
      socket.on("close", () => done(text));
      socket.on("error", () => {});
    });
    expect(reply).toMatch(/^HTTP\/1\.1 40[03] /);
    expect(crashed).toEqual([]);
    expect((await fetch(url + "/healthz")).status).toBe(200);
  });
});
