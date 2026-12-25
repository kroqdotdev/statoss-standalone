import { pagerDutyV1 } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** PagerDuty's Events API v1, served at api.<root>/generic/2010-04-15/create_event.json. */
export const POST = pagerDutyV1;
