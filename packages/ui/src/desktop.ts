// What changes when the page runs inside Quorum.app instead of a browser tab.
// The app exposes one message channel; everything else is the ordinary web UI.
import type { ProviderRole } from "@collab/contracts";
import { bootstrap } from "./session.ts";

// `globalThis`, because some checks load these modules outside a browser.
const bridge = (globalThis as { webkit?: { messageHandlers?: { quorum?: { postMessage(message: unknown): Promise<any> } } } })
  .webkit?.messageHandlers?.quorum;

export const desktop = Boolean(bridge);
export const appName = desktop ? "Quorum" : "Duet";

/** Ask the app for a new one-time credential. The old session stops working first. */
export async function renewDesktopSession(): Promise<string> {
  const reply = await bridge!.postMessage({ type: "renew" });
  return bootstrap(reply.capability);
}

/** Official sign-in happens in the app and the default browser, never in this page. */
export function signIn(provider: ProviderRole): void {
  void bridge?.postMessage({ type: "signin", provider }).catch(() => {});
}

export async function sessionEnded(response: Response): Promise<boolean> {
  if (!desktop || response.status !== 403) return false;
  const body = await response.clone().json().catch(() => null);
  return typeof body?.error === "string" && body.error.startsWith("SESSION_");
}
