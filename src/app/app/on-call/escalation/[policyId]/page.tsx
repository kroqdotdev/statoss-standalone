import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { removePolicyFromMenu } from "@/app/app/on-call/actions";
import { MenuButton } from "@/components/app/Menu";
import { PolicyForm, RemovePolicyForm } from "@/components/app/OnCallForms";
import { OnCallOff } from "@/components/app/OnCallViews";
import { PageHeader } from "@/components/app/PageHeader";
import {
  LEVEL_DELAYS,
  MAX_LEVELS,
  MAX_REPEAT,
  policyLevels,
  policyUsers,
  teamPolicy,
} from "@/lib/escalation";
import { teamPeople } from "@/lib/on-call-views";
import { teamSchedules } from "@/lib/schedules";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Escalation policy" };

export default async function PolicyDetail(
  props: PageProps<"/app/on-call/escalation/[policyId]">,
) {
  const { policyId } = await props.params;
  const { team } = await requireTeam();
  if (!onCallOn()) return <OnCallOff what="Escalation policies" />;
  const db = getDrizzle();
  const policy = teamPolicy(db, team.id, policyId);
  if (!policy) notFound();
  const manager = canManage(team);
  const levels = policyLevels(db, policy.id);
  const people = teamPeople(db, team.id);
  const schedules = teamSchedules(db, team.id).map((s) => ({
    id: s.id,
    name: s.name,
  }));
  const used = policyUsers(db, policy.id);
  const names = new Map(people.map((p) => [p.userId, p.name]));
  const scheduleNames = new Map(schedules.map((s) => [s.id, s.name]));
  return (
    <div>
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: "/app/on-call/escalation", label: "Escalation" },
        ]}
        title={policy.name}
        sub={
          used.pages.length + used.sources.length === 0
            ? "No page or source uses it yet."
            : `Used by ${[...used.pages, ...used.sources.map((s) => `the source ${s}`)].join(", ")}.`
        }
        actions={
          manager ? (
            <MenuButton
              label={`More for ${policy.name}`}
              items={[
                {
                  label: "Remove policy",
                  action: removePolicyFromMenu,
                  fields: { policyId: policy.id },
                  confirm: "Pages and sources that use it page nobody.",
                  danger: true,
                },
              ]}
            />
          ) : undefined
        }
      />
      <div className="max-w-[52rem] space-y-10">
        <section>
          <h2 className="display-sm text-[1.25rem]">Levels</h2>
          <p className="text-muted mt-1 text-[14.5px]">
            Level 1 is paged at once.
          </p>
          {/* The form's column is 40rem at most. */}
          <div className="mt-4 max-w-[40rem]">
            {manager ? (
              <PolicyForm
                policy={{
                  id: policy.id,
                  name: policy.name,
                  repeat: policy.repeat,
                }}
                levels={levels.map((l) => ({
                  delayMinutes: l.delayMinutes,
                  targets: l.targets,
                }))}
                people={people}
                schedules={schedules}
                delays={LEVEL_DELAYS}
                maxLevels={MAX_LEVELS}
                maxRepeat={MAX_REPEAT}
              />
            ) : (
              <ol className="sheet sheet-list text-[14.5px]">
                {levels.map((l, i) => (
                  <li key={l.id} className="px-4 py-2.5 break-words lg:px-5">
                    <span className="font-medium">Level {i + 1}:</span>{" "}
                    {l.targets
                      .map((t) =>
                        t.kind === "user"
                          ? (names.get(t.id) ?? "someone no longer in the team")
                          : `whoever ${scheduleNames.get(t.id) ?? "a removed schedule"} has on call`,
                      )
                      .join(", ")}
                    <span className="text-muted">
                      , then {l.delayMinutes} min
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>
        {manager && (
          <section className="border-rule border-t pt-6">
            <p className="text-muted mb-3 text-[13.5px]">
              Pages and sources that use it page nobody.
            </p>
            <RemovePolicyForm policyId={policy.id} />
          </section>
        )}
      </div>
    </div>
  );
}
