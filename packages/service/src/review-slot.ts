/**
 * One review runs at a time on a small Mac. Others wait in order; the Council
 * that continues a finished Deep review goes first so its review stays whole.
 */
interface Waiting {
  id: string;
  start(): void;
  drop(): void;
}

export class ReviewSlot {
  private readonly queue: Waiting[] = [];
  private holder: string | null = null;
  private closed = false;
  since = 0;

  withdraw(id: string) {
    for (const entry of this.queue.filter(e => e.id === id)) {
      this.queue.splice(this.queue.indexOf(entry), 1);
      entry.drop();
    }
  }

  constructor(
    /** Called when a review starts or stops waiting. */
    private readonly changed: (id: string) => void = () => {},
    /** Runs while holding the slot, before the work: admission may need it. */
    private readonly prepare: () => Promise<void> = async () => {},
    /** Called when a review takes its turn, and again once it has given it up. */
    private readonly turned: (id: string) => void = () => {}
  ) {}

  /** Whether any review has the turn, even one still being admitted. */
  get busy(): boolean {
    return this.holder !== null;
  }

  /** The review that has the turn. */
  get current(): string | null {
    return this.holder;
  }

  holds(id: string): boolean {
    return this.holder === id;
  }

  waiting(id: string): boolean {
    return this.queue.some((entry) => entry.id === id);
  }

  /**
   * Runs `work` when its turn comes. Resolves without running it if the slot
   * closes or `signal` aborts first.
   */
  async use(id: string, work: (queued: boolean) => Promise<void>, options: { signal?: AbortSignal; front?: boolean } = {}): Promise<void> {
    if (this.closed || options.signal?.aborted) return;
    let queued = false;
    if (this.holder !== null) {
      queued = true;
      const turn = await new Promise<boolean>((done) => {
        const entry: Waiting = {
          id,
          start: () => done(true),
          drop: () => done(false)
        };
        if (options.front) this.queue.unshift(entry);
        else this.queue.push(entry);
        options.signal?.addEventListener(
          "abort",
          () => {
            const at = this.queue.indexOf(entry);
            if (at < 0) return;
            this.queue.splice(at, 1);
            done(false);
          },
          { once: true }
        );
        this.changed(id);
      });
      this.changed(id);
      if (!turn) return;
    } else {
      this.holder = id;
    }
    this.since = Date.now();
    for (const entry of this.queue) this.changed(entry.id);
    this.turned(id);
    try {
      await this.prepare();
      if (!this.closed && !options.signal?.aborted) await work(queued);
    } finally {
      const next = this.queue.shift();
      this.holder = next?.id ?? null;
      next?.start();
      this.turned(id);
    }
  }

  /** Waiting reviews never start. They are offered again after a restart. */
  close(): void {
    this.closed = true;
    for (const entry of this.queue.splice(0)) entry.drop();
  }
}
