import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DeleteRuleForm, IssueRuleForm } from "@/components/app/IssueRuleForm";
import { FormSection } from "@/components/app/FormSection";
import { getDrizzle } from "@/db";
import { teamApp } from "@/lib/apps";
import { appRule } from "@/lib/issue-alerts";
import { onCallOn } from "@/lib/on-call";
import { placeTitle } from "@/lib/on-call-place";
import { ruleFormProps } from "@/lib/rule-views";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Alert rule" };

export default async function RulePage(
  props: PageProps<"/app/apps/[appId]/alerts/[ruleId]">,
) {
  const { appId, ruleId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a || !canManage(team) || !onCallOn()) notFound();
  const view = appRule(db, a.id, ruleId);
  if (!view) notFound();
  return (
    <div className="max-w-[40rem]">
      <h2 className="display-sm text-[1.25rem] break-words">
        {view.source.name}
      </h2>
      <p className="text-muted mt-1 text-[14px]">
        Its alerts open on{" "}
        <Link href={`/app/${view.page.id}/alerts`} className="link">
          {placeTitle(view.page)}
        </Link>
        .
      </p>
      <div className="mt-6">
        <IssueRuleForm {...ruleFormProps(db, team.id, a, view)} />
      </div>
      <div className="mt-10">
        <FormSection
          title="Remove"
          description="Its open alerts are resolved."
          danger
        >
          <DeleteRuleForm appId={a.id} ruleId={view.rule.id} />
        </FormSection>
      </div>
    </div>
  );
}
