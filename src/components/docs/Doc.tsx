import type { ReactNode } from "react";
import { DocNext } from "./DocNext";
import { DOCS_SECTIONS } from "./sections";

export interface DocTocEntry {
  id: string;
  label: string;
}

/** The prose styles every docs page shares: one column, quiet headings, code in pills. */
export const PROSE =
  "[&_p]:text-muted [&_ul]:text-muted [&_ol]:text-muted space-y-8 text-[15.5px] leading-relaxed [&_code]:rounded [&_code]:bg-(--bg-sunken) [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[13.5px] [&_code]:break-words [&_h2]:mt-10 [&_h2]:scroll-mt-24 [&_h2]:text-[18px] [&_h2]:font-medium [&_h3]:mt-6 [&_h3]:scroll-mt-24 [&_h3]:text-[15.5px] [&_h3]:font-medium [&_ol]:mt-3 [&_ol]:list-decimal [&_ol]:space-y-1.5 [&_ol]:pl-5 [&_p]:mt-3 [&_pre]:mt-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-(--bg-sunken) [&_pre]:p-4 [&_pre]:text-[13px] [&_pre]:leading-relaxed [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:mt-4 [&_table]:w-full [&_table]:text-[14px] [&_td]:border-t [&_td]:border-(--rule) [&_td]:py-2 [&_td]:pr-4 [&_td]:align-top [&_th]:pr-4 [&_th]:pb-2 [&_th]:text-left [&_th]:font-medium [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5";

/**
 * One docs page: a title, a lede, the contents, an optional figure, the
 * prose and a link to the next page. The sidebar comes from the layout.
 * The contents are a row of links under the lede, and from 1280px a
 * column beside the article that stays in view while it is read.
 */
export function Doc({
  title,
  lede,
  toc,
  figure,
  wide = false,
  children,
}: {
  title: string;
  lede?: string;
  toc?: DocTocEntry[];
  /** The product, drawn in its frame, between the contents and the prose. */
  figure?: ReactNode;
  /** Prose at the full width of the column, for the index, which has no contents. */
  wide?: boolean;
  children: ReactNode;
}) {
  const contents = toc && toc.length > 0 ? toc : null;
  return (
    <article
      className={
        contents ? "xl:grid xl:grid-cols-[minmax(0,1fr)_11rem] xl:gap-10" : ""
      }
    >
      <div className="min-w-0">
        <h1 className="display-sm text-[2.4rem] sm:text-[2.9rem]">{title}</h1>
        {lede && (
          <p className="text-muted mt-4 max-w-[40rem] text-[16.5px] leading-relaxed">
            {lede}
          </p>
        )}
        {contents && (
          <nav
            aria-label="On this page"
            className="border-rule mt-6 flex flex-wrap gap-x-4 gap-y-1 border-y py-3 text-[13.5px] xl:hidden"
          >
            {contents.map((entry) => (
              <a
                key={entry.id}
                href={`#${entry.id}`}
                className="text-muted hover:text-ink flex items-center pointer-coarse:min-h-11"
              >
                {entry.label}
              </a>
            ))}
          </nav>
        )}
        {figure && <div className="mt-8">{figure}</div>}
        <div className={`mt-8 ${wide ? "" : "max-w-[42rem]"} ${PROSE}`}>
          {children}
        </div>
        <div className="max-w-[42rem]">
          <DocNext sections={DOCS_SECTIONS} />
        </div>
      </div>
      {contents && (
        <aside className="hidden xl:block">
          <nav
            aria-label="On this page"
            className="sticky top-8 max-h-[calc(100dvh-4rem)] overflow-y-auto pt-3 text-[13.5px]"
          >
            <p className="text-ink mb-2 font-medium">On this page</p>
            <ul className="border-rule border-l">
              {contents.map((entry) => (
                <li key={entry.id}>
                  <a
                    href={`#${entry.id}`}
                    className="text-muted hover:text-ink block py-1 pl-3 leading-snug"
                  >
                    {entry.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </aside>
      )}
    </article>
  );
}
