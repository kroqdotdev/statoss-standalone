import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { removePolicyFromMenu } from "@/app/app/on-call/actions";
import { EmptyState } from "@/components/app/EmptyState";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { NewPolicyForm } from "@/components/app/OnCallForms";
import { OnCallOff } from "@/components/app/OnCallViews";
import { policyLevels, policyUsers, teamPolicies } from "@/lib/escalation";
import { teamPeople } from "@/lib/on-call-views";
import { teamSchedules } from "@/lib/schedules";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { ImportButton, OnCallHeader } from "../header";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Escalation" };

function joinNames(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function policyMenu(id: string, manager: boolean): MenuItem[] {
  return [
    { label: "Open", href: `/app/on-call/escalation/${id}` },
    ...(manager
      ? [
          { separator: true } as const,
          {
            label: "Remove",
            action: removePolicyFromMenu,
            fields: { policyId: id },
            confirm: "Pages and sources that use it page nobody.",
            danger: true,
          },
        ]
      : []),
  ];
}

export default async function Escalation() {
  const { team } = await requireTeam();
  if (!onCallOn())
    return (
      <>
        <OnCallHeader teamId={team.id} />
        <OnCallOff what="Escalation policies" />
      </>
    );
  const db = getDrizzle();
  const manager = canManage(team);
  const people = new Map(
    teamPeople(db, team.id).map((p) => [p.userId, p.name]),
  );
  const schedules = new Map(
    teamSchedules(db, team.id).map((s) => [s.id, s.name]),
  );
  const policies = teamPolicies(db, team.id).map((p) => {
    const levels = policyLevels(db, p.id);
    const used = policyUsers(db, p.id);
    // "Primary, then Anna Holm and Ines Brandt": who each level pages.
    const who = levels
      .map((l) =>
        l.targets.length === 0
          ? "nobody"
          : joinNames(
              l.targets.map((t) =>
                t.kind === "user"
                  ? (people.get(t.id) ?? "someone who left")
                  : (schedules.get(t.id) ?? "a removed schedule"),
              ),
            ),
      )
      .join(", then ");
    return {
      ...p,
      who,
      empty: levels.findIndex((l) => l.targets.length === 0),
      used: [...used.pages, ...used.sources.map((s) => `the source ${s}`)],
    };
  });
  return (
    <>
      <OnCallHeader
        teamId={team.id}
        actions={manager ? <ImportButton /> : undefined}
      />
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section className="min-w-0">
          {policies.length === 0 ? (
            <EmptyState action={manager && <ImportButton />}>
              No policies yet.
            </EmptyState>
          ) : (
            <ul className="sheet sheet-list">
              {policies.map((p) => (
                <ContextRow
                  key={p.id}
                  as="li"
                  items={policyMenu(p.id, manager)}
                  label={`More for ${p.name}`}
                  className="sheet-row flex items-start gap-3 px-4 py-3 lg:px-5"
                >
                  <span
                    aria-hidden="true"
                    className={`mt-[7px] size-2.5 shrink-0 rounded-full ${
                      p.empty >= 0
                        ? "bg-fail"
                        : p.used.length > 0
                          ? "bg-up"
                          : "bg-rule-strong"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/app/on-call/escalation/${p.id}`}
                      className="text-[15px] font-medium break-words underline-offset-4 hover:underline"
                    >
                      {p.name}
                    </Link>
                    <p className="text-muted mt-0.5 text-[13.5px] leading-snug">
                      {p.who
                        ? `${p.who[0].toUpperCase()}${p.who.slice(1)}.`
                        : "No levels yet."}{" "}
                      {p.used.length > 0
                        ? `Used by ${joinNames(p.used)}.`
                        : "Not used yet."}
                      {p.empty >= 0 && (
                        <span className="text-fail">
                          {" "}
                          Level {p.empty + 1} pages nobody.
                        </span>
                      )}
                    </p>
                  </div>
                  <RowMenuButton />
                </ContextRow>
              ))}
            </ul>
          )}
        </section>
        <aside>
          <div className="panel p-5">
            <h2 className="text-[16px] font-medium">Add a policy</h2>
            <div className="mt-3">
              {manager ? (
                <NewPolicyForm />
              ) : (
                <p className="text-muted text-[14.5px]">
                  The team&apos;s owner and admins add policies.
                </p>
              )}
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}
