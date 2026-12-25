import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import {
  deleteOverrideFromMenu,
  removeScheduleFromMenu,
  takeShiftFromMenu,
  withdrawCoverFromMenu,
} from "@/app/app/on-call/actions";
import {
  AddRotation,
  CoverRequestActions,
  CoverRequestForm,
  OverrideForm,
  RemoveOverrideForm,
  RemoveScheduleForm,
  RotationRow,
  ScheduleSettingsForm,
  ScheduleSlackForm,
  SlackGroupForm,
} from "@/components/app/OnCallForms";
import {
  ContextRow,
  MenuButton,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { HeaderActions } from "@/components/app/HeaderActions";
import { PageHeader } from "@/components/app/PageHeader";
import { LocalTime } from "@/components/LocalTime";
import { accountDestinations, destinationName } from "@/lib/alert-destinations";
import { openCoverRequests } from "@/lib/cover";
import { oncallSlackUrl, teamWorkspaces } from "@/lib/slack-groups";
import { slackSubscribeEnabled } from "@/lib/slack-subscribe";
import {
  momentWords,
  OnCallOff,
  rotationSummary,
  ShiftTimeline,
  shiftWords,
} from "@/components/app/OnCallViews";
import { timezones } from "@/lib/format";
import { dayBars, teamPeople } from "@/lib/on-call-views";
import {
  scheduleLayers,
  scheduleOverrides,
  scheduleShifts,
  teamSchedule,
  wallField,
} from "@/lib/schedules";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Schedule" };

const DAY_MS = 24 * 60 * 60_000;
const DAYS_SHOWN = 14;

/** What came back from connecting Slack, by the notice in the address. */
const SLACK_NOTICES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Slack connected. Name the user group below." },
  failed: { ok: false, text: "Slack did not connect. Try again." },
};

function initials(name: string): string {
  const parts = name
    .replace(/@.*/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}

/** A section's heading, on the paper above its sheet. */
function Heading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="display-sm scroll-mt-24 text-[1.25rem]">
      {children}
    </h2>
  );
}

