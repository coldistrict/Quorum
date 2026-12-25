import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventFeed } from "../src/event-feed.ts";

/** A page's connection that takes one large message before it is full. */
class Page extends EventEmitter {
  sent: string[] = [];
  writableNeedDrain = false;
  writableLength = 0;
  gone: "ended" | "destroyed" | null = null;
  constructor(private readonly room = Infinity) { super(); }
  write(message: string) {
    this.sent.push(message);
    this.writableLength += message.length;
    this.writableNeedDrain = this.writableLength > this.room;
  }
  read() {
    this.writableLength = 0;
    this.writableNeedDrain = false;
    this.emit("drain");
  }
  end() { this.gone = "ended"; }
  destroy() { this.gone = "destroyed"; this.emit("close"); }
}

describe("the live event feed", () => {
  const versions = new Map<string, number>();
  let rendered: string[];
  let feed: EventFeed;
  beforeEach(() => {
    vi.useFakeTimers();
    versions.clear();
    rendered = [];
    feed = new EventFeed((id) => (rendered.push(id), { id, version: versions.get(id) ?? 0 }));
  });
  afterEach(() => vi.useRealTimers());
  const open = (room?: number) => {
    const page = new Page(room);
    feed.add(page as unknown as ServerResponse);
    return page;
  };
  const change = (id: string) => {
    versions.set(id, (versions.get(id) ?? 0) + 1);
    feed.changedReview(id);
  };
  const seen = (page: Page) => page.sent.map((message) => JSON.parse(message.match(/data: (.*)/)![1]!));

  it("prepares a review once for changes that come together, however many pages are open", () => {
    const [one, two] = [open(), open()];
    for (let i = 0; i < 5; i++) change("a");
    change("b");
    vi.advanceTimersByTime(50);
    expect(rendered).toEqual(["a", "b"]);
    expect(seen(one)).toEqual([{ id: "a", version: 5 }, { id: "b", version: 1 }]);
    expect(two.sent).toEqual(one.sent);
  });

  it("does no work with no page open", () => {
    change("a");
    vi.advanceTimersByTime(50);
    expect(rendered).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds nothing back for a page that stopped reading but the latest of each review", () => {
    const [stalled, reading] = [open(10), open()];
    for (let i = 0; i < 20; i++) {
      change("a");
      if (i % 5 === 0) change("b");
      vi.advanceTimersByTime(50);
    }
    // The first message filled it. Nothing has been added behind that one.
    expect(seen(stalled)).toEqual([{ id: "a", version: 1 }]);
    expect(seen(reading).filter((run) => run.id === "a")).toHaveLength(20);
    stalled.read();
    stalled.read();
    stalled.read();
    expect(seen(stalled).slice(1).sort((x, y) => x.id.localeCompare(y.id))).toEqual([{ id: "a", version: 20 }, { id: "b", version: 4 }]);
  });

  it("drops a page that falls hopelessly behind on small messages, which reconnects", () => {
    const page = open(10);
    for (let i = 0; i < 10 && !page.gone; i++) feed.send("activity", "x".repeat(1024 * 1024));
    expect(page.gone).toBe("destroyed");
    expect(feed.size).toBe(0);
  });

  it("ends every page, including one that would never read the end", () => {
    const [stalled, reading] = [open(10), open()];
    change("a");
    vi.advanceTimersByTime(50);
    feed.end();
    expect([stalled.gone, reading.gone]).toEqual(["destroyed", "ended"]);
    expect(feed.size).toBe(0);
  });
});
