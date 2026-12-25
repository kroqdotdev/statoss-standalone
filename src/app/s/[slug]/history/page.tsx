import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  renderHistoryPage,
  statusPageMetadata,
} from "@/lib/render-status-page";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

export async function generateMetadata(
  props: PageProps<"/s/[slug]/history">,
): Promise<Metadata> {
  const { slug } = await props.params;
  return statusPageMetadata(findPageBySlug(slug), `/s/${slug}`, {
    path: "/history",
    title: "Incident history",
  });
}

export default async function SlugHistoryPage(
  props: PageProps<"/s/[slug]/history">,
) {
  const [{ slug }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = findPageBySlug(slug);
  if (!page) notFound();
  return renderHistoryPage(page, searchParams, `/s/${slug}`);
}
