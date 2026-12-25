import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  incidentTitle,
  renderIncidentPage,
  statusPageMetadata,
} from "@/lib/render-status-page";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

export async function generateMetadata(
  props: PageProps<"/s/[slug]/incidents/[incidentId]">,
): Promise<Metadata> {
  const { slug, incidentId } = await props.params;
  const page = findPageBySlug(slug);
  const title = page ? incidentTitle(page, incidentId) : null;
  return statusPageMetadata(
    page,
    `/s/${slug}`,
    title ? { path: `/incidents/${incidentId}`, title } : null,
  );
}

export default async function SlugIncidentPage(
  props: PageProps<"/s/[slug]/incidents/[incidentId]">,
) {
  const [{ slug, incidentId }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = findPageBySlug(slug);
  if (!page) notFound();
  return renderIncidentPage(page, incidentId, searchParams, `/s/${slug}`);
}
