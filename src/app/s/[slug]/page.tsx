import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { renderStatusPage, statusPageMetadata } from "@/lib/render-status-page";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

export async function generateMetadata(
  props: PageProps<"/s/[slug]">,
): Promise<Metadata> {
  const { slug } = await props.params;
  return statusPageMetadata(findPageBySlug(slug), `/s/${slug}`);
}

export default async function SlugStatusPage(props: PageProps<"/s/[slug]">) {
  const [{ slug }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = findPageBySlug(slug);
  if (!page) notFound();
  return renderStatusPage(page, searchParams, `/s/${slug}`);
}
