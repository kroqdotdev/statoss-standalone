"use client";

import { FromFile, Kept } from "./FromFile";
import { MailOff, type MailState } from "./MailOff";
import Link from "next/link";
import { useState } from "react";
import { updateAlertSettings, type ActionState } from "@/app/app/actions";
import { CopyButton } from "./CopyButton";
import { NewDestinationFields } from "./DestinationsForm";
import { FormMessage } from "./FormMessage";
import { SaveBar } from "./SaveBar";
import { SettingsSection } from "./SettingsSection";
import { useFormAction } from "./useFormAction";

/** One of the account's destinations, as the page's list shows it. */
export interface DestinationChoice {
  id: string;
  /** "#ops in Acme", an address, a host. */
  name: string;
  /** "Slack", "Email". */
  kind: string;
  ticked: boolean;
  /** An email address whose link has not been opened: ticked, it waits. */
  waiting: boolean;
  /** webhook: the signing secret, to copy into the receiver. */
  secret: string | null;
  /** What the newest send to it from this page said, when it went wrong. */
  failure: string | null;
}

/** Someone on the team besides the owner: a box, off until ticked. */
export interface MemberChoice {
  userId: string;
  name: string;
  email: string;
  ticked: boolean;
  failure: string | null;
}

const ACK_LABELS: Record<number, string> = {
  0: "Until resolved",
  30: "30 minutes",
  60: "1 hour",
  240: "4 hours",
  480: "8 hours",
  1440: "24 hours",
};

/**
 * The Notifications screen in one form with one Save button: when alerts
 * go out, which of the account's destinations get them, a new one typed
 * in, who is paged, how long an acknowledgement holds, and when
 * subscribers hear about an outage the checks found. Two forms with two
 * buttons let a Slack address typed under one be lost by pressing the
 * other.
 */
