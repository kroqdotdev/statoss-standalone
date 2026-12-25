import Link from "next/link";
import { CopyButton } from "@/components/app/CopyButton";
import { RowMenuButton } from "@/components/app/Menu";
import { formatCount } from "@/lib/format";
import type { PageState } from "@/lib/shell";
import { PageRow } from "./PageRow";
import { StateDot, stateWords } from "./StateDot";

export interface ListedPage {
  id: string;
  name: string;
  state: PageState;
  /** Its public address. */
  url: string;
  /** Its checked monitors, and how many of them are up. */
  up: number;
  monitors: number;
  /** Confirmed subscribers; null where the server allows none. */
  subscribers: number | null;
}

/** The address as the page's own header shows it, with its copy button. */
function Address({ page }: { page: ListedPage }) {
  return (
    // Copy stays beside the address; a long address breaks inside itself.
    <span className="flex items-center gap-x-2">
      <a
        href={page.url}
        target="_blank"
        rel="noreferrer"
        className="link min-w-0 text-[14px] [overflow-wrap:anywhere]"
      >
        {page.url.replace(/^https?:\/\//, "")}
      </a>
      <CopyButton
        text={page.url}
        name={`Copy the address of ${page.name}`}
        className="btn-ghost btn-sm -my-1.5 shrink-0"
      />
    </span>
  );
}

/**
 * A project's status pages as rows of a table on a sheet: each with its
 * state, its public address, its monitors up of those checked, and its
 * subscribers. The name opens the page; the menu has its tabs and the
 * address. On a narrow sheet the address goes under the name.
 */
export function PageList({ pages }: { pages: ListedPage[] }) {
  const subscribers = pages.some((p) => p.subscribers !== null);
  return (
    <div className="sheet @container">
      <table className="sheet-table">
        <thead>
          <tr>
            <th scope="col">Status page</th>
            <th scope="col" className="hidden @2xl:table-cell">
              Address
            </th>
            <th scope="col" className="!px-3 !text-right">
              Monitors up
            </th>
            {subscribers && (
              <th
                scope="col"
                className="hidden !px-3 !text-right @lg:table-cell"
              >
                Subscribers
              </th>
            )}
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {pages.map((p) => {
            const base = `/app/${p.id}`;
            return (
              <PageRow
                key={p.id}
                as="tr"
                label={`${p.name}, status page`}
                address={p.url}
                items={[
                  { label: "Open", href: base },
                  { label: "Monitors", href: `${base}/monitors` },
                  { label: "Incidents", href: `${base}/incidents` },
                  { label: "Subscribers", href: `${base}/subscribers` },
                  { label: "Settings", href: `${base}/settings` },
                  { separator: true },
                  {
                    label: "Open the public page",
                    href: p.url,
                    external: true,
                  },
                ]}
                className="sheet-row align-middle"
              >
                <td>
                  <div className="flex min-w-[8.5rem] items-start gap-2.5">
                    <StateDot state={p.state} className="mt-[6px]" />
                    <div className="min-w-0">
                      <Link
                        href={base}
                        className="block text-[15px] font-medium break-words underline-offset-4 hover:underline"
                      >
                        {p.name}
                      </Link>
                      <p className="text-muted text-[13px] leading-snug">
                        {stateWords(p.state)}
                      </p>
                      <div className="mt-1.5 @2xl:hidden">
                        <Address page={p} />
                      </div>
                    </div>
                  </div>
                </td>
                <td className="hidden @2xl:table-cell">
                  <Address page={p} />
                </td>
                <td className="!px-3 text-right whitespace-nowrap">
                  {p.monitors === 0 ? (
                    <span className="text-muted text-[13.5px]">None</span>
                  ) : (
                    <span className="font-display text-[17px] leading-none font-medium tabular-nums">
                      {formatCount(p.up)}
                      <span className="text-muted text-[14px] font-normal">
                        {" "}
                        of {formatCount(p.monitors)}
                      </span>
                    </span>
                  )}
                </td>
                {subscribers && (
                  <td className="font-display hidden !px-3 text-right text-[17px] leading-none font-medium tabular-nums @lg:table-cell">
                    {p.subscribers === null ? (
                      <span className="text-muted">&ndash;</span>
                    ) : (
                      formatCount(p.subscribers)
                    )}
                  </td>
                )}
                <td className="w-10 !pr-2 !pl-0 text-right lg:!pr-3">
                  <RowMenuButton />
                </td>
              </PageRow>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
