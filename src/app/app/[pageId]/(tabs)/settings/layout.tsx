import { SectionLayout } from "@/components/app/SectionNav";

/**
 * Settings are split by what the owner is trying to do: what the page is,
 * how it looks, who can see it, who is told, where it lives, and how to
 * share it. One form and one Save on each screen.
 */
export default async function SettingsLayout(
  props: LayoutProps<"/app/[pageId]/settings">,
) {
  const { pageId } = await props.params;
  const base = `/app/${pageId}/settings`;
  const items = [
    { href: base, label: "General" },
    { href: `${base}/appearance`, label: "Appearance" },
    { href: `${base}/access`, label: "Access" },
    { href: `${base}/alerts`, label: "Notifications" },
    { href: `${base}/domain`, label: "Domain" },
    { href: `${base}/embed`, label: "Share" },
  ];
  return (
    <SectionLayout groups={[{ items }]} label="Settings sections">
      {/* A form's column is 40rem at most: the headings' 11rem and the 2rem between them come before it. */}
      <div className="max-w-[53rem]">{props.children}</div>
    </SectionLayout>
  );
}
