import { Component, h, type ComponentType, type FunctionComponent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

/** Renders a view again only when one of its props is a different value. */
export function memo<P extends object>(View: ComponentType<P>): ComponentType<P> {
  return class Memo extends Component<P> {
    override shouldComponentUpdate(next: P): boolean {
      const now = this.props as Record<string, unknown>;
      const then = next as Record<string, unknown>;
      return Object.keys({ ...now, ...then }).some((key) => now[key] !== then[key]);
    }
    override render() {
      return h(View as FunctionComponent<P>, this.props);
    }
  };
}

/** A callback that stays the same value but always runs its newest version. */
export function useStable<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const newest = useRef(callback);
  newest.current = callback;
  return useRef((...args: A) => newest.current(...args)).current;
}

/** Loads a rarely used view the first time it is shown. */
export function lazy<P extends object>(load: () => Promise<ComponentType<P>>): FunctionComponent<P> {
  let View: ComponentType<P> | undefined;
  return function Lazy(props: P) {
    const [failed, setFailed] = useState(false);
    const [, render] = useState({});
    useEffect(() => {
      if (View) return;
      let shown = true;
      load().then(
        (loaded) => { View = loaded; if (shown) render({}); },
        () => { if (shown) setFailed(true); },
      );
      return () => { shown = false; };
    }, []);
    if (View) return h(View as FunctionComponent<P>, props);
    return failed ? <p class="banner banner-warn" role="alert">This view could not be loaded. Reload to try again.</p> : null;
  };
}
