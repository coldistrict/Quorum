import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResourceSample {
  rssBytes: number;
  memoryPressure: "green" | "yellow" | "red" | "unknown";
  eventLoopLagMs: number;
}

export interface ResourceState {
  degraded: boolean;
  reason: string | null;
  serializeAgents: boolean;
  admitHeavyWork: boolean;
  lastSample: ResourceSample | null;
}

export class ResourceGovernor {
  private state: ResourceState;

  /** With `pauseOnUnknown`, work waits until memory pressure can be read. */
  constructor(private readonly options: { pauseOnUnknown?: boolean } = {}) {
    this.state = {
      degraded: false,
      reason: null,
      serializeAgents: false,
      admitHeavyWork: !options.pauseOnUnknown,
      lastSample: null,
    };
  }

  /**
   * Work is held only when memory is really low. macOS warns well before that,
   * even with 40% free, so then one call runs at a time and nothing stops.
   */
  sample(sample: ResourceSample): ResourceState {
    const degraded =
      sample.memoryPressure === "red" ||
      (this.options.pauseOnUnknown === true && sample.memoryPressure === "unknown") ||
      sample.rssBytes > 2.5 * 1024 ** 3 ||
      sample.eventLoopLagMs > 250;
    this.state = {
      degraded,
      reason: degraded
        ? `Resource pressure: ${sample.memoryPressure}; RSS ${Math.round(sample.rssBytes / 1024 ** 2)} MiB; event-loop lag ${sample.eventLoopLagMs.toFixed(1)} ms`
        : null,
      serializeAgents: degraded || sample.memoryPressure === "yellow",
      admitHeavyWork: !degraded,
      lastSample: sample,
    };
    return this.current();
  }

  current(): ResourceState {
    return structuredClone(this.state);
  }

  /** Nothing is running, so an old shortage no longer holds anything up. */
  rest(): void {
    if (this.state.serializeAgents) this.state = { ...this.state, degraded: false, reason: null, serializeAgents: false };
  }
}

const TICK_MS = 1_000;
const READ_MS = 5_000;
/** Unreadable results in a row before memory counts as unknown. */
const UNREADABLE = 3;

/**
 * Watches memory and responsiveness while there is work to protect. At rest it
 * runs nothing: no timer, and no system tool.
 */
export class ResourceMonitor {
  private timer: NodeJS.Timeout | null = null;
  private pressure: ResourceSample["memoryPressure"] = "unknown";
  private readAt = -Infinity;
  /** When memory was last known, by a clock that runs on while the Mac sleeps. */
  private knownAt = -Infinity;
  private unreadable = 0;
  private reading: Promise<boolean> | null = null;
  private expected = 0;
  private late = 0;
  private lag = 0;

  constructor(
    private readonly governor: ResourceGovernor,
    private readonly options: {
      read: () => Promise<ResourceSample["memoryPressure"]>;
      /** Whether a review is running, waiting its turn or held for memory. */
      busy: () => boolean;
      /** For a server that cannot tell when work begins: never rests. */
      always?: boolean;
      /** After each second's sample. `admitted` is false while in doubt. */
      sampled?: (admitted: boolean) => void;
      /** After any new state, including going to rest. */
      updated?: () => void;
      now?: () => number;
    }
  ) {
    if (options.always) {
      void this.refresh();
      this.wake();
    }
  }

  get watching(): boolean {
    return this.timer !== null;
  }

  private now(): number {
    return (this.options.now ?? (() => performance.now()))();
  }

