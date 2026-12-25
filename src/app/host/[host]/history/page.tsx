import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  renderHistoryPage,
  statusPageMetadata,
} from "@/lib/render-status-page";
import { pageAtHost } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

/** The incident history on the status page's own hostname; see ../page.tsx. */
export async function generateMetadata(
  props: PageProps<"/host/[host]/history">,
): Promise<Metadata> {
  const { host } = await props.params;
  return statusPageMetadata(pageAtHost(host), "/", {
    path: "/history",
    title: "Incident history",
  });
}

export default async function HostHistoryPage(
  props: PageProps<"/host/[host]/history">,
) {
  const [{ host }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = pageAtHost(host);
  if (!page) notFound();
  return renderHistoryPage(page, searchParams, "/");
}
