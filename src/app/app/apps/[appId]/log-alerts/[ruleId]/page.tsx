import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LocalTime } from "@/components/LocalTime";
import { DeleteLogRuleForm, LogRuleForm } from "@/components/app/LogRuleForm";
import { FormSection } from "@/components/app/FormSection";
import { getDrizzle } from "@/db";
import { teamApp } from "@/lib/apps";
import { appLogRule, waitingForLines } from "@/lib/log-alerts";
import { logRuleFormProps } from "@/lib/log-rule-views";
import { onCallOn } from "@/lib/on-call";
import { placeTitle } from "@/lib/on-call-place";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Log alert" };

export default async function LogRulePage(
  props: PageProps<"/app/apps/[appId]/log-alerts/[ruleId]">,
) {
  const { appId, ruleId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a || !canManage(team) || !onCallOn()) notFound();
  const view = appLogRule(db, a.id, ruleId);
  if (!view) notFound();
  const { rule } = view;
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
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
        .{rule.firing && " Firing now."}
        {waitingForLines(rule) &&
          (rule.kind === "absent"
            ? " Waits for a first line before it can fire."
            : ` Waits for ${rule.threshold.toLocaleString("en")} lines in a window before it can fire.`)}
        {rule.lastCheckedAt !== null && rule.lastCount !== null && (
          <>
            {" "}
            Checked <LocalTime ts={rule.lastCheckedAt} style="when" now={now} />
            : {rule.lastCount.toLocaleString("en")}{" "}
            {rule.lastCount === 1 ? "line" : "lines"}.
          </>
        )}
      </p>
      {rule.lastError && (
        <p role="alert" className="text-fail mt-2 text-[14.5px] break-words">
          Not checked{rule.retryAt === null && " until edited"}:{" "}
          {rule.lastError}.
        </p>
      )}
      <div className="mt-6">
        <LogRuleForm {...logRuleFormProps(db, team.id, a, view)} />
      </div>
      <div className="mt-10">
        <FormSection
          title="Remove"
          description="Its open alert is resolved."
          danger
        >
          <DeleteLogRuleForm appId={a.id} ruleId={rule.id} />
        </FormSection>
      </div>
    </div>
  );
}
