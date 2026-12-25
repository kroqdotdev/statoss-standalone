import { serverLimits } from "@/lib/server-limits";
import { pageFromFile } from "@/app/app/config-file";
import { getDrizzle } from "@/db";
import type { Metadata } from "next";
import { AppearanceForm } from "@/components/app/AppearanceForm";
import { pageMonitors } from "@/lib/dashboard-data";
import { ownedPage } from "@/lib/dashboard-data";
import { timezones } from "@/lib/format";
import { assetStamps } from "@/lib/page-assets";
import { pageUrl } from "@/lib/pages";
import { clampRange, rangesWithin } from "@/lib/ranges";
import { setting } from "@/lib/settings";

export const metadata: Metadata = { title: "Appearance" };

export default async function AppearanceSettings(
  props: PageProps<"/app/[pageId]/settings/appearance">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  const limits = serverLimits();
  const base = pageUrl(page).replace(/\/$/, "");
  const stamps = assetStamps(page.id);
  const monitors = pageMonitors(page.id);
  const hidden = new Set(page.overviewHidden ?? []);
  return (
    <AppearanceForm
      fromFile={pageFromFile(getDrizzle(), page)}
      page={{
        id: page.id,
        name: page.name,
        description: page.description,
        supportUrl: page.supportUrl,
        accent: page.accent ?? "",
        theme: page.theme,
        timezone: page.timezone,
        noindex: page.noindex,
        showDeploys: page.showDeploys,
        showLocations: page.showLocations,
        defaultRange: clampRange(page.defaultRange, limits.historyDays),
        foldGroups: page.foldGroups,
        overview: page.overview,
        // The setting off takes the credit off every page: no box to tick.
        poweredBy: setting("poweredBy") ? page.poweredBy : null,
        customCss: page.customCss ?? "",
        footerLinks: page.footerLinks,
        vendorsCount: monitors.some((m) => m.vendorUrl !== null)
          ? page.vendorsCount
          : null,
      }}
      monitors={monitors.map((m) => ({
        id: m.id,
        name: m.name,
        group: m.groupName?.trim() || null,
        listed: !hidden.has(m.id),
      }))}
      logoUrl={stamps.logo ? `${base}/logo?v=${stamps.logo}` : null}
      faviconUrl={stamps.favicon ? `${base}/favicon?v=${stamps.favicon}` : null}
      timezones={timezones()}
      ranges={rangesWithin(limits.historyDays).map((r) => ({
        key: r.key,
        // "The last 24 hours", "The last year".
        label: `${r.phrase[0].toUpperCase()}${r.phrase.slice(1)}`,
      }))}
    />
  );
}
