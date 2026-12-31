import { useEffect, useRef, useState } from "preact/hooks";
import { COUNCIL_DISCLOSURE_HEADER, type CouncilPolicy } from "@collab/contracts";
import { desktop, renewDesktopSession, sessionEnded } from "./desktop.ts";
import { bootstrap, waitForStream, withSessionLock } from "./session.ts";

/** The window needs a new session before this can be read. */
class SessionEnded extends Error {}

/** Reads from the service while the caller holds the session lock. Others use `Connection.get`. */
export async function read<T>(path: string, failure: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin" });
  if (await sessionEnded(response)) throw new SessionEnded(failure);
  if (!response.ok) throw new Error(failure);
  return response.json();
}

type PostOptions = Pick<RequestInit, "keepalive"> & { councilDisclosure?: CouncilPolicy };
interface Options {
  /** Reads everything again, at the start and after each reconnection. */
  load: () => Promise<void>;
  events: Record<string, (data: any) => void>;
  /** Nothing can be shown without a session or a first reading. */
  onFatal: (message: string) => void;
  onNotice: (message: string) => void;
}
export interface Connection {
  /** A session exists, so actions can be sent. */
  ready: boolean;
  connected: boolean;
  get: <T>(path: string, failure: string) => Promise<T>;
  post: (path: string, payload?: unknown, init?: PostOptions) => Promise<Response>;
  reconnect: () => void;
}

/** Keeps one session and one event stream alive for as long as the page is. */
export function useConnection(options: Options): Connection {
  const latest = useRef(options);
  latest.current = options;
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(false);
  const service = useRef<ReturnType<typeof connect>>();
  service.current ??= connect(latest, setReady, setConnected);
  useEffect(() => {
    service.current!.start();
    return service.current!.stop;
  }, []);
  const { get, post, open } = service.current;
  return { ready, connected, get, post, reconnect: open };
}

function connect(
  latest: { current: Options },
  setReady: (ready: boolean) => void,
  setConnected: (connected: boolean) => void,
) {
  let token = "";
  let stream: EventSource | undefined;
  let stopped = false;
  let starting = true;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let renewal: Promise<void> | undefined;
  let renewedAt = 0;
  let restoring: Promise<string> | undefined;

  function open(): void {
    if (stopped) return;
    clearTimeout(retry);
    stream?.close();
    const own = stream = new EventSource("/api/events", { withCredentials: true });
    own.addEventListener("ready", () => {
      failures = 0;
      setConnected(true);
      if (!starting) void reload();
    });
    own.onerror = () => {
      setConnected(false);
      // The browser retries a dropped stream, but gives up on a refused one.
      if (own !== stream || own.readyState !== EventSource.CLOSED) return;
      clearTimeout(retry);
      retry = setTimeout(recover, failures ? Math.min(30_000, 500 * 2 ** failures) : 0);
      failures++;
    };
    for (const name of Object.keys(latest.current.events)) {
      own.addEventListener(name, (event) => latest.current.events[name]!(JSON.parse((event as MessageEvent).data)));
    }
  }

  async function recover(): Promise<void> {
    try {
      const response = await fetch("/api/system", { credentials: "same-origin" });
      if (await sessionEnded(response)) return await renew();
      if (response.status === 403) {
        return latest.current.onNotice("Your session has expired. Reopen Duet to see the latest progress.");
      }
    } catch {
      // Not reachable yet, or a renewal that came too soon. Try again later.
    }
    open();
  }

  async function reload(): Promise<void> {
    try {
      await withSessionLock(() => latest.current.load(), "shared");
    } catch (error) {
      // Renewing takes the lock for itself, so it must wait until this read
      // has let go of it.
      if (error instanceof SessionEnded) return renew().catch(open);
      latest.current.onNotice("Couldn't sync history. Reload to check the latest status.");
    }
  }

  /** Never call this while holding the session lock. */
  function renew(): Promise<void> {
    return renewal ??= (async () => {
      // A fresh session that is refused at once is a fault, not expiry.
      if (Date.now() - renewedAt < 5000) throw new Error("The window session could not be renewed.");
      token = await withSessionLock(renewDesktopSession);
      renewedAt = Date.now();
      open();
    })().finally(() => { renewal = undefined; });
  }

  async function start(): Promise<void> {
    const capability = window.location.hash.slice(1);
    try {
      await withSessionLock(async () => {
        if (stopped) return;
        token = await bootstrap(capability).catch((error) => {
          // The app can always vouch for its own window.
          if (desktop) return renewDesktopSession();
          throw error;
        });
        if (stopped) return;
        setReady(true);
        open();
        // Wait for the subscription before taking the first snapshot. Merely
        // constructing EventSource doesn't mean its cookie has reached the server.
        await waitForStream(stream!);
        starting = false;
        if (!stopped) await latest.current.load();
      });
    } catch (error) {
      if (error instanceof SessionEnded) return renew().catch(open);
      stop();
      latest.current.onFatal(error instanceof Error ? error.message : String(error));
    }
  }

  function stop(): void {
    stopped = true;
    clearTimeout(retry);
    stream?.close();
  }

  /** Reading twice does no harm, so this one asks again after a renewal. */
  async function get<T>(path: string, failure: string): Promise<T> {
    const once = () => withSessionLock(() => read<T>(path, failure), "shared");
    try {
      return await once();
    } catch (error) {
      if (!(error instanceof SessionEnded)) throw error;
      await renew();
      return once();
    }
  }

  // A second tab can rotate the shared HttpOnly cookie. Only retry when the
  // service explicitly rejected CSRF before dispatch. A lost reply may mean
  // an action already ran, so never replay it after a network failure.
  async function post(path: string, payload: unknown = {}, { councilDisclosure, ...init }: PostOptions = {}): Promise<Response> {
    const body = JSON.stringify(payload);
    const send = () => fetch(path, {
      ...init,
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json", "X-Collab-CSRF": token,
        ...(councilDisclosure ? { [COUNCIL_DISCLOSURE_HEADER]: String(councilDisclosure) } : {})
      },
      body,
    });
    const response = await send();
    // In the app, replace an expired session but leave the decision to resend
    // with the person: the caller reports the refusal.
    if (await sessionEnded(response)) {
      await renew();
      return response;
    }
    if (response.status !== 403 || (await response.clone().json()).error !== "CSRF_REJECTED") {
      return response;
    }
    restoring ??= withSessionLock(() => bootstrap("")).finally(() => { restoring = undefined; });
    token = await restoring;
    return send();
  }

  return { start, stop, open, get, post };
}
