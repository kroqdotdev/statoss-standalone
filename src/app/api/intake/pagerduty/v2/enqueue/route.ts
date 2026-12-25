import { pagerDutyV2 } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** PagerDuty's Events API v2, served at api.<root>/v2/enqueue. */
export const POST = pagerDutyV2;
