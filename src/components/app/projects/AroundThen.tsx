import Link from "next/link";
import { Suspense } from "react";
import { AppTag } from "@/components/app/AppMark";
import { LevelMark } from "@/components/app/LevelMark";
import { LocalTime, LocalWindow } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import type { StatusPage } from "@/db/schema";
import {
  aroundCounts,
  aroundFacts,
  deployNames,
  type AroundFacts,
  type AroundWindow,
} from "@/lib/around";
import { formatCount, formatDuration, pluralize } from "@/lib/format";

/**
 * Around this time, on an incident's page and on an alert's: what else
 * happened in the page's project just then. The last deploy before it,
 * the apps' events and error log lines in the window, and the issues
 * first seen in it. Nothing at all for a project with no app or a team
 * without errors. The deploy and the issues come with the page; the
 * counts follow once ClickHouse answers, and read "?" when it does not.
 * A count from before what the team keeps has no line: it would read 0.
 * The heading and the window are on the paper; the lines are a list on a
 * sheet, and the new issues a second one under their own label.
 */

const LINE = "px-4 py-2.5 text-[14.5px] break-words lg:px-5";

/** The lines that are counts: with `counts` their figures, without it their names alone. */
export function CountLines({
  facts,
  counts,
}: {
  facts: AroundFacts;
  counts?: Awaited<ReturnType<typeof aroundCounts>>;
}) {
  const events = counts?.events;
  const lines = counts?.errorLines;
  const { window } = facts;
  return (
    <>
      {facts.events && (
        <li className={LINE}>
          <Link href={facts.href.events} className="link">
            {!counts
              ? "Events"
              : events
                ? pluralize(events.window, "event")
                : "? events"}
          </Link>
          {/* Held against the span as long just before the window. */}
          {events &&
            events.before !== null &&
            `, ${formatCount(events.before)} in the ${formatDuration(window.to - window.from)} before`}
        </li>
      )}
      {facts.logs && (
        <li className={LINE}>
          {counts && lines === 0 ? (
            // None is said, not linked: there is nothing to open.
            "No error log lines"
          ) : (
            <Link href={facts.href.logs} className="link">
              {!counts
                ? "Error log lines"
                : lines === null || lines === undefined
                  ? "? error log lines"
                  : pluralize(lines, "error log line")}
            </Link>
          )}
        </li>
      )}
    </>
  );
}

async function Counted({ facts, now }: { facts: AroundFacts; now: number }) {
  return <CountLines facts={facts} counts={await aroundCounts(facts, now)} />;
}

export function AroundThen({
  teamId,
  page,
  what,
  moment,
  window,
  now,
  headingClassName = "display-sm text-[1.25rem]",
  className = "",
}: {
  /** The session's team. */
  teamId: string;
  /** The status page the incident or alert is on, as the screen looked it up under the team. */
  page: Pick<StatusPage, "id" | "userId" | "projectId">;
  /** Whose time it is: an incident started, an alert opened. */
  what: "incident" | "alert";
  /** When the incident started or the alert opened. */
  moment: number;
  /** incidentWindow or alertWindow; null shows nothing. */
  window: AroundWindow | null;
  now: number;
  /** The heading as the screen around it writes its own. */
  headingClassName?: string;
  className?: string;
}) {
  const facts = aroundFacts(getDrizzle(), teamId, page, moment, window, now);
  if (!facts) return null;
  const { deploy, issues } = facts;
  const more = facts.issuesTotal - issues.length;
  return (
    <section aria-labelledby="around" className={`min-w-0 ${className}`}>
      <h2 id="around" className={headingClassName}>
        Around this time
      </h2>
      <p className="text-muted mt-1 text-[13.5px] break-words">
        In {facts.project.name},{" "}
        <LocalWindow from={facts.window.from} to={facts.window.to} now={now} />.
      </p>
      <ul className="sheet sheet-list mt-3">
        {deploy && (
          <li className={LINE}>
            Deployed{" "}
            <Link href={facts.href.releases} className="link">
              {deployNames(deploy.versions)}
            </Link>
            , {formatDuration(moment - deploy.at)} before it{" "}
            {what === "incident" ? "started" : "opened"}
          </li>
        )}
        <Suspense fallback={<CountLines facts={facts} />}>
          <Counted facts={facts} now={now} />
        </Suspense>
        {issues.length === 0 && <li className={LINE}>No new issues</li>}
      </ul>
      {issues.length > 0 && (
        <>
          {/* Not a heading: the incident's own Issues, the ones linked to it, are found by theirs. */}
          <p id="around-new" className="mt-4 text-[14.5px] font-medium">
            New issues
          </p>
          <ul aria-labelledby="around-new" className="sheet sheet-list mt-2">
            {issues.map((i) => (
              <li key={i.id} className="flex gap-3 px-4 py-2.5 lg:px-5">
                <span className="mt-[5px] flex size-2.5 shrink-0 items-center justify-center">
                  <LevelMark
                    like={i.level.like}
                    color={i.level.color}
                    label={i.level.label}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/app/issues/${i.id}`}
                    className="text-[14.5px] font-medium break-words underline-offset-4 hover:underline"
                  >
                    {i.title}
                  </Link>
                  <p className="text-muted mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[13.5px]">
                    <AppTag mark={i.app.mark} name={i.app.name} size="sm" />
                    <LocalTime ts={i.firstSeen} style="clock" now={now} />
                  </p>
                </div>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <p className="mt-2 text-[13.5px]">
              {formatCount(more)} more.
              {/* The window's events, where they are still kept. */}
              {facts.events && (
                <>
                  {" "}
                  <Link href={facts.href.events} className="link">
                    All events in this time
                  </Link>
                </>
              )}
            </p>
          )}
        </>
      )}
    </section>
  );
}
