import { requireTeam } from "@/lib/session";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppMark } from "@/components/app/AppMark";
import { PageHeader } from "@/components/app/PageHeader";
import { PlatformMark } from "@/components/app/PlatformMark";
import type { SubTab } from "@/components/app/SubTabs";
import { getDrizzle } from "@/db";
import { teamMarker } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { platformOf, teamApp } from "@/lib/apps";
import { appRules } from "@/lib/issue-alerts";
import { appLogRules } from "@/lib/log-alerts";
import { onCallOn } from "@/lib/on-call";
import { canManage } from "@/lib/teams";

/**
 * An app's header on every one of its screens: the trail back to its
 * project, its name, one line about it, the setup snippet, and its tabs.
 * The sample error sits under Setup; the rule forms under Alert rules.
 */
export default async function AppLayout(
  props: LayoutProps<"/app/apps/[appId]">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  const marks = teamMarker(db, team.id);
  const project = marks.project(a.projectId);
  const base = `/app/apps/${a.id}`;
  const rules = onCallOn()
    ? appRules(db, a.id).length + appLogRules(db, a.id).length
    : 0;
  const platform = platformOf(a.platform)?.name;
  const prefix = a.slug.toUpperCase();
  const tabs: SubTab[] = [
    { href: base, label: "Overview" },
    { href: `${base}/setup`, label: "Setup", also: [`${base}/sample`] },
    {
      href: `${base}/alerts`,
      label: "Alert rules",
      count: rules,
      also: [`${base}/log-alerts`],
    },
    { href: `${base}/schema`, label: "Schema" },
    { href: `${base}/logs`, label: "Send logs" },
    ...(canManage(team)
      ? [{ href: `${base}/settings`, label: "Settings" }]
      : []),
  ];
  return (
    <>
      <PageHeader
        crumbs={[
          project
            ? { href: projectPath(project.id), label: project.name }
            : { href: "/app/apps", label: "Apps" },
        ]}
        title={
          <span className="flex items-center gap-3">
            <AppMark mark={marks.ofApp(a)} size="xl" />
            <span className="min-w-0 break-words">{a.name}</span>
          </span>
        }
        sub={
          <>
            {a.slug}
            {platform && (
              <>
                , <PlatformMark platform={a.platform} className="mr-1.5" />
                {platform}
              </>
            )}
            . Issues read {prefix}-1, {prefix}-2 and on.
          </>
        }
        actions={
          <Link href={`${base}/setup`} className="btn-secondary">
            Setup snippet
          </Link>
        }
        tabs={tabs}
        tabsLabel={`${a.name} sections`}
      />
      {props.children}
    </>
  );
}
