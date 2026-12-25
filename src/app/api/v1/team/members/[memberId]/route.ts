import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { changeRoleFor, noContent, removeMemberFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/team/members/[memberId]">;

/** Makes a member an admin or an admin a member: {"role": "admin" | "member"}. The owner's role never changes. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { memberId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      changeRoleFor(getDrizzle(), caller, request, memberId, body),
    );
  });
}

/** Removes a person from the team. The owner stays. */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { memberId } = await props.params;
    await removeMemberFor(getDrizzle(), caller, request, memberId);
    return noContent();
  });
}
