import type { Metadata } from "next";
import { mailState } from "@/app/app/mail";
import { MailOff } from "@/components/app/MailOff";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { eq } from "drizzle-orm";
import {
  AddWayForm,
  CalendarLink,
  PersonZoneForm,
  RulesForm,
  WayRow,
} from "@/components/app/OnCallForms";
import { personSetting } from "@/db/schema";
import { timezones } from "@/lib/format";
import { firstPageZone } from "@/lib/on-call-views";
import { OnCallOff, shiftSpan } from "@/components/app/OnCallViews";
import { FormSection } from "@/components/app/FormSection";
import { env } from "@/lib/env";
import { onCallOn } from "@/lib/on-call";
import {
  ACCOUNT_METHOD,
  calendarTokenOf,
  contactMethods,
  MAX_RULES,
  methodName,
  notificationRules,
  RULE_DELAYS,
} from "@/lib/people";
import { personShifts } from "@/lib/schedules";
import { requireTeam } from "@/lib/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Paging" };

const DAY_MS = 24 * 60 * 60_000;

/**
 * How one person is reached when paged: their ways, the rules that pick
 * one, their shifts, hours and calendar. Was On-call's "Your
 * notifications"; /app/on-call/me still lands here.
 */
export default async function PagingPage() {
  const { session, team } = await requireTeam();
  if (!onCallOn()) notFound();
  const db = getDrizzle();
  const me = session.user.id;
  const stored = contactMethods(db, me).map((m) => ({
    id: m.id,
    name: methodName(m),
  }));
  if (!onCallOn())
    return (
      <>
        <OnCallOff what="Schedules and escalation" />
        {/* Ways kept from when on-call was on stay theirs to remove. */}
        {stored.length > 0 && (
          <FormSection title="Ways to reach you">
            <ul className="sheet sheet-list">
              {stored.map((w) => (
                <WayRow key={w.id} way={w} testable={false} />
              ))}
            </ul>
          </FormSection>
        )}
      </>
    );
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const mail = mailState(session.user);
  const ways = [
    { id: ACCOUNT_METHOD, name: `Email to ${session.user.email}` },
    ...stored,
  ];
  const windowEnd = now + 14 * DAY_MS;
  const shifts = onCallOn() ? personShifts(db, me, now, windowEnd) : [];
  const token = calendarTokenOf(db, me);
  const feed = token
    ? `${env.appUrl.replace(/\/$/, "")}/api/oncall/${token}.ics`
    : null;
  return (
    <>
      <FormSection
        title="Ways to reach you"
        description="Yours in every team you are in."
      >
        <ul className="sheet sheet-list">
          {ways.map((w) => (
            <WayRow
              key={w.id}
              way={w}
              removable={w.id !== ACCOUNT_METHOD}
              testable={mail.on || w.id !== ACCOUNT_METHOD}
            />
          ))}
        </ul>
        {!mail.on && <MailOff admin={mail.admin} className="mt-2" />}
        <div className="mt-5">
          <AddWayForm />
        </div>
      </FormSection>

      <FormSection
        title="When you are paged"
        description="Which way is used, and when."
      >
        <RulesForm
          ways={ways}
          rules={notificationRules(db, me)}
          delays={RULE_DELAYS}
          maxRules={MAX_RULES}
        />
      </FormSection>

      <FormSection
        title="Your shifts"
        description="The next two weeks, in every schedule you are on."
      >
        {shifts.length === 0 ? (
          <p className="text-muted text-[14.5px]">None.</p>
        ) : (
          <ul className="space-y-1.5 text-[14.5px]">
            {shifts.map((x) => (
              <li key={`${x.schedule.id}:${x.start}`}>
                <span className="font-medium">{x.schedule.name}</span>
                <span className="text-muted">
                  {", "}
                  {shiftSpan(
                    x.start,
                    x.end,
                    x.schedule.timeZone,
                    now,
                    windowEnd,
                  )}{" "}
                  ({x.schedule.timeZone})
                </span>
              </li>
            ))}
          </ul>
        )}
      </FormSection>

      <FormSection
        title="Your hours"
        description="Pages are counted as working (09:00 to 18:00 on weekdays), evening or sleeping (23:00 to 07:00) hours in this zone."
      >
        <PersonZoneForm
          zones={timezones()}
          current={
            db
              .select({ zone: personSetting.timeZone })
              .from(personSetting)
              .where(eq(personSetting.userId, me))
              .get()?.zone ?? null
          }
          fallback={firstPageZone(db, team.id)}
        />
      </FormSection>

      <FormSection
        title="Calendar"
        description="Your shifts as a link to subscribe to in Google Calendar, Apple Calendar or Outlook."
      >
        <CalendarLink url={feed} />
      </FormSection>
    </>
  );
}
