import { describe, expect, it, vi } from "vitest";

let sessions = 0;
let catalog: () => Promise<unknown[]> = async () => [{ value: "default" }];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    sessions++;
    return {
      accountInfo: async () => ({ apiProvider: "firstParty" }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ subscription_type: "max" }),
      supportedModels: () => catalog(),
      close: () => undefined,
    };
  },
}));
vi.mock("../src/runtime.ts", () => ({
  observeRuntime: async () => ({ versionMatches: true, sdkMatches: true, trace: [] }),
}));

const { ClaudeAgentAdapter } = await import("../src/claude-adapter.ts");

function adapter() {
  const claude = new ClaudeAgentAdapter({ cwd: "/tmp/metadata", env: {} });
  vi.spyOn(claude, "authStatus").mockResolvedValue({ loggedIn: true, authMethod: "claude.ai" });
  return claude;
}
const input = { versionMatches: false, sdkMatches: false, forbiddenEnvironment: [], spawnArgs: [],
  apiKeyHelperPresent: false, effectiveProviderOverride: false, subscriptionsRegistered: true };

describe("claude metadata sessions", () => {
  it("lists models from the preflight session once, then reads them again", async () => {
    sessions = 0;
    const claude = adapter();
    await claude.metadataPreflight(input);
    expect(await claude.listModels()).toEqual([{ value: "default" }]);
    expect(sessions).toBe(1);
    await claude.listModels();
    expect(sessions).toBe(2);
  });

  it("keeps an unreadable catalog out of preflight and reports it when listing", async () => {
    const claude = adapter();
    catalog = async () => { throw new Error("catalog unavailable"); };
    const result = await claude.metadataPreflight(input);
    expect(result.trace.join()).not.toContain("control metadata");
    await expect(claude.listModels()).rejects.toThrow("catalog unavailable");
  });
});
