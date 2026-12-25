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

  sample(sample: ResourceSample): ResourceState {
    const degraded =
      sample.memoryPressure === "yellow" ||
      sample.memoryPressure === "red" ||
      (this.options.pauseOnUnknown === true && sample.memoryPressure === "unknown") ||
      sample.rssBytes > 2.5 * 1024 ** 3 ||
      sample.eventLoopLagMs > 250;
    this.state = {
      degraded,
      reason: degraded
        ? `Resource pressure: ${sample.memoryPressure}; RSS ${Math.round(sample.rssBytes / 1024 ** 2)} MiB; event-loop lag ${sample.eventLoopLagMs.toFixed(1)} ms`
        : null,
      serializeAgents: degraded,
      admitHeavyWork: !degraded,
      lastSample: sample,
    };
    return this.current();
  }

  current(): ResourceState {
    return structuredClone(this.state);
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
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
