/**
 * Reviews that stopped for lack of memory while this service has been running.
 * Once memory has stayed normal for a while, each one is continued. Nothing is
 * kept on disk: after a restart the person resumes it, like any interrupted
 * review, because opening the app never sends anything by itself.
 */
export interface MemoryHoldTiming {
  /** How long memory must stay normal before the first try. */
  settleMs: number;
  /** A review that pauses again without progress waits longer, up to this. */
  maxMs: number;
}

export class MemoryHold {
  private readonly held = new Map<string, { since: number; wait: number; resume: () => void }>();
  private readonly earlier = new Map<string, { progress: number; repeats: number }>();
  private readySince: number | null = null;

  constructor(
    private readonly timing: MemoryHoldTiming = { settleMs: 30_000, maxMs: 300_000 },
    private readonly now: () => number = () => performance.now()
  ) {}

  has(id: string): boolean {
    return this.held.has(id);
  }

  get size(): number {
    return this.held.size;
  }

  /** `progress` counts the provider calls this review has made so far. */
  hold(id: string, progress: number, resume: () => void): void {
    const before = this.earlier.get(id);
    const repeats = before && progress <= before.progress ? before.repeats + 1 : 0;
    this.earlier.set(id, { progress, repeats });
    const wait = Math.min(this.timing.settleMs * 2 ** repeats, this.timing.maxMs);
    this.held.set(id, { since: this.now(), wait, resume });
  }

  /** The person retried, resumed or cancelled it, so it is no longer waiting. */
  release(id: string): void {
    this.held.delete(id);
    this.earlier.delete(id);
  }

  /** Called about once a second with whether new provider work is admitted. */
  check(admitted: boolean): void {
    if (!admitted) {
      this.readySince = null;
      return;
    }
    const now = this.now();
    const readySince = (this.readySince ??= now);
    for (const [id, entry] of [...this.held]) {
      if (now - Math.max(readySince, entry.since) < entry.wait) continue;
      this.held.delete(id);
      try {
        entry.resume();
      } catch (error) {
        // The saved pause is still there for the person to retry.
        process.stderr.write(`could not continue a paused review: ${error instanceof Error ? error.message : error}\n`);
      }
    }
  }
}
