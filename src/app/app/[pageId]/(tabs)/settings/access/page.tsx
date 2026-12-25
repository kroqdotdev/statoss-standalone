import type { Metadata } from "next";
import { pageFromFile } from "@/app/app/config-file";
import { asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { pageViewer } from "@/db/schema";
import {
  AccessForm,
  AddViewerForm,
  ViewerKeyForm,
  ViewerRow,
} from "@/components/app/PrivateForms";
import { SettingsSection } from "@/components/app/SettingsSection";
import { ownedPage } from "@/lib/dashboard-data";
import { env } from "@/lib/env";
import { isLocked, pageToken } from "@/lib/page-access";

export const metadata: Metadata = { title: "Access" };

export default async function AccessSettings(
  props: PageProps<"/app/[pageId]/settings/access">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  const password = page.passwordHash !== null;
  const viewers = page.isPrivate
    ? getDrizzle()
        .select()
        .from(pageViewer)
        .where(eq(pageViewer.pageId, page.id))
        .orderBy(asc(pageViewer.email))
        .all()
    : [];
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const who = page.isPrivate
    ? "Your team and the people you allow below. Everyone else is asked to sign in."
    : password
      ? "Anyone with the password. A browser that has entered it is let in for a month."
      : "Anyone with the link.";
  return (
    <>
      <AccessForm
        page={{
          id: page.id,
          isPrivate: page.isPrivate,
          hasPassword: password,
          viewerDomains: page.viewerDomains,
          viewerNetworks: page.viewerNetworks,
        }}
        who={who}
        passwordFromFile={
          pageFromFile(getDrizzle(), page)?.includes("passwordHash") ?? false
        }
        mail={env.smtp !== undefined}
        embedKey={!page.isPrivate && isLocked(page) ? pageToken(page) : null}
      />
      {page.isPrivate && (
        <>
          <SettingsSection
            title="People"
            description="Single addresses, added one at a time."
          >
            <AddViewerForm pageId={page.id} />
            {viewers.length > 0 && (
              // The row sets no sides of its own for a sheet: they are set here.
              <ul className="sheet sheet-list mt-5">
                {viewers.map((v) => (
                  <ViewerRow
                    key={v.id}
                    viewer={{
                      id: v.id,
                      email: v.email,
                      lastSignedInAt: v.lastSignedInAt?.getTime() ?? null,
                    }}
                    now={now}
                  />
                ))}
              </ul>
            )}
          </SettingsSection>
          <SettingsSection
            title="Key"
            description="What lets embeds and feeds through while the page is private."
          >
            <ViewerKeyForm pageId={page.id} pageKey={pageToken(page)} />
          </SettingsSection>
        </>
      )}
    </>
  );
}
