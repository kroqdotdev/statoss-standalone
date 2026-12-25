import { getDrizzle } from "@/db";
import { authenticate, handle } from "@/lib/api";
import { noContent, revokeKeyFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Revokes a key: whatever uses it stops working. */
export function DELETE(
  request: Request,
  props: RouteContext<"/api/v1/keys/[keyId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { keyId } = await props.params;
    revokeKeyFor(getDrizzle(), caller, request, keyId);
    return noContent();
  });
}
