import type { CallWatch, CouncilAttempt, RunProjection } from "@collab/contracts";

type Role = CouncilAttempt["role"];
type Warning = NonNullable<RunProjection["waitingCalls"]>[number];

const TICK = 15_000;
const QUIET = 15 * 60_000;
const LONG = 30 * 60_000;

/** Sample frequently enough to exclude sleep and clock changes. No clock is
 * running while the service is closed, the review is queued or all calls pause. */
export class AwakeClock {
  private last = Date.now();
  private skipped = 0;
  now(): number {
    const time = Date.now();
    const gap = time - this.last;
    if (gap < 0 || gap > 60_000) this.skipped += gap;
    this.last = time;
    return time - this.skipped;
  }
}

/** In-memory control handles. An old button can never stop the next attempt. */
export class LiveCalls {
  private readonly calls = new Map<string, { run: string; warning: Warning; stop: () => void }>();
  constructor(private readonly changed?: (id: string) => void) {}
  add(run: string, warning: Warning, stop: () => void) {
    const id = warning.id;
    this.calls.set(id, { run, warning, stop });
    this.changed?.(run);
    return {
      refresh: () => this.changed?.(run),
      remove: () => {
        this.calls.delete(id);
        this.changed?.(run);
      }
    };
  }
  list(run: string): Warning[] {
    return [...this.calls.values()].filter(c => c.run === run).map(c => ({ ...c.warning }));
  }
  stop(run: string, id: string) {
    const call = this.calls.get(id);
    if (!call || call.run !== run || call.warning.stopping) throw new Error("CALL_NO_LONGER_ACTIVE");
    call.warning.stopping = true;
    call.stop();
    this.changed?.(run);
  }
}

/** A stopwatch shared by simultaneous calls. The caller supplies the remaining
 * allowance from the last durable checkpoint. Null means no automatic cutoff. */
export class ReviewClock {
  readonly awake = new AwakeClock();
  private readonly calls = new Set<() => void>();
  private mark = 0;
  private booked = 0;
  private timer: NodeJS.Timeout | undefined;
  private expired = false;

  constructor(
    private readonly run: string,
    private readonly live: LiveCalls | undefined,
    private readonly limit: number | null,
    private readonly expire: () => void,
    private readonly save: (ms: number) => void
  ) {}

  get elapsed(): number {
    const ms = this.booked + (this.calls.size ? this.awake.now() - this.mark : 0);
    return Math.min(ms, this.limit ?? Infinity);
  }

  check() {
    if (this.limit !== null && this.elapsed >= this.limit && !this.expired) {
      this.expired = true;
      this.expire();
    }
    if (this.expired) throw new Error("PLANNING_TIME_LIMIT");
  }

  private tick = () => {
    this.timer = undefined;
    try {
      if (this.limit !== null) this.save(this.elapsed);
      this.check();
      for (const update of this.calls) update();
      this.schedule();
    } catch {
      // A failed checkpoint must not leave an unmonitored provider running.
      if (!this.expired) {
        this.expired = true;
        this.expire();
      }
    }
  };

  private schedule() {
    if (!this.timer && this.calls.size && !this.expired)
      this.timer = setTimeout(this.tick, this.limit === null ? TICK : Math.min(TICK, Math.max(0, this.limit - this.elapsed)));
  }

  start(id: string, role: Role) {
    let started = this.awake.now();
    if (!this.calls.size) this.mark = started;
    let last = started;
    const controller = new AbortController();
    const warning = { id, role, quiet: false, long: false, stopping: false };
    const handle = this.live?.add(this.run, warning, () => controller.abort(new Error("CALL_STOPPED")));
    const update = () => {
      const now = this.awake.now();
      const quiet = now - last >= QUIET;
      const long = now - started >= LONG;
      if (quiet !== warning.quiet || long !== warning.long) {
        Object.assign(warning, { quiet, long });
        handle?.refresh();
      }
    };
    let ended = false;
    const leave = () => {
      const elapsed = this.elapsed;
      if (this.calls.delete(update) && !this.calls.size) {
        this.booked = elapsed;
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
    this.calls.add(update);
    this.schedule();
    const watch: CallWatch = {
      check: () => {
        if (!this.calls.has(update)) throw new Error("CALL_NO_LONGER_ACTIVE");
        controller.signal.throwIfAborted();
        this.check();
      },
      waitForInput: () => {
        const waiting = this.awake.now();
        leave();
        return () => {
          if (ended || controller.signal.aborted || this.calls.has(update)) return;
          const resume = this.awake.now();
          started += resume - waiting;
          last += resume - waiting;
          if (!this.calls.size) this.mark = resume;
          this.calls.add(update);
          this.schedule();
        };
      },
      progress: () => {
        if (!this.calls.has(update)) return;
        last = this.awake.now();
        if (warning.quiet) update();
      }
    };
    return {
      watch,
      signal: controller.signal,
      end: () => {
        ended = true;
        leave();
        handle?.remove();
      }
    };
  }
}

/** Only unsent work may return to the queue on a structured reset. Opening
 * history never restores these timers or starts a provider. */
export class ResetQueue {
  private readonly waits = new Map<string, NodeJS.Timeout>();

  schedule(id: string, resetAt: number, retry: () => void) {
    this.cancel(id);
    if (!Number.isSafeInteger(resetAt) || resetAt <= Date.now()) return;
    const wake = () => {
      const remaining = resetAt - Date.now();
      if (remaining > 0) {
        this.waits.set(id, setTimeout(wake, Math.min(remaining, 60_000)).unref());
      } else {
        this.waits.delete(id);
        retry();
      }
    };
    wake();
  }

  cancel(id: string) {
    clearTimeout(this.waits.get(id));
    this.waits.delete(id);
  }

  close() {
    for (const id of this.waits.keys()) this.cancel(id);
  }
}
