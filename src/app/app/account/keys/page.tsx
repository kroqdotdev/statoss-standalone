import type { Metadata } from "next";
import { and, asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { revokeKey } from "./actions";
import { ApiKeyForm } from "@/components/app/ApiKeyForm";
import { FormSection } from "@/components/app/FormSection";
import { ContextRow, RowMenuButton } from "@/components/app/Menu";
import { listApiKeys } from "@/lib/api-keys";
import { LocalTime } from "@/components/LocalTime";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { visiblePage } from "@/lib/page-visibility";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "API keys" };

export default async function ApiKeysPage() {
  const { team } = await requireTeam();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const pages = db
    .select({ id: statusPage.id, name: statusPage.name })
    .from(statusPage)
    .where(and(eq(statusPage.userId, team.id), visiblePage))
    .orderBy(asc(statusPage.createdAt))
    .all();
  const nameOf = new Map(pages.map((p) => [p.id, p.name]));
  const keys = listApiKeys(db, team.id);
  const manage = canManage(team);
  return (
    <>
      <FormSection
        title="Keys"
        description={
          <>
            A key lets a script, CI or an agent do what the dashboard does,
            through the{" "}
            <a href="/docs/api" className="link">
              API
            </a>{" "}
            and the MCP endpoint.
          </>
        }
      >
        {keys.length === 0 ? (
          <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">No keys yet.</p>
        ) : (
          <ul className="sheet sheet-list">
            {keys.map((k) => (
              <ContextRow
                key={k.id}
                as="li"
                label={`More for ${k.name}`}
                items={
                  manage
                    ? [
                        {
                          label: "Revoke",
                          action: revokeKey,
                          fields: { keyId: k.id },
                          confirm: `Revoke ${k.name}? Anything using it stops working.`,
                          danger: true,
                        },
                      ]
                    : []
                }
                className="sheet-row flex items-center gap-3 px-4 py-3 lg:px-5"
              >
                <div className="min-w-0 flex-1 text-[14.5px]">
                  <div className="font-medium break-words">{k.name}</div>
                  <div className="text-muted mt-0.5 text-[13.5px]">
                    <code className="font-mono text-[12.5px]">
                      {k.prefix}...
                    </code>
                    , {k.access === "write" ? "read and write" : "read only"},{" "}
                    {k.pageId
                      ? `only ${nameOf.get(k.pageId) ?? "one page"}`
                      : "every page"}
                  </div>
                  {k.oauthApp !== null && (
                    <div className="text-muted mt-0.5 text-[13.5px] break-words">
                      Made by {k.oauthApp}
                    </div>
                  )}
                </div>
                <span className="text-muted shrink-0 text-[13.5px]">
                  {k.lastUsedAt === null ? (
                    "Never used"
                  ) : (
                    <>
                      Used{" "}
                      <LocalTime ts={k.lastUsedAt} style="when" now={now} />
                    </>
                  )}
                </span>
                <RowMenuButton />
              </ContextRow>
            ))}
          </ul>
        )}
      </FormSection>
      <FormSection
        title="New key"
        description={
          manage
            ? "Shown once, when it is made."
            : "The owner and admins make API keys."
        }
      >
        {manage && <ApiKeyForm pages={pages} />}
      </FormSection>
    </>
  );
}
