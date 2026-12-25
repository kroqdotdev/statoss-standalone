import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { createKeyFor, listKeys } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** The account's API keys, newest first: never the key itself. For the owner and admins. */
export function GET(request: Request) {
  return handle(() => apiJson(listKeys(getDrizzle(), authenticate(request))));
}

/**
 * Makes a key: {"name": "CI", "access": "read" | "write", "pageId": "..."}.
 * No broader than the key making it; one made through a connected app is deleted when the app is disconnected or its access revoked. The secret is in this answer only.
 */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(
      createKeyFor(getDrizzle(), caller, request, body, Date.now()),
      201,
    );
  });
}
