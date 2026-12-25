import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { renderStatusPage, statusPageMetadata } from "@/lib/render-status-page";
import { APP_HOST, pageAtHost } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

/**
 * The rewrite target for requests on a page's own hostname, and for "/" on
 * the app's own address (src/lib/status-page-host.ts). Links on the page
 * point at "/" because, from the visitor's side, the page is the root.
 */
export async function generateMetadata(
  props: PageProps<"/host/[host]">,
): Promise<Metadata> {
  const { host } = await props.params;
  return statusPageMetadata(pageAtHost(host), "/");
}

export default async function HostStatusPage(props: PageProps<"/host/[host]">) {
  const [{ host }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const page = pageAtHost(host);
  // No front page chosen: the app's own root is the dashboard, which sends
  // a visitor who is not signed in to the sign-in page.
  if (!page && host.toLowerCase() === APP_HOST) redirect("/app");
  if (!page) notFound();
  return renderStatusPage(page, searchParams, "/");
}
