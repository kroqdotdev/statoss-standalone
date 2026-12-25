import { redirect } from "next/navigation";
import { ownedPage } from "@/lib/dashboard-data";
import { onCallOn } from "@/lib/on-call";

/**
 * A page's alerts are On-call's list, filtered to the page. Without
 * on-call the page's alerts are its notification settings.
 */
export default async function PageAlerts(
  props: PageProps<"/app/[pageId]/alerts">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId, true);
  if (!onCallOn())
    redirect(`/app/${encodeURIComponent(page.id)}/settings/alerts`);
  redirect(`/app/on-call?page=${encodeURIComponent(page.id)}`);
}
