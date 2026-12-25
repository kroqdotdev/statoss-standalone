import { pagerDutyChange } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** PagerDuty's change events, served at api.<root>/v2/change/enqueue. */
export const POST = pagerDutyChange;
