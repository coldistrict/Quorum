import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient, type CodexClientOptions } from "../src/codex-client.ts";
import { ModelStartGuard } from "../src/model-guard.ts";

vi.mock("../src/runtime.ts", () => ({
  observeRuntime: async () => ({ versionMatches: true, schemaMatches: true, sdkMatches: true, version: "fixture", trace: [] })
}));

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** A local script that speaks just enough of the app-server protocol. Nothing here reaches a provider. */
function appServer(behaviour = "", options: Partial<CodexClientOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "codex-lifecycle-"));
  const started = join(directory, "started");
  const received = join(directory, "received");
  const binary = join(directory, "app-server.cjs");
  writeFileSync(binary, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(started)}, process.pid + "\\n");
const starts = readFileSync(${JSON.stringify(started)}, "utf8").trim().split("\\n").length;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let handle = (message) => { if (message.id !== undefined && message.method) send({ id: message.id, result: {} }); };
${behaviour}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(received)}, line + "\\n");
  handle(JSON.parse(line));
});
`);
  chmodSync(binary, 0o755);
  const client = new CodexAppServerClient({ binary, cwd: directory, env: { PATH: process.env.PATH }, ...options });
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }), () => client.close().catch(() => {}));
  return {
    client,
    pids: () => read(started).map(Number),
    received: () => read(received).map((line) => JSON.parse(line)),
    kill: () => process.kill(read(started).map(Number).at(-1)!, "SIGKILL")
  };
}

describe("the Codex app-server process", () => {
  it("is started once for callers that connect together", async () => {
    // Slow enough that the second caller arrives during the handshake.
    const f = appServer(`const reply = handle; handle = (m) => setTimeout(() => reply(m), 60);`);
    const first = f.client.connect();
    // Must wait for that handshake, not use a server that has not finished it.
    await f.client.listModels();
    await first;
    expect(f.pids()).toHaveLength(1);
    expect(f.received().map((m) => m.method)).toEqual(["initialize", "initialized", "model/list"]);
  });

  it("is not left half-started when the handshake fails, and can start again", async () => {
    const f = appServer(`const reply = handle;
      handle = (m) => m.method === "initialize" && starts === 1
        ? send({ id: m.id, error: { code: -1, message: "not ready" } }) : reply(m);`);
    await expect(f.client.connect()).rejects.toThrow("not ready");
    expect(alive(f.pids()[0]!)).toBe(false);
    await f.client.connect();
    expect(f.pids()).toHaveLength(2);
  });

  it("is never started by a check that outlives a cancelled review", async () => {
    const f = appServer();
    await f.client.close();
    await expect(f.client.connect()).rejects.toThrow("CODEX_CLIENT_CLOSED");
    await expect(f.client.listModels()).rejects.toThrow("CODEX_CLIENT_CLOSED");
    expect(f.pids()).toEqual([]);
  });

  it("reports why it ended to everything still waiting, and can end at any time", async () => {
    const f = appServer(`handle = (m) => { if (m.method === "initialize") send({ id: m.id, result: {} }); };`);
    await f.client.connect();
    const waiting = f.client.listModels();
    f.kill();
    await expect(waiting).rejects.toThrow("CODEX_APP_SERVER_EXIT");
  });

  it("survives writes to a process that has just ended", async () => {
    const f = appServer(`handle = (m) => { if (m.method === "initialize") send({ id: m.id, result: {} }); };`);
    await f.client.connect();
    f.kill();
    // The exit event has not arrived yet, so these reach a closed pipe.
    const until = Date.now() + 40;
    while (Date.now() < until);
    const writes = Array.from({ length: 20 }, () => f.client.interrupt("thread", "turn").catch((e: Error) => e.message));
    expect((await Promise.all(writes)).every((m) => m.startsWith("CODEX_"))).toBe(true);
  });

  it("does not crash the service when a person answers after it ended", async () => {
    let answer!: (value: unknown) => void;
    let asked!: () => void;
    const question = new Promise<void>((resolve) => { asked = resolve; });
    const f = appServer(`const reply = handle; handle = (m) => {
      reply(m);
      if (m.method === "initialized") send({ id: 900, method: "item/tool/requestUserInput", params: {} });
    };`, { onServerRequest: () => { asked(); return new Promise((resolve) => { answer = resolve; }); } });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    cleanups.push(() => void process.off("unhandledRejection", unhandled));
    await f.client.connect();
    await question;
    await f.client.close();
    answer({ answers: {} });
    await new Promise((settle) => setTimeout(settle, 30));
    expect(unhandled).not.toHaveBeenCalled();
    expect(f.received().some((m) => m.id === 900)).toBe(false);
  });
});

describe("a planning turn", () => {
  const authorization = { id: "auth", kind: "user_goal" as const, runId: "run", providers: ["codex" as const], recordedAt: new Date().toISOString() };
  const burst = (client: CodexAppServerClient, timeoutMs = 5_000) => client.runBurst({
    runId: "run", prompt: "brief", executionProfile: "planning", authorization, timeoutMs
  });
  function turnServer(behaviour: string, options: Partial<CodexClientOptions> = {}) {
    const f = appServer(`handle = (m) => {
      if (m.id === undefined) return;
      if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "thread" }, modelProvider: "openai" } });
      if (m.method === "turn/start") { ${behaviour} return; }
      send({ id: m.id, result: {} });
    };`, { guard: new ModelStartGuard(), ...options });
    (f.client as any).billing = { route: "subscription_allowance" };
    return f;
  }
  const interrupts = (f: ReturnType<typeof appServer>) => f.received().filter((m) => m.method === "turn/interrupt").map((m) => m.params);
  const started = `send({ id: m.id, result: { turn: { id: "turn" } } });`;

  it("is stopped when it runs out of time, instead of going on unread", async () => {
    const f = turnServer(started);
    await f.client.connect();
    await expect(burst(f.client, 50)).rejects.toThrow("CODEX_TURN_TIMEOUT");
    expect(interrupts(f)).toEqual([{ threadId: "thread", turnId: "turn" }]);
    expect(f.client.turnActive).toBe(false);
  });

  it("is stopped when a limit was reported while it was being created", async () => {
    let limit = false;
    const f = turnServer(`send({ method: "account/rateLimits/updated", params: {} }); ${started}`, {
      onNotification: (message) => { if (message.method === "account/rateLimits/updated") limit = true; },
      assertCanStart: () => { if (limit) throw new Error("CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL"); }
    });
    await f.client.connect();
    await expect(burst(f.client)).rejects.toThrow("CODEX_SUBSCRIPTION_LIMIT_OR_SPEND_CONTROL");
    expect(interrupts(f)).toHaveLength(1);
  });

  it("does not pass part of an interrupted answer off as an answer", async () => {
    const f = turnServer(`${started}
      send({ method: "item/agentMessage/delta", params: { turnId: "turn", delta: "{\\"half\\":" } });
      send({ method: "turn/completed", params: { turn: { id: "turn", status: "interrupted", items: [] } } });`);
    await f.client.connect();
    await expect(burst(f.client)).rejects.toThrow("CODEX_TURN_INTERRUPTED");
  });

  it("keeps nothing of an answer once it has been returned", async () => {
    const f = turnServer(`${started}
      send({ method: "item/agentMessage/delta", params: { turnId: "turn", delta: "done" } });
      send({ method: "thread/tokenUsage/updated", params: { turnId: "turn", tokenUsage: { last: { inputTokens: 3, outputTokens: 2 } } } });
      send({ method: "turn/completed", params: { turn: { id: "turn", status: "completed", items: [] } } });`);
    await f.client.connect();
    expect(await burst(f.client)).toMatchObject({ text: "done", usage: { input: 3, output: 2 } });
    for (const kept of ["turnText", "turnUsage", "completedTurns", "reroutedTurns"]) expect((f.client as any)[kept].size).toBe(0);
  });
});
