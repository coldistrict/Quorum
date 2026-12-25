import { expect, it, vi } from "vitest";

let interrupt: () => Promise<void> = async () => undefined;
let closed = 0;
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    const stream = (async function* () {
      try {
        yield { type: "system", subtype: "init", session_id: "s", apiKeySource: "none", model: "another-model" };
        yield { type: "result", subtype: "success", result: "unwanted" };
      } finally {
        closed++;
      }
    })();
    return Object.assign(stream, { interrupt: () => interrupt(), close: () => undefined });
  }
}));
const { ClaudeAgentAdapter } = await import("../src/claude-adapter.ts");

function call() {
  const adapter = new ClaudeAgentAdapter({ cwd: "/tmp/planning" });
  (adapter as any).billing = { route: "subscription_allowance" };
  return adapter.startBurst({
    runId: "plan", prompt: "Review", executionProfile: "planning", model: "claude-opus-5-6",
    authorization: { id: "a", kind: "user_goal", runId: "plan", providers: ["claude"], recordedAt: new Date().toISOString() }
  });
}

it.each([
  ["fails", () => Promise.reject(new Error("the session is gone"))],
  ["is never acknowledged", () => new Promise<void>(() => {})]
])("reports the wrong model and closes the session when the interruption %s", async (_name, behaviour) => {
  interrupt = behaviour;
  closed = 0;
  await expect(call()).rejects.toThrow("CLAUDE_MODEL_DRIFT");
  expect(closed).toBe(1);
}, 4_500);
