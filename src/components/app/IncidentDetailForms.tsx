"use client";

import { useRef, useState, useTransition } from "react";
import { LocalTime, ZoneName } from "@/components/LocalTime";
import type { DraftReply } from "@/lib/drafts";
import { ZonedDateTimeInput } from "./ZonedDateTimeInput";
import type { ActionState } from "@/app/app/actions";
import {
  draftIncidentText,
  editIncident,
  endMaintenance,
  postUpdate,
  savePostmortem,
} from "@/app/app/[pageId]/incidents/actions";
import { INCIDENT_STATUSES, STATUS_LABELS } from "@/lib/incidents";
import type { IncidentImpact } from "@/lib/state";
import { postmortemBlocks } from "@/components/status/IncidentList";
import { AffectsField, IncidentAffects } from "./AffectsPicker";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { ReminderField } from "./ReminderPicks";
import { useFormAction } from "./useFormAction";
import { formatDuration } from "@/lib/format";
import { reachLine, type Follower } from "@/lib/subscriber-reach";

/** The incident as its page's forms know it. */
export interface IncidentForForms {
  id: string;
  kind: "incident" | "maintenance";
  title: string;
  status: string;
  impact: IncidentImpact;
  startedAt: number;
  endsAt: number | null;
  over: boolean;
  auto: boolean;
  postmortem: string;
  /** Ids of the monitors it covers. */
  monitorIds: string[];
  /** The monitors it covers, each with its row's state. */
  monitorStates: Array<{ id: string; impact: string }>;
  /** A window planned without telling subscribers: nothing about it reaches them. */
  quiet: boolean;
  /** Maintenance: the reminders subscribers get before it starts. */
  remind: { day: boolean; hour: boolean };
}

/**
 * Asks for a draft and puts it in the text box, after whatever is there.
 * Nothing is posted: the form's own button still does that.
 */
type Drafted = Extract<DraftReply, { text: string }>;

function DraftButton({
  incidentId,
  kind,
  target,
  onDrafted,
}: {
  incidentId: string;
  kind: "update" | "postmortem";
  target: React.RefObject<HTMLTextAreaElement | null>;
  /** Told what the draft was written from, for the note under the box. */
  onDrafted: (drafted: Drafted) => void;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex items-center gap-3">
      {error && <span className="text-fail text-[13.5px]">{error}</span>}
      <button
        type="button"
        disabled={pending}
        className="btn-ghost btn-sm"
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const result = await draftIncidentText(incidentId, kind);
            if ("error" in result) return setError(result.error);
            const box = target.current;
            if (!box) return;
            box.value =
              box.value.trim() === ""
                ? result.text
                : `${box.value.trimEnd()}\n\n${result.text}`;
            box.focus();
            onDrafted(result);
          })
        }
      >
        {pending ? "Drafting" : "Draft from the checks"}
      </button>
    </span>
  );
}

/** "3 monitors, 4 failed runs and 2 updates". */
function counted(from: Drafted["from"]): string {
  const parts = [
    [from.monitors, "monitor"],
    [from.failedRuns, "failed run"],
    [from.deploys, "deploy"],
    [from.updates, "update"],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, word]) => `${n} ${word}${n === 1 ? "" : "s"}`);
  if (parts.length <= 1) return parts[0] ?? "the incident alone";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** When a draft was written and from what, with the facts themselves. */
function DraftNote({ drafted }: { drafted: Drafted | null }) {
  if (!drafted) return null;
  return (
    <div className="text-muted mt-1.5 text-[13px] leading-snug">
      <p>
        {drafted.plain ? (
          <>
            Written without the drafting service, which could not be reached, at{" "}
            <LocalTime ts={drafted.at} style="clock" />.
          </>
        ) : (
          <>
            Drafted at <LocalTime ts={drafted.at} style="clock" /> from{" "}
            {counted(drafted.from)}.
          </>
        )}
      </p>
      <details className="mt-1">
        <summary className="hover:text-ink cursor-pointer select-none">
          What it was given
        </summary>
        <pre className="bg-bg mt-2 max-h-64 overflow-auto rounded-md p-3 text-[12.5px] leading-relaxed whitespace-pre-wrap">
          {drafted.facts}
        </pre>
      </details>
    </div>
  );
}

/**
 * The composer beside an incident: status, text and whether subscribers
 * are told. Resolving is the Resolved status; left without text, it says
 * how long the incident lasted.
 */
