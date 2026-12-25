import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LogRuleForm } from "@/components/app/LogRuleForm";
import { getDrizzle } from "@/db";
import { teamApp } from "@/lib/apps";
import { logRuleFormProps } from "@/lib/log-rule-views";
import { onCallOn } from "@/lib/on-call";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "New log alert" };

/**
 * A new log alert rule; the Logs area's "New log alert" opens it with its
 * search in the address (?q=).
 */
export default async function NewLogRulePage(
  props: PageProps<"/app/apps/[appId]/log-alerts/new">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a || !canManage(team)) notFound();
  const q = (await props.searchParams).q;
  const query =
    typeof q === "string" ? q : Array.isArray(q) ? (q[0] ?? "") : "";
  const form = onCallOn()
    ? logRuleFormProps(db, team.id, a, null, query)
    : null;
  return (
    <div className="max-w-[40rem]">
      <h2 className="display-sm text-[1.25rem]">New log alert</h2>
      <div className="mt-5">
        {!form ? (
          <p className="text-muted text-[14.5px]">
            Log alerts are on-call alerts, and on-call is off on this server.
          </p>
        ) : form.pages.length === 0 ? (
          <p className="text-muted text-[14.5px]">
            The team has no status pages.{" "}
            <Link href="/app/new" className="link">
              New status page
            </Link>
          </p>
        ) : (
          <LogRuleForm {...form} />
        )}
      </div>
    </div>
  );
}
