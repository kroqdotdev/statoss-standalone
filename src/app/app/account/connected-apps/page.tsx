import type { Metadata } from "next";
import { inArray } from "drizzle-orm";
import { FormSection } from "@/components/app/FormSection";
import { ContextRow, RowMenuButton } from "@/components/app/Menu";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { organization } from "@/db/schema";
import { grantsOf } from "@/lib/oauth";
import { requireSession } from "@/lib/session";
import { revokeGrant } from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Connected apps" };

/** What the confirmation says of the API keys an app made, which go with it. */
function gone(keys: number): string {
  if (keys === 0) return "";
  return keys === 1
    ? ", and the API key it made is deleted"
    : `, and the ${keys} API keys it made are deleted`;
}

/** The apps the signed-in person let act for them, each with a way to revoke it. */
export default async function ConnectedAppsPage() {
  const session = await requireSession();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const grants = grantsOf(db, session.user.id, now);
  const teamIds = [...new Set(grants.map((g) => g.teamId))];
  const teamName = new Map(
    teamIds.length === 0
      ? []
      : db
          .select({ id: organization.id, name: organization.name })
          .from(organization)
          .where(inArray(organization.id, teamIds))
          .all()
          .map((t) => [t.id, t.name]),
  );
  return (
    <FormSection
      title="Connected apps"
      description="Apps and agents you let act for you, through OAuth."
    >
      {grants.length === 0 ? (
        <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">
          No apps connected.
        </p>
      ) : (
        <ul className="sheet sheet-list">
          {grants.map((g) => (
            <ContextRow
              key={g.id}
              as="li"
              label={`More for ${g.client.name}`}
              items={[
                {
                  label: "Revoke",
                  action: revokeGrant,
                  fields: { grantId: g.id },
                  confirm: `Revoke ${g.client.name}? It stops working${gone(g.keys)}.`,
                  danger: true,
                },
              ]}
              className="sheet-row flex items-center gap-3 px-4 py-3 lg:px-5"
            >
              <div className="min-w-0 flex-1 text-[14.5px]">
                <div className="font-medium break-words">{g.client.name}</div>
                <div className="text-muted mt-0.5 text-[13.5px] break-words">
                  {g.client.host ? `${g.client.host}, ` : ""}
                  {teamName.get(g.teamId) ?? "a team"},{" "}
                  {g.scope === "read write" ? "read and write" : "read only"},{" "}
                  {g.appName ? `only ${g.appName}` : "every app"}
                </div>
              </div>
              <span className="text-muted shrink-0 text-[13.5px]">
                {g.lastUsedAt === null ? (
                  "Never used"
                ) : (
                  <>
                    Used <LocalTime ts={g.lastUsedAt} style="when" now={now} />
                  </>
                )}
              </span>
              <RowMenuButton />
            </ContextRow>
          ))}
        </ul>
      )}
    </FormSection>
  );
}
