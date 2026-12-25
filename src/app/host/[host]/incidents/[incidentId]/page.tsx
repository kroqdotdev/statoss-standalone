import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  incidentTitle,
  renderIncidentPage,
  statusPageMetadata,
} from "@/lib/render-status-page";
import { pageAtHost } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

/** An incident's page on the status page's own hostname; see ../../page.tsx. */
export async function generateMetadata(
  props: PageProps<"/host/[host]/incidents/[incidentId]">,
): Promise<Metadata> {
  const { host, incidentId } = await props.params;
  const page = pageAtHost(host);
  const title = page ? incidentTitle(page, incidentId) : null;
  return statusPageMetadata(
    page,
    "/",
    title ? { path: `/incidents/${incidentId}`, title } : null,
  );
}

export default async function HostIncidentPage(
  props: PageProps<"/host/[host]/incidents/[incidentId]">,
) {
  const [{ host, incidentId }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = pageAtHost(host);
  if (!page) notFound();
  return renderIncidentPage(page, incidentId, searchParams, "/");
}
