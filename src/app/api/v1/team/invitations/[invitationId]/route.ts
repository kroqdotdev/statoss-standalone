import { getDrizzle } from "@/db";
import { authenticate, handle } from "@/lib/api";
import { cancelInvitationFor, noContent } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Cancels an invitation that has not been answered. */
export function DELETE(
  request: Request,
  props: RouteContext<"/api/v1/team/invitations/[invitationId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { invitationId } = await props.params;
    cancelInvitationFor(
      getDrizzle(),
      caller,
      request,
      invitationId,
      Date.now(),
    );
    return noContent();
  });
}
