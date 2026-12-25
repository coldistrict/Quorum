import { useEffect, useRef, useState } from "preact/hooks";

// One timer per interval, however many times are on screen, and none at all
// while the window is hidden.
const clocks = new Map<number, { watchers: Set<() => void>; timer?: ReturnType<typeof setInterval> | undefined }>();

function update(): void {
  for (const [every, clock] of clocks) {
    clearInterval(clock.timer);
    clock.timer = undefined;
    if (document.hidden || !clock.watchers.size) continue;
    clock.timer = setInterval(() => clock.watchers.forEach((tick) => tick()), every);
  }
}

let listening = false;
function watch(every: number, tick: () => void): () => void {
  if (!listening) {
    listening = true;
    document.addEventListener("visibilitychange", () => {
      update();
      // Catch up at once with the time that passed unseen.
      if (!document.hidden) for (const clock of clocks.values()) clock.watchers.forEach((tick) => tick());
    });
  }
  const clock = clocks.get(every) ?? { watchers: new Set<() => void>() };
  clocks.set(every, clock);
  clock.watchers.add(tick);
  if (clock.watchers.size === 1) update();
  return () => {
    clock.watchers.delete(tick);
    if (!clock.watchers.size) update();
  };
}

/** Text that depends on the time. Only a change in the text itself renders anything. */
export function useClock(read: () => string, every: number): string {
  const [, render] = useState({});
  const text = read();
  const shown = useRef({ read, text });
  shown.current = { read, text };
  useEffect(() => watch(every, () => {
    if (shown.current.read() !== shown.current.text) render({});
  }), [every]);
  return text;
}
