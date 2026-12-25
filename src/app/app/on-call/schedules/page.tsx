import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { removeScheduleFromMenu } from "@/app/app/on-call/actions";
import { EmptyState } from "@/components/app/EmptyState";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import {
  NewScheduleForm,
  RemoveSlackWorkspaceForm,
} from "@/components/app/OnCallForms";
import { momentWords, OnCallOff } from "@/components/app/OnCallViews";
import { timezones } from "@/lib/format";
import { firstPageZone, teamPeople } from "@/lib/on-call-views";
import { scheduleShifts, teamSchedules } from "@/lib/schedules";
import { requireTeam } from "@/lib/session";
import { oncallSlackUrl, teamWorkspaces } from "@/lib/slack-groups";
import { slackSubscribeEnabled } from "@/lib/slack-subscribe";
import { canManage } from "@/lib/teams";
import { ImportButton, OnCallHeader } from "../header";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Schedules" };

const DAY_MS = 24 * 60 * 60_000;
const AHEAD_MS = 30 * DAY_MS;

function scheduleMenu(id: string, manager: boolean): MenuItem[] {
  const detail = `/app/on-call/schedules/${id}`;
  return [
    { label: "Open", href: detail },
    { label: "Ask for cover", href: `${detail}#cover` },
    { label: "Add an override", href: `${detail}#overrides` },
    ...(manager
      ? [
          { separator: true } as const,
          {
            label: "Remove",
            action: removeScheduleFromMenu,
            fields: { scheduleId: id },
            confirm: "It comes off the escalation levels that page it.",
            danger: true,
          },
        ]
      : []),
  ];
}

export default async function Schedules() {
  const { team } = await requireTeam();
  if (!onCallOn())
    return (
      <>
        <OnCallHeader teamId={team.id} />
        <OnCallOff what="Schedules" />
      </>
    );
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const manager = canManage(team);
  const names = new Map(teamPeople(db, team.id).map((p) => [p.userId, p.name]));
  const schedules = teamSchedules(db, team.id).map((s) => {
    const current = scheduleShifts(db, s, now, now + AHEAD_MS).find(
      (x) => x.start <= now,
    );
    return { ...s, current };
  });
  const workspaces = teamWorkspaces(db, team.id);
  return (
    <>
      <OnCallHeader
        teamId={team.id}
        actions={manager ? <ImportButton /> : undefined}
      />
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section className="min-w-0">
          {schedules.length === 0 ? (
            <EmptyState action={manager && <ImportButton />}>
              No schedules yet.
            </EmptyState>
          ) : (
            <ul className="sheet sheet-list">
              {schedules.map((s) => (
                <ContextRow
                  key={s.id}
                  as="li"
                  items={scheduleMenu(s.id, manager)}
                  label={`More for ${s.name}`}
                  className="sheet-row flex items-start gap-3 px-4 py-3 lg:px-5"
                >
                  <span
                    aria-hidden="true"
                    className={`mt-[7px] size-2.5 shrink-0 rounded-full ${s.current ? "bg-up" : "bg-rule-strong"}`}
                  />
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/app/on-call/schedules/${s.id}`}
                      className="text-[15px] font-medium break-words underline-offset-4 hover:underline"
                    >
                      {s.name}
                    </Link>
                    <p className="text-muted mt-0.5 text-[13.5px] leading-snug">
                      {s.current
                        ? `${names.get(s.current.userId) ?? "Someone"} on call${
                            s.current.end < now + AHEAD_MS
                              ? ` until ${momentWords(s.current.end, s.timeZone, now)}`
                              : ""
                          }.`
                        : "Nobody on call now."}{" "}
                      {s.timeZone}.
                    </p>
                  </div>
                  <RowMenuButton />
                </ContextRow>
              ))}
            </ul>
          )}
          {manager && workspaces.length > 0 && (
            <section id="slack" className="mt-10 scroll-mt-24">
              <h2 className="display-sm text-[1.25rem]">Slack workspaces</h2>
              <p className="text-muted mt-1 text-[14.5px]">
                Where schedules keep user groups of whoever is on call.
              </p>
              <ul className="sheet sheet-list mt-3">
                {workspaces.map((w) => (
                  <li
                    key={w.id}
                    className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-4 py-2 text-[14.5px] lg:px-5"
                  >
                    <span>{w.name}</span>
                    <RemoveSlackWorkspaceForm
                      workspaceId={w.id}
                      name={w.name}
                    />
                  </li>
                ))}
              </ul>
              {slackSubscribeEnabled() && (
                <p className="mt-3 text-[13.5px]">
                  <a href={oncallSlackUrl(team.id, null, now)} className="link">
                    Connect another workspace
                  </a>
                </p>
              )}
            </section>
          )}
        </section>
        <aside>
          <div className="panel p-5">
            <h2 className="text-[16px] font-medium">Add a schedule</h2>
            <div className="mt-3">
              {manager ? (
                <NewScheduleForm
                  zones={timezones()}
                  zone={firstPageZone(db, team.id)}
                />
              ) : (
                <p className="text-muted text-[14.5px]">
                  The team&apos;s owner and admins add schedules.
                </p>
              )}
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}
