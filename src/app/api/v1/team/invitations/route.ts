import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { inviteMemberFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Invites someone by email: {"email": "...", "role": "admin" | "member"}. */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    const result = await inviteMemberFor(
      getDrizzle(),
      caller,
      request,
      body,
      Date.now(),
    );
    return apiJson(result, result.renewed ? 200 : 201);
  });
}
