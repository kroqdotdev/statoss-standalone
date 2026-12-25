"use server";

import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import { audit } from "@/lib/audit";
import { revokePersonGrant } from "@/lib/oauth";
import { requireSession } from "@/lib/session";

/**
 * Revokes one of the signed-in person's grants, with all its tokens and
 * the API keys it made. For a claimed agent, its identity assertion stops
 * working too.
 */
export async function revokeGrant(formData: FormData): Promise<void> {
  const session = await requireSession();
  const taken = revokePersonGrant(
    getDrizzle(),
    session.user.id,
    String(formData.get("grantId") ?? ""),
  );
  if (taken) {
    await audit(taken.teamId, session.user, "oauth.revoked", {
      type: "oauth-client",
      id: taken.clientId,
      label: taken.clientName,
    });
    // The API keys the app made went with it.
    for (const key of taken.keys)
      await audit(
        taken.teamId,
        session.user,
        "api-key.revoked",
        {
          type: "api-key",
          id: key.id,
          label: `${key.name} (${key.prefix}...)`,
        },
        `made by ${key.app ?? taken.clientName}`,
      );
  }
  revalidatePath("/app/account/connected-apps");
}
