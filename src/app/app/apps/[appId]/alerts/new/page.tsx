import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { IssueRuleForm } from "@/components/app/IssueRuleForm";
import { getDrizzle } from "@/db";
import { teamApp } from "@/lib/apps";
import { onCallOn } from "@/lib/on-call";
import { ruleFormProps, rulePrefill } from "@/lib/rule-views";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "New alert rule" };

/**
 * A new issue alert rule; Explore's "New alert rule" opens it with its
 * search in the address (environment, tag, level, category).
 */
export default async function NewRulePage(
  props: PageProps<"/app/apps/[appId]/alerts/new">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a || !canManage(team)) notFound();
  const onCall = onCallOn();
  const form = onCall
    ? ruleFormProps(
        db,
        team.id,
        a,
        null,
        rulePrefill(db, a, await props.searchParams),
      )
    : null;
  return (
    <div className="max-w-[40rem]">
      <h2 className="display-sm text-[1.25rem]">New alert rule</h2>
      <div className="mt-5">
        {!form ? (
          <p className="text-muted text-[14.5px]">
            Issue alerts are on-call alerts, and on-call is off on this server.
          </p>
        ) : form.pages.length === 0 ? (
          <p className="text-muted text-[14.5px]">
            Issue alerts open on a status page&apos;s on-call. Add a page first.
          </p>
        ) : (
          <IssueRuleForm {...form} />
        )}
      </div>
    </div>
  );
}
