import type { Metadata } from "next";
import { ShareEmbed } from "@/components/app/ShareEmbed";
import { ownedPage } from "@/lib/dashboard-data";
import { isLocked, pageToken } from "@/lib/page-access";
import { pageUrl } from "@/lib/pages";

export const metadata: Metadata = { title: "Share" };

export default async function EmbedSettings(
  props: PageProps<"/app/[pageId]/settings/embed">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  return (
    <ShareEmbed
      pageUrl={pageUrl(page)}
      embedKey={isLocked(page) ? pageToken(page) : null}
    />
  );
}
