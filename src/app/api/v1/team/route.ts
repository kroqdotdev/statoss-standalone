import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { getTeam } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** The team: its people, its open invitations and its seats. For the owner and admins. */
export function GET(request: Request) {
  return handle(() =>
    apiJson(getTeam(getDrizzle(), authenticate(request), Date.now())),
  );
}