export function UpdateComposer({
  incident,
  subscribers,
  drafts = false,
}: {
  incident: IncidentForForms;
  /** Confirmed subscribers, or null when the server allows none. */
  subscribers: Follower[] | null;
  /** Whether updates can be drafted from the check data. */
  drafts?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [drafted, setDrafted] = useState<Drafted | null>(null);
  const [status, setStatus] = useState(
    incident.over ? "resolved" : incident.status,
  );
  const [notify, setNotify] = useState(true);
  const maintenance = incident.kind === "maintenance";
  const closed = incident.over && !maintenance;
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      // Resolving without a word says how long it took.
      if (
        formData.get("status") === "resolved" &&
        String(formData.get("message") ?? "").trim() === ""
      )
        formData.set(
          "message",
          `It lasted ${formatDuration(Date.now() - incident.startedAt)}.`,
        );
      const result = await postUpdate(prev, formData);
      // A second click must not post (and mail) the same update again.
      if (result.ok) form.current?.reset();
      return result;
    },
    {},
  );
  const resolving = !maintenance && status === "resolved" && !incident.over;
  return (
    <form ref={form} onSubmit={action} className="space-y-4">
      <input type="hidden" name="incidentId" value={incident.id} />
      <h3 className="text-[16px] font-medium">Post an update</h3>
      {closed && <input type="hidden" name="status" value="resolved" />}
      {!maintenance && !closed && (
        <label className="block">
          <span className="label">Status</span>
          <select
            name="status"
            className="field"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            {INCIDENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
      )}
      <div>
        <span className="flex items-baseline justify-between gap-3">
          <label className="label" htmlFor={`update-${incident.id}`}>
            Update
          </label>
          {drafts && !maintenance && (
            <DraftButton
              incidentId={incident.id}
              kind="update"
              target={box}
              onDrafted={setDrafted}
            />
          )}
        </span>
        <textarea
          ref={box}
          id={`update-${incident.id}`}
          name="message"
          rows={4}
          required={!resolving}
          maxLength={4000}
          className="field"
          placeholder={resolving ? "Empty: how long it lasted." : undefined}
        />
        <DraftNote drafted={drafted} />
      </div>
      {subscribers !== null && !incident.quiet && (
        <label className="flex items-start gap-2 text-[14.5px] leading-snug">
          <input type="hidden" name="notifyShown" value="1" />
          <input
            type="checkbox"
            name="notify"
            checked={notify}
            onChange={(e) => setNotify(e.target.checked)}
            className="mt-0.5 size-4 accent-[var(--brand)]"
          />
          <span>
            Tell subscribers
            <span className="hint">
              {notify
                ? reachLine(subscribers, incident.monitorIds)
                : "Subscribers are not told."}
            </span>
          </span>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          {pending ? "Posting" : "Post update"}
        </button>
        <FormMessage state={state} />
      </div>
      {(incident.quiet || (incident.auto && !incident.over)) && (
        <p className="text-muted text-[13.5px] leading-relaxed">
          {incident.quiet
            ? incident.kind === "maintenance"
              ? "Subscribers are not told about this window."
              : "Internal: nobody is told."
            : ""}
          {incident.auto && !incident.over
            ? " This incident was opened automatically; once you post, it stops resolving itself."
            : ""}
        </p>
      )}
    </form>
  );
}

/** Ends a maintenance window before its planned end. */
export function EndMaintenanceForm({
  incident,
  subscribers,
}: {
  incident: IncidentForForms;
  subscribers: Follower[] | null;
}) {
  // Who hears that maintenance ended, when anyone does.
  const endReach =
    subscribers && !incident.quiet
      ? reachLine(subscribers, incident.monitorIds)
      : "";
  const [state, action, pending] = useFormAction<ActionState>(
    endMaintenance,
    {},
  );
  return (
    <form
      onSubmit={action}
      className="border-rule mt-5 flex flex-wrap items-center gap-3 border-t pt-5"
    >
      <input type="hidden" name="incidentId" value={incident.id} />
      <ConfirmButton
        question={
          endReach.startsWith("Sends to")
            ? `Subscribers are told it is over. ${endReach}`
            : "End it now?"
        }
        yes="End maintenance"
        tone="primary"
        className="btn-secondary"
        disabled={pending}
      >
        End maintenance now
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/**
 * The post-mortem, folded until it is written: what is there so far, and
 * the box to write or change it. Open once the incident is over, when the
 * write-up is the job.
 */
export function PostmortemFold({
  incident,
  drafts = false,
}: {
  incident: IncidentForForms;
  drafts?: boolean;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [drafted, setDrafted] = useState<Drafted | null>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    savePostmortem,
    {},
  );
  const written = incident.postmortem.trim() !== "";
  return (
    <details
      className="border-rule mt-8 border-t pt-4"
      open={incident.over || written}
    >
      <summary className="display-sm flex cursor-pointer items-center gap-2 text-[20px] select-none pointer-coarse:min-h-11">
        Post-mortem
        {!written && (
          <span className="text-muted font-sans text-[13.5px] font-normal tracking-normal">
            none yet
          </span>
        )}
      </summary>
      {written && (
        <div className="mt-3 max-w-[64ch]">
          {postmortemBlocks(incident.postmortem).map((block, i) => (
            <p
              key={i}
              className={
                block.heading
                  ? "mt-3 text-[14.5px] font-medium"
                  : "mt-2 text-[14.5px] leading-relaxed whitespace-pre-line"
              }
            >
              {block.text}
            </p>
          ))}
        </div>
      )}
      <form onSubmit={action} className="mt-4 space-y-3">
        <input type="hidden" name="incidentId" value={incident.id} />
        <div className="flex items-baseline justify-between gap-3">
          <label className="label" htmlFor={`postmortem-${incident.id}`}>
            {written ? "Change the post-mortem" : "Post-mortem"}
          </label>
          {drafts && (
            <DraftButton
              incidentId={incident.id}
              kind="postmortem"
              target={box}
              onDrafted={setDrafted}
            />
          )}
        </div>
        <textarea
          ref={box}
          id={`postmortem-${incident.id}`}
          name="postmortem"
          rows={6}
          maxLength={20000}
          className="field"
          defaultValue={incident.postmortem}
          placeholder="What happened, why, and what changes."
        />
        <DraftNote drafted={drafted} />
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={pending}
            className={incident.over ? "btn-primary" : "btn-secondary"}
          >
            Save post-mortem
          </button>
          <FormMessage state={state} />
        </div>
      </form>
    </details>
  );
}

/**
 * What an incident says about itself: title, impact and the monitors it
 * covers, and for maintenance the planned window. Folded; the header's
 * menu and the Choose button open it.
 */
export function EditIncidentFold({
  incident,
  monitors,
  subscribers,
  open = false,
}: {
  incident: IncidentForForms;
  monitors: Array<{ id: string; name: string }>;
  subscribers: Follower[] | null;
  open?: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(editIncident, {});
  const maintenance = incident.kind === "maintenance";
  return (
    <details id="edit" className="border-rule mt-8 border-t pt-4" open={open}>
      <summary className="display-sm cursor-pointer text-[20px] select-none pointer-coarse:min-h-11">
        Edit {maintenance ? "the window" : "the incident"}
      </summary>
      <form onSubmit={action} className="mt-4 max-w-[36rem] space-y-4">
        <input type="hidden" name="incidentId" value={incident.id} />
        <label className="block">
          <span className="label">Title</span>
          <input
            name="title"
            required
            maxLength={120}
            className="field"
            defaultValue={incident.title}
          />
        </label>
        {maintenance ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="label">
                Starts (<ZoneName />)
              </span>
              <ZonedDateTimeInput
                name="startsAt"
                required
                className="field"
                ts={incident.startedAt}
              />
            </label>
            <label className="block">
              <span className="label">
                Ends (<ZoneName />)
              </span>
              <ZonedDateTimeInput
                name="endsAt"
                required
                className="field"
                ts={incident.endsAt ?? incident.startedAt}
              />
            </label>
          </div>
        ) : (
          <IncidentAffects
            monitors={monitors}
            initial={incident.monitorStates}
            impact={incident.impact}
          />
        )}
        {maintenance && (
          <AffectsField
            monitors={monitors}
            initial={incident.monitorStates}
            withStates={false}
            hint="None ticked means the whole page."
          />
        )}
        {maintenance && !incident.quiet && subscribers !== null && (
          <ReminderField initial={incident.remind} />
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={pending} className="btn-primary">
            Save changes
          </button>
          <FormMessage state={state} />
        </div>
      </form>
    </details>
  );
}
