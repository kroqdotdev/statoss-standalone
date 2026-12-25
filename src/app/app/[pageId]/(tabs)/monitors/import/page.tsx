import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { ImportForm } from "@/components/app/ImportForm";
import { ownedPage } from "@/lib/dashboard-data";
import { monitorRoom } from "@/lib/monitor-ops";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Import" };

export default async function ImportPage(
  props: PageProps<"/app/[pageId]/monitors/import">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  const limits = serverLimits();
  const room = monitorRoom(getDrizzle(), page, limits);
  return (
    <div className="max-w-[44rem]">
      <p className="text-[13.5px]">
        <Link
          href={`/app/${page.id}/monitors`}
          className="text-muted hover:text-ink"
        >
          Monitors
        </Link>
      </p>
      <h2 className="mt-2 text-[20px] leading-tight font-medium">
        Import from another service
      </h2>
      <p className="text-muted mt-1 text-[14.5px] leading-relaxed">
        Heartbeats get new ping URLs. Statuspage components become components,
        their incidents become history.
      </p>
      <div className="mt-6">
        <ImportForm pageId={page.id} room={room} />
      </div>
    </div>
  );
}
