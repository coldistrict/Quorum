/**
 * Live updates for open pages. A review is sent whole and can be hundreds of
 * kilobytes, so changes that come together become one message, and a page that
 * has stopped reading is owed only the latest version of each review.
 */
import type { ServerResponse } from "node:http";

/** Long enough to join one step's events, too short to notice. */
const JOIN_MS = 25;
/** A page this far behind is dropped. It reconnects and reads history afresh. */
const MAX_BEHIND = 8 * 1024 * 1024;

export class EventFeed {
  /** Each open page, with the reviews it is owed once it reads again. */
  private readonly pages = new Map<ServerResponse, Set<string>>();
  private readonly changed = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly review: (runId: string) => unknown) {}

  get size(): number {
    return this.pages.size;
  }

  add(response: ServerResponse): void {
    const owed = new Set<string>();
    this.pages.set(response, owed);
    response.on("close", () => this.pages.delete(response));
    response.on("drain", () => {
      for (const runId of owed) {
        if (response.writableNeedDrain) return;
        owed.delete(runId);
        const message = this.message(runId);
        if (message) response.write(message);
      }
    });
  }

  private message(runId: string): string | null {
    const review = this.review(runId);
    return review ? `event: projection\ndata: ${JSON.stringify(review)}\n\n` : null;
  }

  /** A small message, sent at once and in order. */
  send(event: string, data: unknown): void {
    if (!this.pages.size) return;
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const response of this.pages.keys()) {
      response.write(message);
      if (response.writableLength > MAX_BEHIND) response.destroy();
    }
  }

  /** Says a review changed. What is sent is how it stands when it is sent. */
  changedReview(runId: string): void {
    if (!this.pages.size) return;
    this.changed.add(runId);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      const runs = [...this.changed];
      this.changed.clear();
      for (const id of runs) {
        const ready = [...this.pages].filter(([response, owed]) => {
          if (response.writableNeedDrain) owed.add(id);
          return !response.writableNeedDrain;
        });
        const message = ready.length ? this.message(id) : null;
        if (message) for (const [response] of ready) response.write(message);
      }
    }, JOIN_MS);
  }

  /** Ends every stream, for example because its session has been replaced. */
  end(): void {
    for (const response of this.pages.keys()) {
      // One that is not reading would never see a polite end.
      if (response.writableNeedDrain) response.destroy();
      else response.end();
    }
    this.pages.clear();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.end();
  }
}
