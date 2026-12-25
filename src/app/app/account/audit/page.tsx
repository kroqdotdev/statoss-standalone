import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { FormSection } from "@/components/app/FormSection";
import { LocalTime } from "@/components/LocalTime";
import { auditCursor, auditEvents, describeAudit } from "@/lib/audit";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Audit log" };

const PER_PAGE = 100;

/** A download, so a plain link rather than a client-side navigation. */
const CSV = "/app/account/audit/csv";

/** The team's audit log, newest first, a hundred at a time. */
export default async function AuditPage(
  props: PageProps<"/app/account/audit">,
) {
  const { team } = await requireTeam();
  if (!canManage(team)) notFound();
  const { after } = await props.searchParams;
  const rows = auditEvents(getDrizzle(), team.id, {
    after: typeof after === "string" ? after : undefined,
    limit: PER_PAGE,
  });
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const last = rows.at(-1);
  return (
    <FormSection
      title="Changes"
      description={
        <>
          Who changed what, newest first.{" "}
          <a href={CSV} download className="link">
            Download CSV
          </a>
        </>
      }
    >
      {rows.length === 0 ? (
        <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">
          {typeof after === "string" ? "No older entries." : "Nothing yet."}
        </p>
      ) : (
        <ul className="sheet sheet-list">
          {rows.map((r) => (
            <li
              key={r.id}
              className="px-4 py-3 text-[14.5px] break-words lg:px-5"
              data-testid="audit-event"
            >
              <span className="block">{describeAudit(r)}</span>
              <span className="text-muted block text-[12.5px]">
                <LocalTime ts={r.at.getTime()} style="dateTime" now={now} />,{" "}
                {r.actor}
                {r.address && <>, {r.address}</>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {rows.length === PER_PAGE && last && (
        <p className="mt-4 text-[14px]">
          <Link
            href={`/app/account/audit?after=${auditCursor(last)}`}
            className="link"
          >
            Older
          </Link>
        </p>
      )}
    </FormSection>
  );
}
