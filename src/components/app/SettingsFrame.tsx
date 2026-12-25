import type { ReactNode } from "react";
import type { NavGroup } from "@/lib/app-nav";
import { PageHeader } from "./PageHeader";
import { SectionLayout } from "./SectionNav";
import { SettingsTitle } from "./SettingsTitle";

/**
 * The frame of every Settings screen: the trail back to Settings, the
 * open section's name as the title, the grouped section list on the left
 * and the screen beside it.
 */
export function SettingsFrame({
  groups,
  title,
  children,
}: {
  groups: NavGroup[];
  /** The title where the section is not in the list. */
  title?: string;
  children: ReactNode;
}) {
  return (
    <>
      <PageHeader
        crumbs={[{ href: "/app/account", label: "Settings" }]}
        title={<SettingsTitle groups={groups} fallback={title} />}
      />
      <SectionLayout groups={groups} label="Settings sections">
        {children}
      </SectionLayout>
    </>
  );
}
