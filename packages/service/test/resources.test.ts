import { describe, expect, it } from "vitest";
import {
  parseKernelPressureLevel,
  parseMacMemoryPressure,
  ResourceGovernor,
  worstPressure,
} from "../src/resources.ts";

describe("MacBook Neo resource controls", () => {
  it("classifies official macOS memory-pressure output conservatively", () => {
    expect(
      parseMacMemoryPressure("System-wide memory free percentage: 41%"),
    ).toBe("green");
    expect(
      parseMacMemoryPressure("System-wide memory free percentage: 15%"),
    ).toBe("yellow");
    expect(
      parseMacMemoryPressure("System-wide memory free percentage: 4%"),
    ).toBe("red");
    expect(parseMacMemoryPressure("unrecognized output")).toBe("unknown");
  });

  it("takes turns when memory is a little short, and stops new work only when it is really low", () => {
    const governor = new ResourceGovernor();
    expect(
      governor.sample({
        rssBytes: 100 * 1024 ** 2,
        memoryPressure: "green",
        eventLoopLagMs: 5,
      }),
    ).toMatchObject({
      degraded: false,
      serializeAgents: false,
      admitHeavyWork: true,
    });
    expect(
      governor.sample({
        rssBytes: 100 * 1024 ** 2,
        memoryPressure: "yellow",
        eventLoopLagMs: 5,
      }),
    ).toMatchObject({
      degraded: false,
      reason: null,
      serializeAgents: true,
      admitHeavyWork: true,
    });
    expect(
      governor.sample({
        rssBytes: 100 * 1024 ** 2,
        memoryPressure: "red",
        eventLoopLagMs: 5,
      }),
    ).toMatchObject({
      degraded: true,
      serializeAgents: true,
      admitHeavyWork: false,
    });
  });

  it("goes by the worse of free memory and the kernel's own level", () => {
    const admits = (free: number, level: string) => new ResourceGovernor({ pauseOnUnknown: true }).sample({
      rssBytes: 1, eventLoopLagMs: 0,
      memoryPressure: worstPressure(parseMacMemoryPressure(`System-wide memory free percentage: ${free}%`), parseKernelPressureLevel(level)),
    }).admitHeavyWork;
    expect(admits(41, "2")).toBe(true);
    expect(admits(10, "2")).toBe(true);
    expect(admits(9, "1")).toBe(false);
    expect(admits(41, "4")).toBe(false);
  });
});
