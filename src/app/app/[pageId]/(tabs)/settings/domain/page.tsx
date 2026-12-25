import type { Metadata } from "next";
import { pageFromFile } from "@/app/app/config-file";
import { getDrizzle } from "@/db";
import { CustomDomainForm } from "@/components/app/CustomDomainForm";
import { SettingsSection } from "@/components/app/SettingsSection";
import { ownedPage } from "@/lib/dashboard-data";
import { env } from "@/lib/env";

export const metadata: Metadata = { title: "Domain" };

export default async function DomainSettings(
  props: PageProps<"/app/[pageId]/settings/domain">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  return (
    <SettingsSection
      title="Your own domain"
      description="Serves the page at an address of yours, such as status.example.com."
    >
      <CustomDomainForm
        pageId={page.id}
        domain={page.customDomain}
        serverHost={new URL(env.appUrl).hostname}
        fromFile={
          pageFromFile(getDrizzle(), page)?.includes("customDomain") ?? false
        }
      />
    </SettingsSection>
  );
}
