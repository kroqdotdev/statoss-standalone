import type { Metadata } from "next";
import { pageFromFile } from "@/app/app/config-file";
import { deletePage } from "@/app/app/actions";
import { DeletePageForm } from "@/components/app/DeletePageForm";
import { PageSettingsForm } from "@/components/app/PageSettingsForm";
import { SettingsSection } from "@/components/app/SettingsSection";
import { ownedPage } from "@/lib/dashboard-data";
import { getDrizzle } from "@/db";
import { env } from "@/lib/env";
import {
  checkLocations,
  choiceRegions,
  homePlaceRegions,
  homeRegionViews,
} from "@/lib/locations";
import { pageAlertRuleCount } from "@/lib/page-rules";
import { canManage } from "@/lib/teams";

export const metadata: Metadata = { title: "Settings" };

export default async function GeneralSettings(
  props: PageProps<"/app/[pageId]/settings">,
) {
  const { pageId } = await props.params;
  const { team, page } = await ownedPage(pageId);
  const root = env.rootDomain;
  const locations = checkLocations();
  const regions = locations.length > 1;
  const home = homeRegionViews(homePlaceRegions(), page.homePlaces);
  return (
    <>
      <PageSettingsForm
        page={{
          id: page.id,
          name: page.name,
          slug: page.slug,
          description: page.description ?? "",
          supportUrl: page.supportUrl ?? "",
          uptimeTarget: page.uptimeTarget,
        }}
        addressPrefix={
          root ? "https://" : `${env.appUrl.replace(/^https?:\/\//, "")}/s/`
        }
        addressSuffix={root ? `.${root}` : ""}
        fromFile={pageFromFile(getDrizzle(), page)}
        regions={
          regions
            ? {
                locations,
                latency: choiceRegions(page.latencyLocations),
                uptime: page.uptimeRegions ?? locations.map((l) => l.name),
                home,
              }
            : null
        }
      />
      <SettingsSection title="Delete this page" danger>
        {canManage(team) ? (
          <>
            <p className="text-muted text-[13.5px] leading-relaxed">
              Removes the page, its monitors and their history. No undo.
            </p>
            <DeletePageForm
              pageId={page.id}
              name={page.name}
              rules={pageAlertRuleCount(getDrizzle(), page.id)}
              action={deletePage}
            />
          </>
        ) : (
          <p className="text-muted text-[13.5px] leading-relaxed">
            The owner and admins can delete this page.
          </p>
        )}
      </SettingsSection>
    </>
  );
}