export function AlertSettingsForm({
  page,
  ownerEmail,
  ownerFailure,
  monthlyReport,
  destinations,
  members = [],
  slackConnect,
  escalation = null,
  ack = null,
  subscriberOutage = null,
  regionHold = null,
  onCallOnly = false,
  mail,
  fromFile = null,
}: {
  page: {
    id: string;
    alertsEnabled: boolean;
    alertOwnerEmail: boolean;
    repeatAlertMinutes: number;
    monthlyReport: boolean;
  };
  ownerEmail: string;
  /** What the newest send to the account's address said, when it went wrong. */
  ownerFailure: string | null;
  /** The monthly report toggle: a status page's, not on-call's. */
  monthlyReport: boolean;
  destinations: DestinationChoice[];
  /** The team's other people. */
  members?: MemberChoice[];
  /** Whether "Connect Slack" is offered: false without a Slack app. */
  slackConnect: boolean;
  /** On-call with escalation, for a manager: the team's policies and the page's. */
  escalation?: {
    policies: Array<{ id: string; name: string }>;
    current: string | null;
  } | null;
  /** On-call, for a manager: how long an acknowledgement lasts, in minutes. */
  ack?: { current: number } | null;
  /** Minutes down before subscribers hear of an automatic incident; -1 never. */
  subscriberOutage?: { minutes: number } | null;
  /** With locations: minutes one region of several waits before the monitor is called down. */
  regionHold?: { minutes: number } | null;
  /**
   * A project's on-call page (src/lib/on-call-page.ts): it has no monitors
   * or subscribers, so only its alerts' settings are drawn, said as the
   * project's.
   */
  onCallOnly?: boolean;
  /** Without mail, the email choices are kept as they are but not offered. */
  mail: MailState;
  /** What config.yaml sets on a page it made; null for one made here. */
  fromFile?: string[] | null;
}) {
  const [saves, setSaves] = useState(0);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await updateAlertSettings(prev, formData);
      if (result.ok) setSaves((n) => n + 1);
      return result;
    },
    {},
  );
  const [enabled, setEnabled] = useState(page.alertsEnabled);
  const lock = (key: string) => fromFile?.includes(key) ?? false;
  const [never, setNever] = useState((subscriberOutage?.minutes ?? 0) < 0);
  const box = "mt-0.5 size-4 shrink-0 accent-[var(--brand)]";
  /** Whose alerts the form is about, in a sentence. */
  const whose = onCallOnly ? "the project's" : "this page's";
  // The boxes are keyed by what was saved as well as by the save: the
  // saved ticks can arrive after the save has re-drawn the boxes, and a
  // box keeps the state it was drawn with.
  return (
    <form onSubmit={action}>
      {fromFile && <FromFile what="page" className="mb-6" />}
      <SettingsSection
        title="Notifications"
        description={
          onCallOnly
            ? "For you and your team."
            : "For you and your team. Subscribers get updates from the Subscribers tab."
        }
      >
        <div className="space-y-5">
          <label className="flex items-start gap-3 text-[14.5px] leading-snug">
            <input
              type="checkbox"
              name="alertsEnabled"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              disabled={lock("alertsEnabled")}
              className={box}
            />
            {lock("alertsEnabled") && (
              <Kept name="alertsEnabled" value={page.alertsEnabled && "on"} />
            )}
            {onCallOnly ? (
              <span>
                Send the project&apos;s alerts
                <span className="hint">
                  Off: alerts still open in On-call, and nobody is told.
                </span>
              </span>
            ) : (
              <span>
                Alert when a monitor goes down, turns slow, and comes back
                <span className="hint">
                  Off: the page still shows every outage, and nobody is told.
                </span>
              </span>
            )}
          </label>
          {onCallOnly && (
            <input
              type="hidden"
              name="repeatAlertMinutes"
              value={page.repeatAlertMinutes || ""}
            />
          )}
          <div
            className={`transition-opacity ${enabled ? "" : "opacity-50"} ${onCallOnly ? "hidden" : ""}`}
          >
            <label className="block max-w-[11rem]">
              <span className="label">Repeat while down</span>
              <div className="flex items-center gap-2">
                <input
                  name="repeatAlertMinutes"
                  readOnly={lock("repeatAlertMinutes")}
                  type="number"
                  min={0}
                  max={1440}
                  inputMode="numeric"
                  className="field"
                  placeholder="once"
                  defaultValue={page.repeatAlertMinutes || ""}
                />
                <span className="text-muted shrink-0 text-[14.5px]">min</span>
              </div>
            </label>
            <span className="hint">
              Sends the down alert again at this interval until the monitor is
              back. Empty: once.
            </span>
          </div>
          {regionHold && !onCallOnly && (
            <div
              className={`transition-opacity ${enabled ? "" : "opacity-50"}`}
            >
              <input type="hidden" name="hasRegionHold" value="1" />
              <label className="block max-w-[11rem]">
                <span className="label">Down from one region</span>
                <div className="flex items-center gap-2">
                  <input
                    name="regionHoldMinutes"
                    type="number"
                    min={0}
                    max={60}
                    inputMode="numeric"
                    className="field"
                    placeholder="0"
                    defaultValue={regionHold.minutes || ""}
                  />
                  <span className="text-muted shrink-0 text-[14.5px]">min</span>
                </div>
              </label>
              <span className="hint">
                The alert and the incident wait this long while the other
                regions get through. Empty: at once.
              </span>
            </div>
          )}
          {monthlyReport && (
            <label className="flex items-start gap-3 text-[14.5px] leading-snug">
              <input
                type="checkbox"
                name="monthlyReport"
                defaultChecked={page.monthlyReport}
                disabled={!mail.on}
                className={box}
              />
              {!mail.on && page.monthlyReport && (
                <input type="hidden" name="monthlyReport" value="on" />
              )}
              <span>
                Email a monthly uptime report to the alert addresses
                {mail.on ? (
                  <span className="hint">
                    On the first of the month: each monitor&apos;s uptime and
                    slow time, and the month&apos;s incidents.
                  </span>
                ) : (
                  <MailOff admin={mail.admin} className="mt-0.5" />
                )}
              </span>
            </label>
          )}
        </div>
      </SettingsSection>
      <SettingsSection
        title="Send to"
        description={`Where ${whose} alerts go. The list is the account's.`}
      >
        <div
          className={`space-y-5 transition-opacity ${enabled ? "" : "opacity-50"}`}
        >
          <fieldset className="min-w-0">
            <legend className="sr-only">Where {whose} alerts go</legend>
            {!mail.on && <MailOff admin={mail.admin} className="mb-3" />}
            <ul className="sheet sheet-list">
              <li className="px-4 py-2.5 lg:px-5">
                <label className="flex items-start gap-3 text-[14.5px] leading-snug">
                  <input
                    key={`${saves}:${page.alertOwnerEmail}`}
                    type="checkbox"
                    name="alertOwnerEmail"
                    defaultChecked={page.alertOwnerEmail}
                    disabled={!mail.on}
                    className={box}
                  />
                  {!mail.on && page.alertOwnerEmail && (
                    <input type="hidden" name="alertOwnerEmail" value="on" />
                  )}
                  <span className="min-w-0">
                    <span className="break-words">{ownerEmail}</span>
                    <span className="text-muted block text-[13.5px]">
                      Email, the account&apos;s address
                    </span>
                  </span>
                </label>
                {ownerFailure && (
                  <p className="text-fail mt-1 ml-7 text-[13.5px]">
                    {ownerFailure}
                  </p>
                )}
              </li>
              {members.map((m) => (
                <li
                  key={`${m.userId}:${saves}:${m.ticked}`}
                  className="px-4 py-2.5 lg:px-5"
                >
                  <label className="flex items-start gap-3 text-[14.5px] leading-snug">
                    <input
                      type="checkbox"
                      name="member"
                      value={m.userId}
                      defaultChecked={m.ticked}
                      disabled={!mail.on}
                      className={box}
                    />
                    {!mail.on && m.ticked && (
                      <input type="hidden" name="member" value={m.userId} />
                    )}
                    <span className="min-w-0">
                      <span className="break-words">{m.email}</span>
                      <span className="text-muted block text-[13.5px]">
                        Email,{" "}
                        {m.name ? `${m.name} on the team` : "on the team"}
                      </span>
                    </span>
                  </label>
                  {m.failure && (
                    <p className="text-fail mt-1 ml-7 text-[13.5px]">
                      {m.failure}
                    </p>
                  )}
                </li>
              ))}
              {destinations.map((d) => (
                <li
                  key={`${d.id}:${saves}:${d.ticked}`}
                  className="px-4 py-2.5 lg:px-5"
                >
                  <label className="flex items-start gap-3 text-[14.5px] leading-snug">
                    <input
                      type="checkbox"
                      name="destination"
                      value={d.id}
                      defaultChecked={d.ticked}
                      className={box}
                    />
                    <span className="min-w-0">
                      <span className="break-words">{d.name}</span>
                      <span className="text-muted block text-[13.5px]">
                        {d.kind}
                        {d.waiting
                          ? ", waiting for the link sent to it to be opened"
                          : ""}
                      </span>
                    </span>
                  </label>
                  {d.secret && (
                    <div className="mt-1.5 ml-7 flex min-w-0 items-center gap-2 text-[13.5px]">
                      <span className="text-muted shrink-0">
                        Signing secret
                      </span>
                      <code className="bg-bg-sunken min-w-0 truncate rounded px-2 py-1 text-[12.5px]">
                        {d.secret}
                      </code>
                      <CopyButton
                        text={d.secret}
                        className="btn-ghost btn-sm shrink-0"
                      />
                    </div>
                  )}
                  {d.failure && (
                    <p className="text-fail mt-1 ml-7 text-[13.5px]">
                      {d.failure}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
          <div>
            <h3 className="text-[14.5px] font-medium">Add a destination</h3>
            <p className="text-muted mt-0.5 mb-3 text-[13.5px]">
              It joins the account&apos;s list, ticked for{" "}
              {onCallOnly ? "the project" : "this page"}.{" "}
              <Link href="/app/account/alerts" className="link">
                All destinations
              </Link>
            </p>
            <NewDestinationFields
              slackConnect={slackConnect ? "save" : null}
              resetKey={saves}
              mail={mail}
            />
          </div>
        </div>
      </SettingsSection>
      {escalation !== null && (
        <SettingsSection
          title="Escalation"
          description={`Who is paged for ${whose} alerts.`}
        >
          <input type="hidden" name="hasPolicy" value="1" />
          {escalation.policies.length === 0 ? (
            <p className="text-muted text-[14.5px]">
              No policies yet.{" "}
              <Link href="/app/on-call/escalation" className="link">
                Add one
              </Link>
            </p>
          ) : (
            <label className="block max-w-[22rem]">
              <span className="label">Escalation policy</span>
              <select
                name="policyId"
                className="field"
                defaultValue={escalation.current ?? ""}
              >
                <option value="">None</option>
                {escalation.policies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </SettingsSection>
      )}
      {ack !== null && (
        <SettingsSection
          title="Acknowledgements"
          description="An acknowledged alert still open after this pages again."
        >
          <input type="hidden" name="hasAck" value="1" />
          <label className="block max-w-[22rem]">
            <span className="label">An acknowledgement lasts</span>
            <select
              name="ackTimeoutMinutes"
              className="field"
              defaultValue={String(ack.current)}
            >
              {Object.entries(ACK_LABELS).map(([m, label]) => (
                <option key={m} value={m}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </SettingsSection>
      )}
      {subscriberOutage !== null && (
        <SettingsSection
          title="Subscribers"
          description="When subscribers hear about an incident the checks opened by themselves."
        >
          {!lock("subscriberOutageMinutes") && (
            <input type="hidden" name="hasSubscriberOutage" value="1" />
          )}
          <fieldset
            className="space-y-2.5"
            disabled={lock("subscriberOutageMinutes")}
          >
            <legend className="label">
              Tell subscribers about an automatic incident
            </legend>
            <label className="flex flex-wrap items-center gap-2 text-[14.5px]">
              <input
                type="radio"
                name="when"
                value="after"
                checked={!never}
                onChange={() => setNever(false)}
                className="size-4 accent-[var(--brand)]"
              />
              After
              <input
                name="subscriberOutageMinutes"
                type="number"
                min={0}
                max={1440}
                inputMode="numeric"
                disabled={never}
                aria-label="Minutes down"
                className="field max-w-[6rem]"
                defaultValue={
                  subscriberOutage.minutes < 0 ? 5 : subscriberOutage.minutes
                }
              />
              <span className="text-muted">minutes down</span>
            </label>
            <label className="flex items-center gap-2 text-[14.5px]">
              <input
                type="radio"
                name="when"
                value="never"
                checked={never}
                onChange={() => setNever(true)}
                className="size-4 accent-[var(--brand)]"
              />
              Never
            </label>
            <span className="hint">Your own posts reach them either way.</span>
          </fieldset>
        </SettingsSection>
      )}
      <input type="hidden" name="pageId" value={page.id} />
      <SaveBar>
        <button type="submit" disabled={pending} className="btn-primary">
          Save notifications
        </button>
        <FormMessage state={state} saved="Notifications saved." />
      </SaveBar>
    </form>
  );
}