export default async function ScheduleDetail(
  props: PageProps<"/app/on-call/schedules/[scheduleId]">,
) {
  const { scheduleId } = await props.params;
  const { session, team } = await requireTeam();
  if (!onCallOn()) return <OnCallOff what="Schedules" />;
  const db = getDrizzle();
  const s = teamSchedule(db, team.id, scheduleId);
  if (!s) notFound();
  const manager = canManage(team);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const people = teamPeople(db, team.id);
  const names = new Map(people.map((p) => [p.userId, p.name]));
  const zone = s.timeZone;
  const layers = scheduleLayers(db, s.id);
  const overrides = scheduleOverrides(db, s.id, now);
  const shifts = scheduleShifts(db, s, now - DAY_MS, now + 60 * DAY_MS);
  const bars = dayBars(shifts, now, DAYS_SHOWN, zone);
  const current = shifts.find((x) => x.start <= now && now < x.end);
  const next = shifts.find(
    (x) => x.start > now && x.userId !== current?.userId,
  );
  // A new rotation or override suggests the next whole hour.
  const nextHour = wallField(now + 60 * 60_000, zone).slice(0, 14) + "00";
  const laterHours = wallField(now + 9 * 60 * 60_000, zone).slice(0, 14) + "00";
  const cover = openCoverRequests(db, s.id, now);
  const channels = accountDestinations(db, team.id)
    .filter((d) => d.kind === "slack" && d.confirmedAt !== null)
    .map((d) => ({ id: d.id, name: destinationName(d) }));
  const workspaces = teamWorkspaces(db, team.id);
  const workspace = workspaces.find((w) => w.id === s.slackWorkspaceId);
  const notice = SLACK_NOTICES[String((await props.searchParams).slack ?? "")];
  const currentName = current ? (names.get(current.userId) ?? "Someone") : null;
  const more: MenuItem[] = [
    { label: "Rotations", href: "#rotations" },
    ...(manager
      ? [
          { label: "Slack", href: "#slack" },
          { label: "Settings", href: "#settings" },
          { separator: true } as const,
          {
            label: "Remove schedule",
            action: removeScheduleFromMenu,
            fields: { scheduleId: s.id },
            confirm: "It comes off the escalation levels that page it.",
            danger: true,
          },
        ]
      : []),
  ];
  return (
    <div>
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: "/app/on-call/schedules", label: "Schedules" },
        ]}
        title={s.name}
        sub={`${layers.length === 0 ? "No rotations yet" : layers.map((l) => l.name).join(", ")}, ${zone}`}
        actions={
          <HeaderActions>
            <Link href="#cover" className="btn-secondary btn-sm">
              Ask for cover
            </Link>
            <Link href="#overrides" className="btn-primary btn-sm">
              Add an override
            </Link>
            <MenuButton items={more} label={`More for ${s.name}`} />
          </HeaderActions>
        }
      />
      <div className="max-w-[52rem] space-y-10">
        <section className="sheet flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4 lg:px-5">
          <span
            aria-hidden="true"
            className="bg-brand-tint text-brand flex size-10 shrink-0 items-center justify-center rounded-full text-[14px] font-semibold"
          >
            {currentName ? initials(currentName) : "?"}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[16px] font-semibold">
              {currentName
                ? `${currentName} is on call now`
                : "Nobody is on call now"}
            </p>
            {current && current.end < now + 60 * DAY_MS && (
              <p className="text-muted text-[13.5px]">
                until {momentWords(current.end, zone, now)}
              </p>
            )}
          </div>
          {next && (
            <div className="text-muted text-[13.5px] sm:text-right">
              Next
              <span className="font-display text-ink block text-[18px] font-medium">
                {names.get(next.userId) ?? "Someone"},{" "}
                {momentWords(next.start, zone, now)}
              </span>
            </div>
          )}
        </section>

        <section>
          <Heading>Next two weeks</Heading>
          <div className="sheet mt-3 px-4 py-4 lg:px-5">
            <ShiftTimeline days={bars} zone={zone} names={names} now={now} />
          </div>
        </section>

        <section>
          <Heading id="rotations">Rotations</Heading>
          {layers.length === 0 ? (
            <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">
              No rotations yet.
            </p>
          ) : (
            <ol className="sheet sheet-list mt-3">
              {layers.map((l) => (
                <RotationRow
                  key={l.id}
                  scheduleId={s.id}
                  zone={zone}
                  people={people}
                  manager={manager}
                  start={nextHour}
                  summary={rotationSummary(l, names, zone, now)}
                  layer={{
                    id: l.id,
                    name: l.name,
                    unit: l.unit,
                    length: l.length,
                    start: wallField(l.startsAt, zone),
                    end: l.endsAt === null ? "" : wallField(l.endsAt, zone),
                    members: l.members,
                    restriction: l.restriction,
                  }}
                />
              ))}
            </ol>
          )}
          {manager && (
            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
              <AddRotation
                scheduleId={s.id}
                zone={zone}
                people={people}
                start={nextHour}
                first={layers.length === 0}
              />
              {layers.length > 0 && (
                <p className="text-muted text-[13.5px]">
                  A later rotation wins where it has someone.
                </p>
              )}
            </div>
          )}
        </section>

        <section>
          <Heading id="overrides">Overrides</Heading>
          {overrides.length === 0 && cover.length === 0 ? (
            <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">
              Nobody is covering a stretch.
            </p>
          ) : (
            <ul className="sheet sheet-list mt-3">
              {overrides.map((o) => {
                const who = names.get(o.userId) ?? "Someone";
                const mine = manager || o.userId === session.user.id;
                return (
                  <ContextRow
                    key={o.id}
                    as="li"
                    items={
                      mine
                        ? [
                            {
                              label: "Remove override",
                              action: deleteOverrideFromMenu,
                              fields: { scheduleId: s.id, overrideId: o.id },
                              confirm: `${who} comes off this stretch.`,
                              danger: true,
                            },
                          ]
                        : []
                    }
                    label={`More for ${who}'s override`}
                    className="sheet-row flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[14.5px] lg:px-5"
                  >
                    <span className="font-medium">{who} covers</span>
                    <span className="text-muted">
                      {shiftWords(o.startsAt, o.endsAt, zone, now)}
                    </span>
                    {mine && (
                      <span className="ml-auto flex items-center gap-1">
                        <RemoveOverrideForm
                          scheduleId={s.id}
                          overrideId={o.id}
                          who={who}
                        />
                        <RowMenuButton />
                      </span>
                    )}
                  </ContextRow>
                );
              })}
              {cover.map((r) => {
                const who = names.get(r.requesterId) ?? "Someone";
                const own = r.requesterId === session.user.id;
                const fields = { scheduleId: s.id, requestId: r.id };
                return (
                  <ContextRow
                    key={r.id}
                    as="li"
                    items={[
                      ...(!own
                        ? [
                            {
                              label: "Take the shift",
                              action: takeShiftFromMenu,
                              fields,
                            },
                          ]
                        : []),
                      ...(own || manager
                        ? [
                            {
                              label: "Withdraw",
                              action: withdrawCoverFromMenu,
                              fields,
                              confirm: "The request is withdrawn.",
                              danger: true,
                            },
                          ]
                        : []),
                    ]}
                    label={`More for ${who}'s request`}
                    className="sheet-row flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[14.5px] lg:px-5"
                  >
                    <span className="font-medium">{who} asks for cover</span>
                    <span className="text-muted">
                      {shiftWords(r.startsAt, r.endsAt, zone, now)}
                    </span>
                    {r.note && <span className="w-full">{r.note}</span>}
                    <span className="ml-auto flex items-center gap-1">
                      <CoverRequestActions
                        scheduleId={s.id}
                        requestId={r.id}
                        take={!own}
                        withdraw={own || manager}
                      />
                      <RowMenuButton />
                    </span>
                  </ContextRow>
                );
              })}
            </ul>
          )}
          <div className="mt-6 grid gap-8 md:grid-cols-2">
            <div>
              <h3 className="text-[15px] font-medium">Add an override</h3>
              <div className="mt-3">
                <OverrideForm
                  scheduleId={s.id}
                  zone={zone}
                  // Members cover for themselves; owners and admins for anyone.
                  people={
                    manager
                      ? people
                      : people.filter((p) => p.userId === session.user.id)
                  }
                  me={session.user.id}
                  start={nextHour}
                  end={laterHours}
                />
              </div>
            </div>
            <div id="cover" className="scroll-mt-24">
              <h3 className="text-[15px] font-medium">Ask for cover</h3>
              <p className="text-muted mt-1 text-[13.5px]">
                The first to take it gets an override.
              </p>
              <div className="mt-3">
                <CoverRequestForm
                  scheduleId={s.id}
                  zone={zone}
                  start={nextHour}
                  end={laterHours}
                />
              </div>
            </div>
          </div>
        </section>

        {manager && (
          <section>
            <Heading id="slack">Slack</Heading>
            <p className="text-muted mt-1 text-[14.5px]">
              A channel that hears of handoffs and cover requests, and a user
              group kept to whoever is on call.
            </p>
            {notice && (
              <p
                className={`mt-3 text-[14.5px] ${notice.ok ? "text-up" : "text-fail"}`}
                role="status"
              >
                {notice.text}
              </p>
            )}
            <div className="mt-4 max-w-[40rem]">
              <ScheduleSlackForm
                scheduleId={s.id}
                channels={channels}
                current={s.slackDestinationId}
              />
              <div className="mt-6">
                {workspaces.length === 0 ? (
                  slackSubscribeEnabled() && (
                    <p className="text-[14.5px]">
                      <a
                        href={oncallSlackUrl(team.id, s.id, now)}
                        className="btn-secondary btn-sm"
                      >
                        Connect Slack for user groups
                      </a>
                      <span className="hint mt-2 block">
                        User groups need a paid Slack plan.
                      </span>
                    </p>
                  )
                ) : (
                  <>
                    <SlackGroupForm
                      scheduleId={s.id}
                      workspaces={workspaces.map((w) => ({
                        id: w.id,
                        name: w.name,
                      }))}
                      linked={
                        workspace && s.slackGroupHandle
                          ? {
                              workspaceId: workspace.id,
                              handle: s.slackGroupHandle,
                            }
                          : null
                      }
                    />
                    {workspace && s.slackGroupHandle && (
                      <p className="text-muted mt-3 text-[14.5px]">
                        {s.slackGroupError ? (
                          <span className="text-fail">{s.slackGroupError}</span>
                        ) : s.slackGroupMembers ? (
                          <>
                            @{s.slackGroupHandle} in {workspace.name} holds
                            whoever is on call
                            {s.slackGroupSyncedAt !== null && (
                              <>
                                , last put{" "}
                                <LocalTime
                                  ts={s.slackGroupSyncedAt}
                                  style="when"
                                  now={now}
                                />
                              </>
                            )}
                            .
                          </>
                        ) : (
                          `@${s.slackGroupHandle} in ${workspace.name} is filled within a minute.`
                        )}
                      </p>
                    )}
                    <p className="text-muted mt-3 text-[13.5px]">
                      <Link
                        href="/app/on-call/schedules#slack"
                        className="link"
                      >
                        Connected workspaces
                      </Link>
                    </p>
                  </>
                )}
              </div>
            </div>
          </section>
        )}

        {manager && (
          <section>
            <Heading id="settings">Settings</Heading>
            <div className="mt-4 max-w-[40rem]">
              <ScheduleSettingsForm
                schedule={{ id: s.id, name: s.name, timeZone: s.timeZone }}
                zones={timezones()}
              />
            </div>
            <div className="border-rule mt-8 border-t pt-6">
              <p className="text-muted mb-3 text-[13.5px]">
                Its rotations and overrides go with it.
              </p>
              <RemoveScheduleForm scheduleId={s.id} />
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
