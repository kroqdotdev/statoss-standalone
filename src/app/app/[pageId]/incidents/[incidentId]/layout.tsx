import { ownedPage } from "@/lib/dashboard-data";

/**
 * The page is looked up here, above this segment's not-found, so a deleted
 * page says so and only a missing incident says "incident".
 */
export default async function IncidentLayout(
  props: LayoutProps<"/app/[pageId]/incidents/[incidentId]">,
) {
  const { pageId } = await props.params;
  await ownedPage(pageId);
  return props.children;
}
