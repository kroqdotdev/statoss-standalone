import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import { ImportForm } from "@/components/app/OnCallImport";
import { OnCallOff } from "@/components/app/OnCallViews";
import { PageHeader } from "@/components/app/PageHeader";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { getDrizzle } from "@/db";
import { onCallPages } from "@/lib/on-call-views";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Import" };

export default async function Import() {
  const { team } = await requireTeam();
  if (!onCallOn()) return <OnCallOff what="Imports" />;
  // Status pages by name, a project's on-call page as "On-call for Shop".
  const pages = onCallPages(getDrizzle(), team.id).map((p) => ({
    id: p.id,
    name: p.title,
  }));
  return (
    <div>
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: "/app/on-call/schedules", label: "Schedules" },
        ]}
        title="Import"
        sub="Schedules, escalation policies and sources from PagerDuty or Opsgenie."
      />
      <div className="max-w-[40rem]">
        {!canManage(team) ? (
          <p className="text-muted text-[14.5px]">
            The team&apos;s owner and admins import.
          </p>
        ) : pages.length === 0 ? (
          <p className="text-muted text-[14.5px]">
            Sources go on a status page. Make one first.
          </p>
        ) : (
          <ImportForm pages={pages} />
        )}
      </div>
    </div>
  );
}
