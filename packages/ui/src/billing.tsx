import type { BillingStatus } from "@collab/contracts";

export function billingLabel(status: BillingStatus | undefined): string {
  if (status?.simulated) return "Demo billing — not a proven route";
  if (!status) return "Preflight pending";
  return status.route === "subscription_allowance"
    ? "Subscription allowance"
    : status.route === "existing_credits"
      ? "Existing credits"
      : status.route === "blocked"
        ? "Billing blocked"
        : "Billing route unknown";
}

export function BillingChip({ status }: { status: BillingStatus | undefined }) {
  const tone = status?.simulated
    ? "simulated"
    : status?.route === "subscription_allowance"
      ? "ok"
      : status?.route === "existing_credits"
        ? "warn"
        : status?.route === "blocked"
          ? "bad"
          : "muted";
  return (
    <span class={`chip chip-${tone}`} title={status?.proof.join("\n")}>
      {billingLabel(status)}
    </span>
  );
}
