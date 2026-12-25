import { env } from "../env";
import { readOpsgenie } from "./opsgenie";
import { readPagerDuty } from "./pagerduty";
import type { ImportPlan, Provider } from "./types";

export { applyPlan, type ImportOutcome } from "./apply";
export { ImportError, type ImportPlan, type Provider } from "./types";

/** Reads the other tool's account into a plan; the key is used and forgotten. */
export function readPlan(input: {
  provider: Provider;
  key: string;
  eu: boolean;
  team: Array<{ userId: string; email: string }>;
  now: number;
  fetch?: typeof fetch;
}): Promise<ImportPlan> {
  const common = { ...input, fetch: input.fetch ?? fetch };
  return input.provider === "pagerduty"
    ? readPagerDuty({ ...common, base: env.pagerdutyApiUrl(input.eu) })
    : readOpsgenie({ ...common, base: env.opsgenieApiUrl(input.eu) });
}
