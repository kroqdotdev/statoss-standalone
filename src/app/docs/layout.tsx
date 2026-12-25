import { DocsNav } from "@/components/docs/DocsNav";
import { stickyAsideCss } from "@/components/docs/nav-size";
import { DOCS_GROUPS } from "@/components/docs/sections";
import { SiteFrame } from "@/components/site/SiteFrame";

/**
 * Drawn for each request: the examples name this server's own address,
 * which the image does not know when it is built.
 */
export const dynamic = "force-dynamic";

/**
 * The docs: a sidebar of grouped pages and one page of prose at a time. The
 * sidebar holds all its pages without a scroll of its own: it sticks only in
 * a window tall enough to show them all, and otherwise scrolls with the page
 * (see nav-size.ts).
 */
export default function DocsLayout({ children }: LayoutProps<"/docs">) {
  return (
    <SiteFrame>
      <main className="mx-auto w-full max-w-[74rem] px-5 py-10 sm:px-8 sm:py-16">
        <div className="grid gap-8 lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-10">
          <aside data-docs-aside="" className="lg:self-start">
            <style>{stickyAsideCss(DOCS_GROUPS)}</style>
            <DocsNav groups={DOCS_GROUPS} />
          </aside>
          <div className="min-w-0">{children}</div>
        </div>
      </main>
    </SiteFrame>
  );
}
