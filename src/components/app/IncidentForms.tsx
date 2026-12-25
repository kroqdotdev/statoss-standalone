"use client";

import { reachLine, type Follower } from "@/lib/subscriber-reach";
import Link from "next/link";
import { ZoneName } from "@/components/LocalTime";
import { ZonedDateTimeInput } from "./ZonedDateTimeInput";
import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  createIncident,
  scheduleMaintenance,
} from "@/app/app/[pageId]/incidents/actions";
import {
  IMPACT_HINTS,
  IMPACT_LABELS,
  IMPACTS,
  isImpact,
  INCIDENT_STATUSES,
  STATUS_LABELS,
} from "@/lib/incidents";
import type { TemplateView } from "@/lib/templates";
import { AffectsPicker } from "./AffectsPicker";
import { FormMessage } from "./FormMessage";
import { ReminderPicks, reminderPhrase } from "./ReminderPicks";
import { useFormAction } from "./useFormAction";
import { CADENCES, repeatDays, type Cadence } from "@/lib/repeats";
import { useViewerZone } from "@/lib/viewer-zone";

/** The fields a template fills in, held in state so a pick can set them. */
interface Draft {
  title: string;
  status: string;
  impact: string;
  message: string;
  monitorIds: string[];
  /** Each ticked monitor's row state, by id. */
  states: Record<string, string>;
}

const EMPTY: Draft = {
  title: "",
  status: "investigating",
  impact: "partial",
  message: "",
  monitorIds: [],
  states: {},
};

/** Whether subscribers are told: a box that is on unless unticked. */
function TellSubscribers({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-[14.5px]">
      <input type="hidden" name="notifyShown" value="1" />
      <input
        type="checkbox"
        name="notify"
        checked={on}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-[var(--brand)]"
      />
      Tell subscribers
    </label>
  );
}

