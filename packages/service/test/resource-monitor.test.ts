import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceGovernor, ResourceMonitor, type ResourceSample } from "../src/resources.ts";

/** A monitor on a clock the test moves, with timers that follow it. */
function setup(options: { pauseOnUnknown?: boolean; always?: boolean } = {}) {
  let busy = false;
  let reading: ResourceSample["memoryPressure"] = "green";
  let reads = 0;
  let slept = 0;
  const admitted: boolean[] = [];
  const governor = new ResourceGovernor({ pauseOnUnknown: options.pauseOnUnknown ?? true });
  const monitor = new ResourceMonitor(governor, {
    read: async () => (reads++, reading),
    busy: () => busy,
    always: options.always ?? false,
    sampled: (value) => admitted.push(value),
    // The system's clock runs on while the Mac sleeps; its timers do not.
    now: () => performance.now() + slept
  });
  return {
    governor, monitor, admitted,
    get reads() { return reads; },
    work(value: boolean) { busy = value; monitor.wake(); },
    pressure(value: ResourceSample["memoryPressure"]) { reading = value; },
    sleep(ms: number) { slept += ms; }
  };
}

describe("watching resources", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => void vi.useRealTimers());

  it("reads nothing and runs no timer at rest", async () => {
    const m = setup();
    m.monitor.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.reads).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    m.work(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(m.reads).toBeGreaterThanOrEqual(5);
    expect(m.reads).toBeLessThanOrEqual(7);
    m.work(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
    const before = m.reads;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.reads).toBe(before);
  });

  it("reads again before work starts, however recent the last review was", async () => {
    const m = setup();
    await m.monitor.fresh();
    expect(m.governor.current().admitHeavyWork).toBe(true);
    m.pressure("red");
    await m.monitor.fresh();
    expect(m.governor.current()).toMatchObject({ admitHeavyWork: false, degraded: true });
  });

  it("believes an unreadable result only after three tries", async () => {
    const m = setup();
    m.pressure("unknown");
    const settled = m.monitor.fresh(3);
    await vi.advanceTimersByTimeAsync(3_000);
    await settled;
    expect(m.reads).toBe(3);
    expect(m.governor.current().admitHeavyWork).toBe(false);
  });

  it("does not count a night asleep as a slow event loop", async () => {
    const m = setup();
    m.work(true);
    await m.monitor.fresh();
    await vi.advanceTimersByTimeAsync(3_000);
    m.admitted.length = 0;
    m.sleep(8 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.governor.current()).toMatchObject({ degraded: false, lastSample: { eventLoopLagMs: 0 } });
    // Memory went unwatched meanwhile, so a held review starts its wait again.
    expect(m.admitted).toEqual([false]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.admitted).toEqual([false, true, true]);
    expect(m.governor.current().degraded).toBe(false);
  });

  it("still notices an event loop that stays slow", async () => {
    const m = setup();
    m.work(true);
    await m.monitor.fresh();
    for (let i = 0; i < 3; i++) {
      m.sleep(400);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(m.governor.current()).toMatchObject({ degraded: true });
    expect(m.governor.current().lastSample!.eventLoopLagMs).toBeCloseTo(400, 0);
  });

  it("does not stay degraded once nothing is running", async () => {
    const m = setup();
    m.work(true);
    m.pressure("yellow");
    await m.monitor.fresh();
    expect(m.governor.current().degraded).toBe(true);
    m.work(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.governor.current()).toMatchObject({ degraded: false, reason: null, serializeAgents: false });
  });

  it("never rests for a server that cannot tell when work begins", async () => {
    const m = setup({ always: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(m.monitor.watching).toBe(true);
    expect(m.reads).toBeGreaterThanOrEqual(4);
  });
});
