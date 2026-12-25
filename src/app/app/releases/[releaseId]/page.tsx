import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppTag } from "@/components/app/AppMark";
import { LevelMark } from "@/components/app/LevelMark";
import { PageHeader } from "@/components/app/PageHeader";
import { InProject } from "@/components/app/shell/InProject";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import type { Issue } from "@/db/schema";
import { SchemaLookup, appSchema, colorValue } from "@/lib/app-schema";
import { shortId } from "@/lib/issues";
import { deployOf, releaseIssues, teamRelease } from "@/lib/releases";
import { allScope, areaPath, projectPath } from "@/lib/scope";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Release" };

function IssueLines({
  title,
  issues,
  slug,
  empty,
  lookup,
}: {
  title: string;
  issues: Issue[];
  slug: string;
  empty: string;
  lookup: SchemaLookup;
}) {
  return (
    <section className="mt-10">
      <h2 className="display-sm text-[1.25rem]">
        {title}{" "}
        <span className="text-muted font-medium tabular-nums">
          {issues.length}
        </span>
      </h2>
      {issues.length === 0 ? (
        <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">{empty}</p>
      ) : (
        <ul className="sheet sheet-list mt-3">
          {issues.map((it) => (
            <li
              key={it.id}
              className="sheet-row flex items-start gap-2.5 px-4 py-2.5 lg:px-5"
            >
              <LevelMark
                like={lookup.level(it.level).like}
                color={colorValue(lookup.level(it.level).color)}
                label={lookup.level(it.level).label}
                className="mt-1.5 size-3"
              />
              <Link
                href={`/app/issues/${it.id}`}
                className="min-w-0 text-[14.5px] break-words underline-offset-4 hover:underline"
              >
                <span className="text-muted font-mono text-[12.5px]">
                  {shortId(slug, it.num)}
                </span>{" "}
                {it.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default async function ReleasePage(
  props: PageProps<"/app/releases/[releaseId]">,
) {
  const { releaseId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const found = teamRelease(db, team.id, releaseId);
  if (!found) notFound();
  const { release: r, app } = found;
  const every = allScope(db, team.id);
  const marks = every.marker;
  // The release's own address names no project: the page says which it is
  // in, and its way back is that project's Issues and Releases.
  const project = marks.project(app.projectId);
  const home = project ? { base: projectPath(project.id) } : every;
  const lookup = new SchemaLookup(appSchema(db, app));
  const issues = releaseIssues(db, r);
  // The deploy it was part of: its project's other apps' releases, and
  // the markers on the project's status pages, newest first.
  const deploy = deployOf(db, team.id, r, app);
  const others = deploy.releases.filter((x) => x.release.id !== r.id);
  const marked = deploy.markers;
  const pages = marked.filter(
    (m, i) => marked.findIndex((x) => x.pageId === m.pageId) === i,
  );
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  return (
    <div className="max-w-[48rem]">
      <InProject id={project?.id ?? null} />
      <PageHeader
        crumbs={[
          ...(project
            ? [{ href: projectPath(project.id), label: project.name }]
            : []),
          { href: areaPath(home, "issues"), label: "Issues" },
          { href: areaPath(home, "releases"), label: "Releases" },
        ]}
        title={
          <span className="font-mono text-[1.6rem] break-all">{r.version}</span>
        }
        sub={
          <span className="flex flex-wrap gap-x-3 gap-y-1">
            <Link
              href={`/app/apps/${app.id}`}
              className="text-ink hover:text-brand max-w-full min-w-0 font-medium"
            >
              <AppTag mark={marks.ofApp(app)} name={app.name} />
            </Link>
            {r.firstSeen !== null && (
              <span>
                First seen <LocalTime ts={r.firstSeen} style="when" now={now} />
              </span>
            )}
            {r.lastSeen !== null && (
              <span>
                Last seen <LocalTime ts={r.lastSeen} style="when" now={now} />
              </span>
            )}
            <span className="tabular-nums">
              {r.events.toLocaleString("en")} events
            </span>
            {r.releasedAt !== null && (
              <span>
                Finalized <LocalTime ts={r.releasedAt} style="when" now={now} />
              </span>
            )}
          </span>
        }
      />
      {(marked.length > 0 || others.length > 0) && (
        <section aria-label="Deploy" className="text-[14.5px]">
          {marked.length > 0 && (
            <>
              <p>
                Deployed <LocalTime ts={marked[0].ts} style="when" now={now} />,
                marked on{" "}
                {pages.map((m, i) => (
                  <span key={m.pageId}>
                    {i === 0 ? "" : i === pages.length - 1 ? " and " : ", "}
                    <Link
                      href={`/app/${m.pageId}`}
                      className="link break-words"
                    >
                      {m.pageName}
                    </Link>
                  </span>
                ))}
                .
              </p>
              <ul className="mt-1.5 space-y-1 text-[13.5px]">
                {marked.map((m) => (
                  <li key={m.id} className="min-w-0 break-words">
                    {m.url ? (
                      <a
                        href={m.url}
                        target="_blank"
                        rel="noreferrer"
                        className="link font-mono text-[13px] break-all"
                      >
                        {m.version}
                      </a>
                    ) : (
                      <span className="font-mono text-[13px] break-all">
                        {m.version}
                      </span>
                    )}
                    {m.note && <span className="text-muted"> {m.note}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {others.length > 0 && (
            <>
              <h2
                className={`text-muted text-[13.5px] font-medium ${marked.length > 0 ? "mt-4" : ""}`}
              >
                Deployed with
              </h2>
              <ul className="mt-1.5 space-y-1.5">
                {others.map((x) => {
                  const whole = every.apps.find((a) => a.id === x.app.id);
                  return (
                    <li
                      key={x.release.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-0.5"
                    >
                      <Link
                        href={`/app/releases/${x.release.id}`}
                        className="link min-w-0 font-mono text-[13px] break-all"
                      >
                        {x.release.version}
                      </Link>
                      <span className="max-w-full min-w-0">
                        {whole ? (
                          <AppTag mark={marks.ofApp(whole)} name={x.app.name} />
                        ) : (
                          x.app.name
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>
      )}
      <IssueLines
        lookup={lookup}
        title="New issues"
        issues={issues.made}
        slug={app.slug}
        empty="None first seen in this release."
      />
      <IssueLines
        lookup={lookup}
        title="Regressed"
        issues={issues.regressed}
        slug={app.slug}
        empty="None came back in this release."
      />
      <IssueLines
        lookup={lookup}
        title="Resolved by it"
        issues={issues.resolved}
        slug={app.slug}
        empty="None were waiting for it."
      />
    </div>
  );
}