function TemplatePicker({
  templates,
  pageId,
  onPick,
}: {
  templates: TemplateView[];
  pageId: string;
  onPick: (t: TemplateView | null) => void;
}) {
  return (
    <label className="block">
      <span className="label flex items-baseline justify-between">
        Template
        <Link
          href={`/app/${pageId}/incidents/templates`}
          className="link text-[12.5px] font-normal"
        >
          Manage
        </Link>
      </span>
      <select
        className="field"
        defaultValue=""
        onChange={(e) =>
          onPick(templates.find((t) => t.id === e.target.value) ?? null)
        }
      >
        <option value="">Start from scratch</option>
        {templates.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function IncidentForms({
  pageId,
  monitors,
  now,
  subscribers,
  templates = [],
  prefill,
  internalAllowed = false,
}: {
  pageId: string;
  monitors: Array<{ id: string; name: string }>;
  /** Render time, for the default maintenance window. */
  now: number;
  /** Confirmed subscribers, or null when the server allows none. */
  subscribers: Follower[] | null;
  templates?: TemplateView[];
  /** What a link from elsewhere filled in, e.g. a vendor's incident. */
  prefill?: Partial<Draft>;
  /** On-call: an incident can be opened internal, off the page. */
  internalAllowed?: boolean;
}) {
  const [mode, setMode] = useState<"incident" | "maintenance">("incident");
  const [incidentDraft, setIncidentDraft] = useState<Draft>({
    ...EMPTY,
    ...prefill,
    impact: IMPACTS.some((i) => i === prefill?.impact)
      ? (prefill?.impact ?? EMPTY.impact)
      : EMPTY.impact,
    // Monitors a link ticked start in the impact it brought.
    states: Object.fromEntries(
      (prefill?.monitorIds ?? []).map((id) => [
        id,
        IMPACTS.some((i) => i === prefill?.impact)
          ? (prefill?.impact ?? EMPTY.impact)
          : EMPTY.impact,
      ]),
    ),
  });
  // With a ticked row in a state of its own, the page takes the worst of
  // the rows, and the incident's own impact is not asked for.
  const rowsStated = incidentDraft.monitorIds.some(
    (id) => (incidentDraft.states[id] ?? incidentDraft.impact) !== "none",
  );
  const [notifyIncident, setNotifyIncident] = useState(true);
  const [notifyMaint, setNotifyMaint] = useState(true);
  const [remind, setRemind] = useState({ day: false, hour: true });
  const [earlier, setEarlier] = useState(false);
  const [internal, setInternal] = useState(false);
  const [over, setOver] = useState(false);
  const [maintDraft, setMaintDraft] = useState<Draft>(EMPTY);
  const apply = (t: TemplateView | null) => {
    const draft: Draft = t
      ? {
          title: t.title,
          status: t.status ?? "investigating",
          impact: t.impact,
          message: t.body,
          monitorIds: t.monitorIds,
          states: Object.fromEntries(t.monitorIds.map((id) => [id, t.impact])),
        }
      : EMPTY;
    if (mode === "incident") setIncidentDraft(draft);
    else setMaintDraft(draft);
  };
  const toggle = (set: typeof setIncidentDraft) => (id: string, on: boolean) =>
    set((d) => ({
      ...d,
      monitorIds: on
        ? [...d.monitorIds, id]
        : d.monitorIds.filter((x) => x !== id),
      // A monitor ticked starts in the impact chosen for the incident.
      states: on ? { [id]: d.impact, ...d.states } : d.states,
    }));
  const byMode = (kind: "incident" | "maintenance") =>
    templates.filter((t) => t.kind === kind);
  const [incidentState, incidentAction, incidentPending] =
    useFormAction<ActionState>(createIncident, {});
  const [maintState, maintAction, maintPending] = useFormAction<ActionState>(
    scheduleMaintenance,
    {},
  );
  const HOUR = 60 * 60 * 1000;
  const start = Math.ceil(now / HOUR) * HOUR + HOUR;
  const zone = useViewerZone("UTC");
  const [startsAt, setStartsAt] = useState(start);
  const [repeat, setRepeat] = useState<Cadence | "">("");

  return (
    <div className="space-y-4">
      <div className="bg-bg-sunken flex gap-1 rounded-lg p-1 text-[13.5px]">
        {(["incident", "maintenance"] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            aria-pressed={mode === m}
            className={
              mode === m
                ? "bg-bg-raised text-ink shadow-card flex-1 rounded-md px-3 py-1 font-medium"
                : "text-muted hover:text-ink flex-1 rounded-md px-3 py-1"
            }
          >
            {m === "incident" ? "Open an incident" : "Plan maintenance"}
          </button>
        ))}
      </div>

      {mode === "incident" ? (
        <form onSubmit={incidentAction} className="space-y-4">
          <input type="hidden" name="pageId" value={pageId} />
          {byMode("incident").length > 0 && (
            <TemplatePicker
              templates={byMode("incident")}
              pageId={pageId}
              onPick={apply}
            />
          )}
          <label className="block">
            <span className="label">Title</span>
            <input
              name="title"
              required
              maxLength={120}
              className="field"
              value={incidentDraft.title}
              onChange={(e) =>
                setIncidentDraft((d) => ({ ...d, title: e.target.value }))
              }
            />
          </label>
          <label className="block">
            <span className="label">Status</span>
            <select
              name="status"
              className="field"
              value={incidentDraft.status}
              onChange={(e) =>
                setIncidentDraft((d) => ({ ...d, status: e.target.value }))
              }
            >
              {INCIDENT_STATUSES.filter((s) => s !== "resolved").map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className={rowsStated ? "hidden" : "block"}>
            <span className="label">Impact</span>
            <select
              name="impact"
              className="field"
              value={incidentDraft.impact}
              onChange={(e) =>
                setIncidentDraft((d) => ({ ...d, impact: e.target.value }))
              }
            >
              {IMPACTS.map((i) => (
                <option key={i} value={i}>
                  {IMPACT_LABELS[i]}
                </option>
              ))}
            </select>
            <span className="hint">
              {
                IMPACT_HINTS[
                  isImpact(incidentDraft.impact)
                    ? incidentDraft.impact
                    : "partial"
                ]
              }
            </span>
          </label>
          <label className="block">
            <span className="label">First update</span>
            <textarea
              name="message"
              rows={3}
              maxLength={4000}
              className="field"
              value={incidentDraft.message}
              onChange={(e) =>
                setIncidentDraft((d) => ({ ...d, message: e.target.value }))
              }
            />
          </label>
          <AffectsPicker
            monitors={monitors}
            hint={
              incidentDraft.monitorIds.length > 0
                ? "Each row shows this state while the incident is open."
                : "None ticked means the whole page."
            }
            checked={incidentDraft.monitorIds}
            onToggle={toggle(setIncidentDraft)}
            states={incidentDraft.states}
            fallback={incidentDraft.impact}
            onState={(id, state) =>
              setIncidentDraft((d) => ({
                ...d,
                states: { ...d.states, [id]: state },
              }))
            }
          />
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-[14.5px]">
              <input
                type="checkbox"
                name="startedEarlier"
                checked={earlier}
                onChange={(e) => {
                  setEarlier(e.target.checked);
                  // Over means it started earlier: one goes with the other.
                  if (!e.target.checked) setOver(false);
                }}
                className="size-4 accent-[var(--brand)]"
              />
              It started earlier
            </label>
            {earlier && (
              <label className="block">
                <span className="label">
                  Started (<ZoneName />)
                </span>
                <ZonedDateTimeInput
                  name="startedAt"
                  required
                  className="field"
                  ts={now - 60 * 60 * 1000}
                />
              </label>
            )}
            <label className="flex items-center gap-2 text-[14.5px]">
              <input
                type="checkbox"
                name="over"
                checked={over}
                onChange={(e) => {
                  setOver(e.target.checked);
                  if (e.target.checked) setEarlier(true);
                }}
                className="size-4 accent-[var(--brand)]"
              />
              It is already over
            </label>
            {over && (
              <label className="block">
                <span className="label">
                  Ended (<ZoneName />)
                </span>
                <ZonedDateTimeInput
                  name="resolvedAt"
                  required
                  className="field"
                  ts={now}
                />
              </label>
            )}
          </div>
          {internalAllowed && (
            <label className="flex items-center gap-2 text-[14.5px]">
              <input
                type="checkbox"
                name="internal"
                checked={internal}
                onChange={(e) => setInternal(e.target.checked)}
                className="size-4 accent-[var(--brand)]"
              />
              Internal, not on the page
            </label>
          )}
          {subscribers !== null && !over && !internal && (
            <TellSubscribers on={notifyIncident} onChange={setNotifyIncident} />
          )}
          <div className="flex flex-col gap-3">
            <button
              type="submit"
              disabled={incidentPending}
              className="btn-primary"
            >
              {incidentPending
                ? "Saving"
                : over
                  ? "Add past incident"
                  : "Open incident"}
            </button>
            <FormMessage state={incidentState} />
          </div>
          <p className="text-muted text-[13.5px] leading-relaxed">
            {internal
              ? "Nobody is told until it is published."
              : over
                ? "A past incident is added to the page's history. Nobody is told."
                : notifyIncident
                  ? reachLine(subscribers, incidentDraft.monitorIds)
                  : "Subscribers are not told."}
            {byMode("incident").length === 0 && (
              <>
                {" "}
                <Link
                  href={`/app/${pageId}/incidents/templates`}
                  className="link"
                >
                  Save a template
                </Link>{" "}
                for next time.
              </>
            )}
          </p>
        </form>
      ) : (
        <form onSubmit={maintAction} className="space-y-4">
          <input type="hidden" name="pageId" value={pageId} />
          {byMode("maintenance").length > 0 && (
            <TemplatePicker
              templates={byMode("maintenance")}
              pageId={pageId}
              onPick={apply}
            />
          )}
          <label className="block">
            <span className="label">Title</span>
            <input
              name="title"
              required
              maxLength={120}
              className="field"
              value={maintDraft.title}
              onChange={(e) =>
                setMaintDraft((d) => ({ ...d, title: e.target.value }))
              }
            />
          </label>
          {/* One per row: a date and a time side by side do not fit a narrow form. */}
          <div className="grid gap-3">
            <label className="block">
              <span className="label">
                Starts (<ZoneName />)
              </span>
              <ZonedDateTimeInput
                name="startsAt"
                required
                className="field"
                ts={start}
                onChange={setStartsAt}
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
                ts={start + HOUR}
              />
            </label>
          </div>
          <label className="block">
            <span className="label">Repeats</span>
            <input type="hidden" name="zone" value={zone} />
            <select
              name="repeat"
              className="field"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value as Cadence | "")}
            >
              <option value="">Does not repeat</option>
              {Number.isFinite(startsAt) &&
                CADENCES.map((c) => (
                  <option key={c} value={c}>
                    {repeatDays(c, startsAt, zone)}
                  </option>
                ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Notice</span>
            <textarea
              name="message"
              rows={3}
              maxLength={4000}
              className="field"
              value={maintDraft.message}
              onChange={(e) =>
                setMaintDraft((d) => ({ ...d, message: e.target.value }))
              }
            />
          </label>
          <AffectsPicker
            monitors={monitors}
            hint="None ticked means the whole page. The rows it covers say Under maintenance while it runs."
            checked={maintDraft.monitorIds}
            onToggle={toggle(setMaintDraft)}
          />
          {subscribers !== null && (
            <TellSubscribers on={notifyMaint} onChange={setNotifyMaint} />
          )}
          {subscribers !== null && notifyMaint && (
            <ReminderPicks
              day={remind.day}
              hour={remind.hour}
              onChange={setRemind}
            />
          )}
          <div className="flex flex-col gap-3">
            <button
              type="submit"
              disabled={maintPending}
              className="btn-primary"
            >
              {maintPending ? "Saving" : "Plan maintenance"}
            </button>
            <FormMessage state={maintState} />
          </div>
          <p className="text-muted text-[13.5px] leading-relaxed">
            {notifyMaint
              ? `${reachLine(subscribers, maintDraft.monitorIds)} ${
                  reminderPhrase(remind.day, remind.hour)
                    ? `Subscribers are also reminded ${reminderPhrase(remind.day, remind.hour)} if it is planned more than an hour before each reminder, and told when it ends.`
                    : "Subscribers are also told when it ends."
                }`
              : "Subscribers are not told about it: not now, before it starts or when it ends."}
            {repeat !== "" &&
              (notifyMaint
                ? " Each one after it goes on the page a week before it starts, and is told the same way."
                : " Each one after it goes on the page a week before it starts.")}
          </p>
        </form>
      )}
    </div>
  );
}
