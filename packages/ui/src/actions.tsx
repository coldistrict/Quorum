import type { ActionCard, ProviderRole } from "@collab/contracts";
import { useRef, useState } from "preact/hooks";
import { appName, desktop, signIn } from "./desktop.ts";
import { Icon, PROVIDER_NAME, ProviderMark } from "./ui.tsx";

/** Codex's own questions label their fields, so only a note on why it stopped is left. */
export function bodyText(action: ActionCard): string {
  const asked = action.questions?.map((q) => `${q.id}: ${q.question} ${(q.options ?? []).join(" / ")}`).join("\n");
  return (asked && action.body.endsWith(asked) ? action.body.slice(0, -asked.length) : action.body).trim();
}

export function ActionDrawer({
  actions,
  heldForMemory,
  onRetry,
  onAction,
}: {
  actions: ActionCard[];
  /** The pause will be lifted without the person. */
  heldForMemory?: boolean | undefined;
  onRetry: (agent: ProviderRole) => Promise<void>;
  onAction: (card: ActionCard, label: string, details?: string) => Promise<void>;
}) {
  // A second click before the reply would decide twice.
  const [sending, setSending] = useState<{ card: string; label: string } | null>(null);
  const deciding = useRef(false);
  async function decide(card: ActionCard, label: string, details = ""): Promise<void> {
    if (deciding.current) return;
    deciding.current = true;
    setSending({ card: card.id, label });
    try {
      if (label === "Retry preflight" && card.agent) await onRetry(card.agent);
      else await onAction(card, label, details);
    } finally {
      deciding.current = false;
      setSending(null);
    }
  }
  function sendOnReturn(event: KeyboardEvent, action: ActionCard, answer: string): void {
    if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
    event.preventDefault();
    const label = action.requiresDetailsFor?.length === 1 ? action.requiresDetailsFor[0] : undefined;
    if (label && action.actions.includes(label) && answer.trim() && !event.repeat) void decide(action, label, answer);
  }
  const [details, setDetails] = useState<Record<string, string>>({});
  // Cancelling from a reconciliation card ends the whole run; require a
  // second, explicitly labelled click so a cleanup-minded click cannot
  // kill a healthy collaboration.
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, Record<string, string>>>({});
  const [armedCancel, setArmedCancel] = useState<string | null>(null);
  return (
    <aside class="card attention" aria-labelledby="actions-heading">
      <div class="attention-head">
        <span class="attention-icon" aria-hidden="true">
          {Icon.message({ size: 18 })}
        </span>
        <div>
          {heldForMemory && <p class="eyebrow">Paused for memory</p>}
          <h2 id="actions-heading">
            {heldForMemory ? "This continues by itself" : `Your input is needed${actions.length > 1 ? ` (${actions.length})` : ""}`}
          </h2>
        </div>
      </div>
      {heldForMemory ? (
        <p role="status">
          Your Mac is very low on memory. {appName} continues this review once memory has been free for a while, so you
          can leave it. You can also retry now or cancel. If you quit {appName} first, press Retry next time.
        </p>
      ) : null}
      {!actions.length ? <p>No user action is currently required.</p> : null}
      {actions.map((action) => (
        <article key={action.id} class="action-card">
          <div class="action-card-head">
            {action.agent ? <ProviderMark role={action.agent} size="sm" /> : null}
            <h3>{action.title}</h3>
          </div>
          {bodyText(action) && <p class="action-body">{bodyText(action)}</p>}
          {action.command ? (
            <p>
              <strong>Command/tool:</strong> <code>{action.command}</code>
            </p>
          ) : null}
          {action.paths?.length ? (
            <p>
              <strong>Paths:</strong> {action.paths.join(", ")}
            </p>
          ) : null}
          {action.questions?.length ? (
            action.questions.map((question) => (
              <label key={question.id}>
                {question.question}
                <textarea
                  rows={2}
                  value={questionAnswers[action.id]?.[question.id] ?? ""}
                  onKeyDown={(event) => sendOnReturn(event, action, details[action.id] ?? "")}
                  onInput={(event) => {
                    const answers = {
                      ...questionAnswers[action.id],
                      [question.id]: event.currentTarget.value,
                    };
                    setQuestionAnswers((current) => ({ ...current, [action.id]: answers }));
                    setDetails((current) => ({
                      ...current,
                      [action.id]: action.questions!.every((q) => answers[q.id]?.trim())
                        ? JSON.stringify(answers)
                        : "",
                    }));
                  }}
                />
                {question.options?.length ? <small>Options: {question.options.join(" / ")}</small> : null}
              </label>
            ))
          ) : action.requiresDetailsFor?.length ? (
            <label class="action-details">
              {action.detailsLabel ?? "Details"}
              <textarea
                value={details[action.id] ?? ""}
                required
                rows={4}
                placeholder="Type your answer…"
                onInput={(event) =>
                  setDetails((current) => ({
                    ...current,
                    [action.id]: event.currentTarget.value,
                  }))
                }
                onKeyDown={(event) => sendOnReturn(event, action, event.currentTarget.value)}
              />
              <small>
                {action.requiresDetailsFor.length === 1
                  ? `${desktop ? "⌘ Return" : "⌘ / Ctrl + Enter"} sends it.`
                  : `Needed for ${action.requiresDetailsFor.join(" or ")}.`}
              </small>
            </label>
          ) : null}
          <div class="button-row">
            {desktop && action.kind === "preflight" && action.agent ? (
              <button type="button" class="btn" onClick={() => signIn(action.agent!)}>
                Sign in to {PROVIDER_NAME[action.agent]}
              </button>
            ) : null}
            {action.actions.map((label, index) => {
              const guardedCancel = label === "Cancel" && action.kind === "uncertain_effect";
              const armed = guardedCancel && armedCancel === action.id;
              const isCancel = label === "Cancel";
              return (
                <button
                  key={label}
                  type="button"
                  class={armed ? "btn btn-danger" : index === 0 && !isCancel ? "btn btn-primary" : "btn"}
                  onClick={() => {
                    if (guardedCancel && !armed) {
                      setArmedCancel(action.id);
                      return;
                    }
                    setArmedCancel(null);
                    void decide(action, label, details[action.id]);
                  }}
                  disabled={sending !== null ||
                    action.requiresDetailsFor?.includes(label) === true &&
                    !(details[action.id] ?? "").trim()
                  }
                >
                  {sending?.card === action.id && sending.label === label ? "Sending…"
                    : armed ? "Click again to cancel the whole run" : isCancel ? "Cancel review" : label}
                </button>
              );
            })}
          </div>
        </article>
      ))}
    </aside>
  );
}
