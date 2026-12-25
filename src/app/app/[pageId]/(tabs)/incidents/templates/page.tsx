import type { Metadata } from "next";
import { getDrizzle } from "@/db";
import { EmptyState } from "@/components/app/EmptyState";
import { SettingsNav } from "@/components/app/SettingsNav";
import { TemplateCard } from "@/components/app/TemplateCard";
import { TemplateForm } from "@/components/app/TemplateForm";
import { ownedPage, pageMonitors } from "@/lib/dashboard-data";
import { templateViews } from "@/lib/templates";
import { provisionedIds } from "@/lib/config-file/marks";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Templates" };

export default async function Templates(
  props: PageProps<"/app/[pageId]/incidents/templates">,
) {
  const { pageId } = await props.params;
  const { page } = await ownedPage(pageId);
  const templates = templateViews(getDrizzle(), page.id);
  const monitors = pageMonitors(page.id).map((m) => ({
    id: m.id,
    name: m.name,
  }));
  const base = `/app/${page.id}/incidents`;
  const fileTemplates = provisionedIds(getDrizzle(), "template");
  return (
    <>
      <SettingsNav
        label="Incident sections"
        items={[
          { href: base, label: "Incidents" },
          { href: `${base}/templates`, label: "Templates" },
        ]}
      />
      <div className="mt-7 grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0">
          <h2 className="display-sm text-[1.25rem]">Templates</h2>
          <p className="text-muted mt-1 max-w-[36rem] text-[14.5px] leading-relaxed">
            A template fills the incident form in one pick: title, status,
            impact, first update and the monitors it affects.
          </p>
          {templates.length === 0 ? (
            <EmptyState className="mt-5">No templates yet.</EmptyState>
          ) : (
            // The card sets no sides of its own for a sheet: they are set here.
            <ul className="sheet sheet-list mt-5">
              {templates.map((t) => (
                <TemplateCard
                  key={t.id}
                  pageId={page.id}
                  template={t}
                  monitors={monitors}
                  fromFile={fileTemplates.has(t.id)}
                />
              ))}
            </ul>
          )}
        </div>
        <aside>
          <div className="panel p-5 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto">
            <h3 className="mb-4 text-[16px] font-medium">New template</h3>
            <TemplateForm pageId={page.id} monitors={monitors} />
          </div>
        </aside>
      </div>
    </>
  );
}
