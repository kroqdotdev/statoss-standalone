import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import { NewDashboardForm } from "@/components/app/DashboardForms";
import { PageHeader } from "@/components/app/PageHeader";
import { getDrizzle } from "@/db";
import {
  DASHBOARD_NAME_MAX,
  DASHBOARDS_MAX,
  teamDashboards,
} from "@/lib/dashboards";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "New dashboard" };

export default async function NewDashboardPage() {
  const { team } = await requireTeam();
  const full = teamDashboards(getDrizzle(), team.id).length >= DASHBOARDS_MAX;
  return (
    <div className="max-w-[40rem]">
      <PageHeader
        crumbs={[{ href: "/app/dashboards", label: "Dashboards" }]}
        title="New dashboard"
      />
      {full ? (
        <p className="text-muted text-[14.5px]">
          A team holds {DASHBOARDS_MAX} dashboards.
        </p>
      ) : (
        <NewDashboardForm max={DASHBOARD_NAME_MAX} />
      )}
    </div>
  );
}
