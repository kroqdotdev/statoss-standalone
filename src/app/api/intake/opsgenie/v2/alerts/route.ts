import { opsgenieCreate } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** Opsgenie's create alert, served at api.<root>/v2/alerts. */
export const POST = opsgenieCreate;