  /** Starts watching if there is work. Safe to call as often as anything changes. */
  wake(): void {
    if (this.timer || !(this.options.always || this.options.busy())) return;
    this.expected = this.now() + TICK_MS;
    this.late = this.lag = 0;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  /** Resolves to whether memory could be read. */
  private refresh(): Promise<boolean> {
    this.readAt = this.now();
    if (this.reading) return this.reading;
    let limit: NodeJS.Timeout | undefined;
    // A tool that never answers must not leave the last reading in force.
    const late = new Promise<"unknown">((done) => {
      limit = setTimeout(() => done("unknown"), READ_MS + TICK_MS);
      limit.unref?.();
    });
    return (this.reading = Promise.race([this.options.read().catch(() => "unknown" as const), late])
      .then((pressure) => {
        clearTimeout(limit);
        this.reading = null;
        const known = this.accept(pressure);
        // In force at once, not from the next tick.
        if (this.timer) this.sample();
        return known;
      }));
  }

  private accept(pressure: ResourceSample["memoryPressure"]): boolean {
    if (pressure === "unknown") {
      // One failure says nothing about memory. It is tried again a second later.
      if (++this.unreadable >= UNREADABLE) this.pressure = "unknown";
      return false;
    }
    this.pressure = pressure;
    this.unreadable = 0;
    this.knownAt = this.now();
    return true;
  }

  /**
   * What a stage that is about to start should go by. While work is watched, a
   * reading is only this old if the Mac slept or its tools stopped answering.
   * Until the next one arrives, nothing is held back but one call runs at a time.
   */
  current(): ResourceState {
    const state = this.governor.current();
    if (!this.timer || this.pressure === "unknown" || this.now() - this.knownAt <= 2 * READ_MS) return state;
    void this.refresh();
    return { ...state, serializeAgents: true };
  }

  private sample(): ResourceState {
    const state = this.governor.sample({
      rssBytes: process.memoryUsage().rss,
      memoryPressure: this.pressure,
      eventLoopLagMs: this.lag
    });
    this.options.updated?.();
    return state;
  }

  tick(): void {
    if (!this.options.always && !this.options.busy()) return this.rest();
    const now = this.now();
    const late = Math.max(0, now - this.expected);
    this.expected = now + TICK_MS;
    // Load makes every tick late, so only lateness that lasts is counted. A Mac
    // that slept makes one very late, or several if it wakes only for moments.
    const slept = late >= READ_MS;
    this.lag = slept ? 0 : Math.min(late, this.late);
    this.late = slept ? 0 : late;
    if (now - this.readAt >= (this.unreadable ? TICK_MS : READ_MS)) void this.refresh();
    const state = this.sample();
    // Memory was not watched while the Mac slept, so it has not "stayed normal".
    this.options.sampled?.(state.admitHeavyWork && !slept);
  }

  /**
   * A reading taken now, for work about to begin: nothing was watching before.
   * With `attempts`, an unreadable result is tried again before it is believed.
   */
  async fresh(attempts = 1): Promise<void> {
    let known = false;
    for (let attempt = 0; attempt < attempts && !known; attempt++) {
      if (attempt) await new Promise((done) => setTimeout(done, 1_000));
      // One already on its way may have been taken before the work arrived.
      await this.reading;
      known = await this.refresh();
    }
    // What was known during an earlier review says nothing about now.
    if (!known) this.pressure = "unknown";
    this.sample();
  }

  private rest(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.governor.rest();
    this.options.updated?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export function parseMacMemoryPressure(
  output: string,
): ResourceSample["memoryPressure"] {
  const match = output.match(/memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%/i);
  if (!match) return "unknown";
  const freePercent = Number(match[1]);
  if (!Number.isFinite(freePercent)) return "unknown";
  if (freePercent < 10) return "red";
  if (freePercent < 20) return "yellow";
  return "green";
}

/** The kernel's own level: 1 normal, 2 warning, 4 critical. */
export function parseKernelPressureLevel(output: string): ResourceSample["memoryPressure"] {
  const level = output.trim();
  return level === "1" ? "green" : level === "2" ? "yellow" : level === "4" ? "red" : "unknown";
}

/** The more cautious of two readings. An unreadable one adds nothing. */
export function worstPressure(
  ...readings: ResourceSample["memoryPressure"][]
): ResourceSample["memoryPressure"] {
  return (["red", "yellow", "green"] as const).find((level) => readings.includes(level)) ?? "unknown";
}

export async function readMacMemoryPressure(): Promise<
  ResourceSample["memoryPressure"]
> {
  if (process.platform !== "darwin") return "unknown";
  const read = async (
    program: string,
    args: string[],
    parse: (output: string) => ResourceSample["memoryPressure"],
  ) => {
    try {
      const { stdout } = await execFileAsync(program, args, { timeout: 5_000 });
      return parse(stdout);
    } catch {
      return "unknown" as const;
    }
  };
  return worstPressure(
    ...(await Promise.all([
      read("/usr/bin/memory_pressure", ["-Q"], parseMacMemoryPressure),
      read("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], parseKernelPressureLevel),
    ])),
  );
}
