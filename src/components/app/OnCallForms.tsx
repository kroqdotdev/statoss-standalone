"use client";

import Link from "next/link";
import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addWay,
  askCover,
  deleteLayer,
  deleteLayerFromMenu,
  deleteOverride,
  newCalendarLink,
  newOverride,
  newPolicy,
  newSchedule,
  removePolicy,
  removeSchedule,
  removeSlackGroup,
  removeSlackWorkspace,
  removeWay,
  savePageAcks,
  savePagePolicy,
  saveLayer,
  savePolicyLevels,
  saveRules,
  savePersonZone,
  saveSchedule,
  saveScheduleSlack,
  saveSlackGroup,
  takeShift,
  testWay,
  withdrawCover,
} from "@/app/app/on-call/actions";
import { timezoneGroups } from "@/lib/format";
import { ConfirmButton } from "./ConfirmButton";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { useFormAction } from "./useFormAction";

export interface Person {
  userId: string;
  name: string;
}

export interface Named {
  id: string;
  name: string;
}

function ZoneSelect({
  zones,
  value,
  name = "timeZone",
}: {
  zones: string[];
  value: string;
  name?: string;
}) {
  return (
    <select name={name} className="field" defaultValue={value}>
      {timezoneGroups(zones, value).map(({ group, zones: list }) => (
        <optgroup key={group} label={group}>
          {list.map((z) => (
            <option key={z.value} value={z.value}>
              {z.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------------------
// Schedules.

export function NewScheduleForm({
  zones,
  zone,
}: {
  zones: string[];
  zone: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(newSchedule, {});
  return (
    <form onSubmit={action} className="space-y-3">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          placeholder="Primary"
          required
        />
      </label>
      <label className="block">
        <span className="label">Time zone</span>
        <ZoneSelect zones={zones} value={zone} />
        <span className="hint">Handoffs are on this clock.</span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Add schedule
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function ScheduleSettingsForm({
  schedule,
  zones,
}: {
  schedule: { id: string; name: string; timeZone: string };
  zones: string[];
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveSchedule, {});
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="scheduleId" value={schedule.id} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          defaultValue={schedule.name}
          required
        />
      </label>
      <label className="block">
        <span className="label">Time zone</span>
        <ZoneSelect zones={zones} value={schedule.timeZone} />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RemoveScheduleForm({ scheduleId }: { scheduleId: string }) {
  const [state, action, pending] = useFormAction<ActionState>(
    removeSchedule,
    {},
  );
  const id = `remove-${scheduleId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <ConfirmButton
        form={id}
        question="It comes off the escalation levels that page it."
        yes="Remove schedule"
        disabled={pending}
      >
        Remove schedule
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

export interface LayerFields {
  id: string;
  name: string;
  unit: "day" | "week" | "hour";
  length: number;
  /** datetime-local values on the schedule's clock. */
  start: string;
  end: string;
  members: string[];
  restriction: { days: number[]; start: string; end: string } | null;
}

/** The longest turn in each unit, as src/lib/schedules.ts has it. */
const MAX_TURN = { hour: 336, day: 90, week: 12 } as const;

const DAYS: Array<[number, string]> = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [7, "Sun"],
];

/** Picks people in order: who is first, second, and so on. */
function OrderedPeople({
  people,
  initial,
}: {
  people: Person[];
  initial: string[];
}) {
  // Each turn keeps its own key through moves, so focus stays on the
  // button pressed; one person may hold several turns.
  const [turns, setTurns] = useState(() =>
    initial
      .filter((id) => people.some((p) => p.userId === id))
      .map((id, key) => ({ key, id })),
  );
  const [nextKey, setNextKey] = useState(turns.length);
  const nameOf = (id: string) =>
    people.find((p) => p.userId === id)?.name ?? "Someone";
  const move = (i: number, by: number) =>
    setTurns((t) => {
      const next = [...t];
      const [item] = next.splice(i, 1);
      next.splice(i + by, 0, item);
      return next;
    });
  return (
    <fieldset className="space-y-2">
      <legend className="label">Who takes turns, in order</legend>
      {turns.length > 0 && (
        <ol className="space-y-1.5">
          {turns.map(({ key, id }, i) => (
            <li
              key={key}
              className="flex flex-wrap items-center gap-2 text-[14.5px]"
            >
              <input type="hidden" name="member" value={id} />
              <span className="text-muted w-5 text-right">{i + 1}.</span>
              <span className="min-w-0 break-words">{nameOf(id)}</span>
              <span className="ml-auto flex gap-1">
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                  aria-label={`Move turn ${i + 1}, ${nameOf(id)}, up`}
                >
                  Up
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  disabled={i === turns.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label={`Move turn ${i + 1}, ${nameOf(id)}, down`}
                >
                  Down
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() =>
                    setTurns((t) => t.filter((x) => x.key !== key))
                  }
                  aria-label={`Take turn ${i + 1}, ${nameOf(id)}, off`}
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <select
        className="field"
        aria-label="Add someone"
        value=""
        onChange={(e) => {
          const id = e.target.value;
          if (!id) return;
          setTurns((t) => [...t, { key: nextKey, id }]);
          setNextKey((k) => k + 1);
        }}
      >
        <option value="">Add someone</option>
        {people.map((p) => (
          <option key={p.userId} value={p.userId}>
            {p.name}
            {turns.some((t) => t.id === p.userId) ? ", another turn" : ""}
          </option>
        ))}
      </select>
    </fieldset>
  );
}

/** A rotation: new when `layer` is absent. Times are on the schedule's clock. */
export function LayerForm({
  scheduleId,
  zone,
  people,
  layer,
  start,
  onSaved,
}: {
  scheduleId: string;
  zone: string;
  people: Person[];
  layer?: LayerFields;
  /** The first handoff a new rotation suggests. */
  start: string;
  /** Told once a new rotation is added. */
  onSaved?: () => void;
}) {
  const [adds, setAdds] = useState(0);
  const [restricted, setRestricted] = useState(layer?.restriction != null);
  const [unit, setUnit] = useState<LayerFields["unit"]>(layer?.unit ?? "week");
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await saveLayer(prev, formData);
      if (result.ok && !layer) {
        setAdds((n) => n + 1);
        setRestricted(false);
        setUnit("week");
        onSaved?.();
      }
      return result;
    },
    {},
  );
  const r = layer?.restriction;
  return (
    <form key={adds} onSubmit={action} className="space-y-4">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <input type="hidden" name="layerId" value={layer?.id ?? ""} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          defaultValue={layer?.name ?? ""}
          placeholder="Weekly"
          required
        />
      </label>
      <OrderedPeople people={people} initial={layer?.members ?? []} />
      <div className="grid gap-3 sm:grid-cols-2">
        <fieldset className="block">
          <legend className="label">Each turn lasts</legend>
          <span className="flex gap-2">
            <input
              name="length"
              type="number"
              min={1}
              max={MAX_TURN[unit]}
              aria-label="How many"
              className="field w-24"
              defaultValue={layer?.length ?? 1}
              required
            />
            <select
              name="unit"
              aria-label="Of"
              className="field"
              value={unit}
              onChange={(e) => setUnit(e.target.value as LayerFields["unit"])}
            >
              <option value="hour">Hours</option>
              <option value="day">Days</option>
              <option value="week">Weeks</option>
            </select>
          </span>
        </fieldset>
        <label className="block">
          <span className="label">Starts</span>
          <input
            name="start"
            type="datetime-local"
            className="field"
            defaultValue={layer?.start ?? start}
            required
          />
          <span className="hint">
            The first person&apos;s turn starts here. {zone} time.
          </span>
        </label>
        <label className="block">
          <span className="label">Ends</span>
          <input
            name="end"
            type="datetime-local"
            className="field"
            defaultValue={layer?.end ?? ""}
          />
          <span className="hint">Empty for no end.</span>
        </label>
      </div>
      <label className="flex items-center gap-2 text-[14.5px]">
        <input
          type="checkbox"
          name="restricted"
          checked={restricted}
          onChange={(e) => setRestricted(e.target.checked)}
          className="size-4 accent-[var(--brand)]"
        />
        Only on some days and hours
      </label>
      {restricted && (
        <div className="space-y-3">
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1.5">
            <legend className="label">Days</legend>
            {DAYS.map(([n, label]) => (
              <label
                key={n}
                className="flex items-center gap-1.5 text-[14.5px]"
              >
                <input
                  type="checkbox"
                  name="day"
                  value={n}
                  defaultChecked={r ? r.days.includes(n) : n <= 5}
                  className="size-4 accent-[var(--brand)]"
                />
                {label}
              </label>
            ))}
          </fieldset>
          <div className="flex flex-wrap gap-3">
            <label className="block">
              <span className="label">From</span>
              <input
                name="from"
                type="time"
                className="field"
                defaultValue={r?.start ?? "09:00"}
                required
              />
            </label>
            <label className="block">
              <span className="label">To</span>
              <input
                name="to"
                type="time"
                className="field"
                defaultValue={r?.end ?? "17:00"}
                required
              />
            </label>
          </div>
          <p className="hint">
            A time before the start runs past midnight. {zone} time.
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          {layer ? "Save rotation" : "Add rotation"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RemoveLayerForm({
  scheduleId,
  layerId,
}: {
  scheduleId: string;
  layerId: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(deleteLayer, {});
  const id = `remove-layer-${layerId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <input type="hidden" name="layerId" value={layerId} />
      <ConfirmButton
        form={id}
        question="Its turns are gone from the schedule."
        yes="Remove rotation"
        disabled={pending}
      >
        Remove rotation
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

export function OverrideForm({
  scheduleId,
  zone,
  people,
  me,
  start,
  end,
}: {
  scheduleId: string;
  zone: string;
  people: Person[];
  me: string;
  start: string;
  end: string;
}) {
  const [adds, setAdds] = useState(0);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await newOverride(prev, formData);
      if (result.ok) setAdds((n) => n + 1);
      return result;
    },
    {},
  );
  return (
    <form key={adds} onSubmit={action} className="space-y-3">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block sm:col-span-2">
          <span className="label">Who</span>
          <select name="userId" className="field" defaultValue={me}>
            {people.map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">From</span>
          <input
            name="start"
            type="datetime-local"
            className="field"
            defaultValue={start}
            required
          />
        </label>
        <label className="block">
          <span className="label">To</span>
          <input
            name="end"
            type="datetime-local"
            className="field"
            defaultValue={end}
            required
          />
        </label>
      </div>
      <p className="hint">{zone} time.</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Add override
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RemoveOverrideForm({
  scheduleId,
  overrideId,
  who,
}: {
  scheduleId: string;
  overrideId: string;
  /** Whose override, for the button's name. */
  who: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    deleteOverride,
    {},
  );
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <input type="hidden" name="overrideId" value={overrideId} />
      <button
        type="submit"
        className="btn-ghost btn-sm"
        disabled={pending}
        aria-label={`Remove ${who}'s override`}
      >
        Remove
      </button>
      <FormMessage state={state} />
    </form>
  );
}

/** Asks the schedule's people to cover a stretch of the asker's own time. */
export function CoverRequestForm({
  scheduleId,
  zone,
  start,
  end,
}: {
  scheduleId: string;
  zone: string;
  start: string;
  end: string;
}) {
  const [asks, setAsks] = useState(0);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await askCover(prev, formData);
      if (result.ok) setAsks((n) => n + 1);
      return result;
    },
    {},
  );
  return (
    <form key={asks} onSubmit={action} className="space-y-3">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">From</span>
          <input
            name="start"
            type="datetime-local"
            className="field"
            defaultValue={start}
            required
          />
        </label>
        <label className="block">
          <span className="label">To</span>
          <input
            name="end"
            type="datetime-local"
            className="field"
            defaultValue={end}
            required
          />
        </label>
        <label className="block sm:col-span-2">
          <span className="label">Note</span>
          <input
            name="note"
            className="field"
            maxLength={500}
            placeholder="Optional"
          />
        </label>
      </div>
      <p className="hint">{zone} time.</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Ask for cover
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** Take someone's stretch, or withdraw your own. */
export function CoverRequestActions({
  scheduleId,
  requestId,
  take,
  withdraw,
}: {
  scheduleId: string;
  requestId: string;
  take: boolean;
  withdraw: boolean;
}) {
  const [takeState, takeAction, taking] = useFormAction<ActionState>(
    takeShift,
    {},
  );
  const [dropState, dropAction, dropping] = useFormAction<ActionState>(
    withdrawCover,
    {},
  );
  return (
    <span className="flex flex-wrap items-center gap-2">
      {take && (
        <form onSubmit={takeAction} className="flex items-center gap-2">
          <input type="hidden" name="scheduleId" value={scheduleId} />
          <input type="hidden" name="requestId" value={requestId} />
          <button
            type="submit"
            className="btn-primary btn-sm"
            disabled={taking}
          >
            Take the shift
          </button>
          {takeState.error && <FormMessage state={takeState} />}
        </form>
      )}
      {withdraw && (
        <form onSubmit={dropAction} className="flex items-center gap-2">
          <input type="hidden" name="scheduleId" value={scheduleId} />
          <input type="hidden" name="requestId" value={requestId} />
          <button
            type="submit"
            className="btn-ghost btn-sm"
            disabled={dropping}
          >
            Withdraw
          </button>
          {dropState.error && <FormMessage state={dropState} />}
        </form>
      )}
    </span>
  );
}

/** The Slack channel that hears of handoffs and cover requests. */
export function ScheduleSlackForm({
  scheduleId,
  channels,
  current,
}: {
  scheduleId: string;
  channels: Named[];
  current: string | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    saveScheduleSlack,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <label className="block">
        <span className="label">Channel for handoffs and cover requests</span>
        <select
          name="destinationId"
          className="field"
          defaultValue={current ?? ""}
        >
          <option value="">None</option>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        {channels.length === 0 && (
          <span className="hint">
            Connect a channel under{" "}
            <Link href="/app/account/alerts" className="link">
              alert destinations
            </Link>{" "}
            first.
          </span>
        )}
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** A Slack user group kept to whoever is on call. */
export function SlackGroupForm({
  scheduleId,
  workspaces,
  linked,
}: {
  scheduleId: string;
  workspaces: Named[];
  /** The group the schedule keeps, if it has one. */
  linked: { workspaceId: string; handle: string } | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    saveSlackGroup,
    {},
  );
  const [dropState, dropAction, dropping] = useFormAction<ActionState>(
    removeSlackGroup,
    {},
  );
  return (
    <div className="space-y-3">
      <form onSubmit={action} className="space-y-3">
        <input type="hidden" name="scheduleId" value={scheduleId} />
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={workspaces.length > 1 ? "block" : "hidden"}>
            <span className="label">Workspace</span>
            <select
              name="workspaceId"
              className="field"
              defaultValue={linked?.workspaceId ?? workspaces[0]?.id}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">User group handle</span>
            <input
              name="handle"
              className="field"
              defaultValue={linked?.handle ?? ""}
              placeholder="oncall-web"
              maxLength={22}
              required
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            className="btn-primary btn-sm"
            disabled={pending}
          >
            {linked ? "Save" : "Link group"}
          </button>
          <FormMessage state={state} />
        </div>
      </form>
      {linked && (
        <form onSubmit={dropAction} className="flex items-center gap-3">
          <input type="hidden" name="scheduleId" value={scheduleId} />
          <button
            type="submit"
            className="btn-ghost btn-sm"
            disabled={dropping}
          >
            Stop keeping the group
          </button>
          <FormMessage state={dropState} />
        </form>
      )}
    </div>
  );
}

export function RemoveSlackWorkspaceForm({
  workspaceId,
  name,
}: {
  workspaceId: string;
  name: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    removeSlackWorkspace,
    {},
  );
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="workspaceId" value={workspaceId} />
      <ConfirmButton
        question={`Stop keeping groups in ${name}?`}
        disabled={pending}
        label={`Remove ${name}`}
      >
        Remove
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/** The zone a person's hours are read in on the load page. */
export function PersonZoneForm({
  zones,
  current,
  fallback,
}: {
  zones: string[];
  current: string | null;
  /** The team's zone, used while they have not picked one. */
  fallback: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    savePersonZone,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-3">
      <label className="block">
        <span className="label">Your time zone</span>
        <ZoneSelect zones={zones} value={current ?? fallback} />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Escalation policies.

export function NewPolicyForm() {
  const [state, action, pending] = useFormAction<ActionState>(newPolicy, {});
  return (
    <form onSubmit={action} className="space-y-3">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          placeholder="Production"
          required
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Add policy
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

interface TargetRef {
  kind: "user" | "schedule";
  id: string;
}

interface LevelDraft {
  key: number;
  delayMinutes: number;
  targets: TargetRef[];
}

function minutesLabel(n: number): string {
  return n === 60 ? "1 hour" : n === 1 ? "1 minute" : `${n} minutes`;
}

export function PolicyForm({
  policy,
  levels,
  people,
  schedules,
  delays,
  maxLevels,
  maxRepeat,
}: {
  policy: { id: string; name: string; repeat: number };
  levels: Array<{ delayMinutes: number; targets: TargetRef[] }>;
  people: Person[];
  schedules: Named[];
  delays: readonly number[];
  maxLevels: number;
  maxRepeat: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    savePolicyLevels,
    {},
  );
  const known = (t: TargetRef) =>
    t.kind === "user"
      ? people.some((p) => p.userId === t.id)
      : schedules.some((s) => s.id === t.id);
  const [draft, setDraft] = useState<LevelDraft[]>(() =>
    (levels.length > 0
      ? levels
      : [{ delayMinutes: 15, targets: [] as TargetRef[] }]
    ).map((l, key) => ({ ...l, key, targets: l.targets.filter(known) })),
  );
  const [nextKey, setNextKey] = useState(draft.length);
  const nameOf = (t: TargetRef) =>
    t.kind === "user"
      ? (people.find((p) => p.userId === t.id)?.name ?? "Someone")
      : `${schedules.find((s) => s.id === t.id)?.name ?? "A schedule"}, whoever is on call`;
  const change = (key: number, f: (l: LevelDraft) => LevelDraft) =>
    setDraft((d) => d.map((l) => (l.key === key ? f(l) : l)));
  const payload = JSON.stringify(
    draft.map((l) => ({ delayMinutes: l.delayMinutes, targets: l.targets })),
  );
  const [repeat, setRepeat] = useState(String(policy.repeat));
  // Levels are kept here until Save; say so once they differ from the saved.
  const saved = JSON.stringify(
    levels.map((l) => ({
      delayMinutes: l.delayMinutes,
      targets: l.targets.filter(known),
    })),
  );
  const unsaved = payload !== saved || repeat !== String(policy.repeat);
  return (
    <form onSubmit={action} className="space-y-5">
      <input type="hidden" name="policyId" value={policy.id} />
      <input type="hidden" name="levels" value={payload} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          defaultValue={policy.name}
          required
        />
      </label>
      <ol className="space-y-4">
        {draft.map((level, i) => {
          const taken = new Set(level.targets.map((t) => `${t.kind}:${t.id}`));
          return (
            <li key={level.key} className="sheet-inset space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[15px] font-medium">Level {i + 1}</h3>
                {draft.length > 1 && (
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() =>
                      setDraft((d) => d.filter((l) => l.key !== level.key))
                    }
                  >
                    Remove level {i + 1}
                  </button>
                )}
              </div>
              {level.targets.length === 0 ? (
                <p className="text-muted text-[14.5px]">Nobody yet.</p>
              ) : (
                <ul className="space-y-1.5">
                  {level.targets.map((t) => (
                    <li
                      key={`${t.kind}:${t.id}`}
                      className="flex flex-wrap items-center gap-2 text-[14.5px]"
                    >
                      <span className="min-w-0 break-words">{nameOf(t)}</span>
                      <button
                        type="button"
                        className="btn-ghost btn-sm ml-auto"
                        aria-label={`Take ${nameOf(t)} off level ${i + 1}`}
                        onClick={() =>
                          change(level.key, (l) => ({
                            ...l,
                            targets: l.targets.filter(
                              (x) => !(x.kind === t.kind && x.id === t.id),
                            ),
                          }))
                        }
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <select
                className="field"
                aria-label={`Add to level ${i + 1}`}
                value=""
                onChange={(e) => {
                  const [kind, id] = e.target.value.split(":") as [
                    TargetRef["kind"],
                    string,
                  ];
                  if (!id) return;
                  change(level.key, (l) => ({
                    ...l,
                    targets: [...l.targets, { kind, id }],
                  }));
                }}
              >
                <option value="">Add someone or a schedule</option>
                {schedules.length > 0 && (
                  <optgroup label="Schedules">
                    {schedules
                      .filter((s) => !taken.has(`schedule:${s.id}`))
                      .map((s) => (
                        <option key={s.id} value={`schedule:${s.id}`}>
                          {s.name}
                        </option>
                      ))}
                  </optgroup>
                )}
                <optgroup label="People">
                  {people
                    .filter((p) => !taken.has(`user:${p.userId}`))
                    .map((p) => (
                      <option key={p.userId} value={`user:${p.userId}`}>
                        {p.name}
                      </option>
                    ))}
                </optgroup>
              </select>
              <label
                className={
                  i === draft.length - 1 && repeat === "0" ? "hidden" : "block"
                }
              >
                <span className="label">If nobody acknowledges, wait</span>
                <select
                  className="field"
                  value={level.delayMinutes}
                  onChange={(e) =>
                    change(level.key, (l) => ({
                      ...l,
                      delayMinutes: Number(e.target.value),
                    }))
                  }
                >
                  {delays.map((n) => (
                    <option key={n} value={n}>
                      {minutesLabel(n)}
                    </option>
                  ))}
                </select>
              </label>
            </li>
          );
        })}
      </ol>
      {draft.length < maxLevels && (
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() => {
            setDraft((d) => [
              ...d,
              { key: nextKey, delayMinutes: 15, targets: [] },
            ]);
            setNextKey((k) => k + 1);
          }}
        >
          Add level
        </button>
      )}
      <label className="block">
        <span className="label">After the last level</span>
        <select
          name="repeat"
          className="field"
          value={repeat}
          onChange={(e) => setRepeat(e.target.value)}
        >
          <option value="0">Stop</option>
          {Array.from({ length: maxRepeat }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              Start again from level 1, {n === 1 ? "once" : `${n} times`}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        {unsaved && !pending && !state.error ? (
          <p className="text-muted text-[13.5px]">Not saved yet.</p>
        ) : (
          <FormMessage state={state} />
        )}
      </div>
    </form>
  );
}

export function RemovePolicyForm({ policyId }: { policyId: string }) {
  const [state, action, pending] = useFormAction<ActionState>(removePolicy, {});
  const id = `remove-${policyId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="policyId" value={policyId} />
      <ConfirmButton
        form={id}
        question="Pages and sources that use it page nobody."
        yes="Remove policy"
        disabled={pending}
      >
        Remove policy
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/** Which policy pages people for a page's alerts. */
export function PagePolicyForm({
  pageId,
  policies,
  current,
}: {
  pageId: string;
  policies: Named[];
  current: string | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    savePagePolicy,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="pageId" value={pageId} />
      {policies.length === 0 && (
        <p className="text-muted text-[14.5px]">
          No policies yet.{" "}
          <Link href="/app/on-call/escalation" className="link">
            Add one
          </Link>
        </p>
      )}
      <label className={policies.length === 0 ? "hidden" : "block"}>
        <span className="label">Escalation policy</span>
        <select name="policyId" className="field" defaultValue={current ?? ""}>
          <option value="">None</option>
          {policies.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

const ACK_LABELS: Record<number, string> = {
  0: "Until resolved",
  30: "30 minutes",
  60: "1 hour",
  240: "4 hours",
  480: "8 hours",
  1440: "24 hours",
};

/** How long an acknowledgement lasts before a still-open alert pages again. */
export function PageAckForm({
  pageId,
  current,
}: {
  pageId: string;
  current: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(savePageAcks, {});
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="pageId" value={pageId} />
      <label className="block">
        <span className="label">An acknowledgement lasts</span>
        <select
          name="ackTimeoutMinutes"
          className="field"
          defaultValue={String(current)}
        >
          {Object.entries(ACK_LABELS).map(([m, label]) => (
            <option key={m} value={m}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The person's own.

type WayKind = "pushover" | "ntfy" | "telegram";

const WAY_NAMES: Record<WayKind, string> = {
  pushover: "Pushover",
  ntfy: "ntfy",
  telegram: "Telegram",
};

export function AddWayForm() {
  const [adds, setAdds] = useState(0);
  const [kind, setKind] = useState<WayKind | null>(null);
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addWay(prev, formData);
      if (result.ok) {
        setAdds((n) => n + 1);
        setKind(null);
      }
      return result;
    },
    {},
  );
  return (
    <form key={adds} onSubmit={action} className="space-y-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Add a way">
        {(Object.keys(WAY_NAMES) as WayKind[]).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kind === k}
            onClick={() => setKind(kind === k ? null : k)}
            className={`btn-sm ${kind === k ? "btn-primary" : "btn-secondary"}`}
          >
            {kind === k ? WAY_NAMES[k] : `+ ${WAY_NAMES[k]}`}
          </button>
        ))}
      </div>
      {kind && (
        <div className="space-y-2">
          <input type="hidden" name="kind" value={kind} />
          {kind === "pushover" && (
            <>
              <label className="block">
                <span className="label">Application token</span>
                <input
                  name="secret"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className="field"
                  placeholder="azGDORePK8gMaC0QOYAMyEEuzJnyUi"
                />
              </label>
              <label className="block">
                <span className="label">User key</span>
                <input
                  name="target"
                  autoComplete="off"
                  spellCheck={false}
                  className="field"
                  placeholder="uQiRzpo4DXghDmr9QzzfQu27cmVRsG"
                />
              </label>
              <label className="flex items-center gap-2 text-[13.5px]">
                <input
                  type="checkbox"
                  name="emergency"
                  defaultChecked
                  className="size-4 accent-[var(--brand)]"
                />
                Repeat until acknowledged
              </label>
            </>
          )}
          {kind === "ntfy" && (
            <>
              <label className="block">
                <span className="label">ntfy topic URL</span>
                <input
                  name="target"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  className="field"
                  placeholder="https://ntfy.sh/your-topic"
                />
              </label>
              <label className="block">
                <span className="label">Access token</span>
                <input
                  name="secret"
                  type="password"
                  autoComplete="off"
                  className="field"
                  placeholder="optional"
                />
              </label>
            </>
          )}
          {kind === "telegram" && (
            <>
              <label className="block">
                <span className="label">Bot token</span>
                <input
                  name="secret"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className="field"
                  placeholder="110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
                />
              </label>
              <label className="block">
                <span className="label">Chat ID</span>
                <input
                  name="target"
                  autoComplete="off"
                  spellCheck={false}
                  className="field"
                  placeholder="123456789"
                />
              </label>
            </>
          )}
          <label className="block">
            <span className="label">Label</span>
            <input
              name="label"
              className="field"
              maxLength={80}
              placeholder="optional, such as Phone"
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={pending}
            >
              Add
            </button>
            <FormMessage state={state} />
          </div>
        </div>
      )}
      {!kind && <FormMessage state={state} />}
    </form>
  );
}

export function WayRow({
  way,
  removable = true,
  testable = true,
}: {
  way: Named;
  /** The account's address is always a way. */
  removable?: boolean;
  /** Tests need on-call, with its escalation. */
  testable?: boolean;
}) {
  const [tested, test, testing] = useFormAction<ActionState>(testWay, {});
  const [removed, remove, removing] = useFormAction<ActionState>(removeWay, {});
  const id = `remove-way-${way.id}`;
  return (
    <li className="space-y-1 px-4 py-3 lg:px-5">
      <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
        <span className="min-w-0 break-words">{way.name}</span>
        <span className="ml-auto flex flex-wrap gap-2">
          {testable && (
            <form onSubmit={test}>
              <input type="hidden" name="methodId" value={way.id} />
              <button
                type="submit"
                className="btn-secondary btn-sm"
                disabled={testing}
                aria-label={`Send a test to ${way.name}`}
              >
                Send a test
              </button>
            </form>
          )}
          {removable && (
            <form onSubmit={remove} id={id}>
              <input type="hidden" name="methodId" value={way.id} />
              <ConfirmButton
                form={id}
                question="Rules that use it are removed too."
                yes="Remove"
                disabled={removing}
                label={`Remove ${way.name}`}
              >
                Remove
              </ConfirmButton>
            </form>
          )}
        </span>
      </div>
      <FormMessage state={tested.error || tested.ok ? tested : removed} />
    </li>
  );
}

interface RuleDraft {
  key: number;
  method: string;
  delayMinutes: number;
}

export function RulesForm({
  ways,
  rules,
  delays,
  maxRules,
}: {
  ways: Named[];
  rules: Array<{ method: string; delayMinutes: number }>;
  delays: readonly number[];
  maxRules: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveRules, {});
  const [draft, setDraft] = useState<RuleDraft[]>(() =>
    rules.map((r, key) => ({ ...r, key })),
  );
  const [nextKey, setNextKey] = useState(rules.length);
  // A way removed since is gone from the rules too, as it is on the server.
  const shown = draft.filter((r) => ways.some((w) => w.id === r.method));
  return (
    <form onSubmit={action} className="space-y-3">
      {shown.length === 0 ? (
        <p className="text-muted text-[14.5px]">
          None: an email to your account address at once.
        </p>
      ) : (
        <ul className="space-y-2">
          {shown.map((r, i) => (
            <li key={r.key} className="flex flex-wrap items-center gap-2">
              <select
                name="method"
                className="field min-w-0 basis-full sm:flex-1 sm:basis-auto"
                aria-label="Way"
                defaultValue={r.method}
              >
                {ways.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
              <select
                name="delay"
                className="field w-auto"
                aria-label="When"
                defaultValue={String(r.delayMinutes)}
              >
                {delays.map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? "At once" : `After ${minutesLabel(n)}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-ghost btn-sm"
                aria-label={`Remove rule ${i + 1}`}
                onClick={() =>
                  setDraft((d) => d.filter((x) => x.key !== r.key))
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {shown.length < maxRules && (
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => {
              setDraft((d) => [
                ...d,
                {
                  key: nextKey,
                  method: ways[0]?.id ?? "account",
                  delayMinutes: shown.length === 0 ? 0 : 5,
                },
              ]);
              setNextKey((k) => k + 1);
            }}
          >
            Add rule
          </button>
        )}
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function CalendarLink({ url }: { url: string | null }) {
  const [state, action, pending] = useFormAction<ActionState>(
    newCalendarLink,
    {},
  );
  const id = "new-calendar-link";
  if (url === null)
    return (
      <form onSubmit={action} className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          className="btn-secondary btn-sm"
          disabled={pending}
        >
          Make a link
        </button>
        <FormMessage state={state} />
      </form>
    );
  return (
    <div className="space-y-3">
      <p className="bg-bg-sunken rounded px-2 py-1.5 font-mono text-[13px] break-all">
        {url}
      </p>
      <form
        onSubmit={action}
        id={id}
        className="flex flex-wrap items-center gap-2"
      >
        <CopyButton text={url} />
        <ConfirmButton
          form={id}
          question="Calendars with the old link stop updating."
          yes="Make a new link"
          tone="primary"
          className="btn-ghost btn-sm"
          disabled={pending}
        >
          New link
        </ConfirmButton>
        <FormMessage state={state} />
      </form>
    </div>
  );
}

/** A rotation as one line, with its form behind Edit. A row of a list on a sheet. */
export function RotationRow({
  scheduleId,
  zone,
  people,
  layer,
  summary,
  start,
  manager,
}: {
  scheduleId: string;
  zone: string;
  people: Person[];
  layer: LayerFields;
  summary: string;
  start: string;
  manager: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const menu: MenuItem[] = manager
    ? [
        {
          label: editing ? "Close" : "Edit",
          onSelect: () => setEditing((e) => !e),
        },
        { separator: true },
        {
          label: "Remove rotation",
          action: deleteLayerFromMenu,
          fields: { scheduleId, layerId: layer.id },
          confirm: "Its turns are gone from the schedule.",
          danger: true,
        },
      ]
    : [];
  return (
    <ContextRow
      as="li"
      items={menu}
      label={`More for ${layer.name}`}
      // With its form out the row is a form, which stays white.
      className={`px-4 py-3 lg:px-5 ${editing ? "" : "sheet-row"}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-medium break-words">{layer.name}</p>
          <p className="text-muted mt-0.5 text-[13.5px] break-words">
            {summary}
          </p>
        </div>
        {manager && (
          <span className="flex items-center gap-1">
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-expanded={editing}
              onClick={() => setEditing((e) => !e)}
            >
              {editing ? "Close" : "Edit"}
            </button>
            <RowMenuButton />
          </span>
        )}
      </div>
      {editing && (
        <div className="mt-4 space-y-4">
          <LayerForm
            scheduleId={scheduleId}
            zone={zone}
            people={people}
            layer={layer}
            start={start}
          />
          <RemoveLayerForm scheduleId={scheduleId} layerId={layer.id} />
        </div>
      )}
    </ContextRow>
  );
}

/** "Add a rotation", which opens the form for a new one. */
export function AddRotation({
  scheduleId,
  zone,
  people,
  start,
  first,
}: {
  scheduleId: string;
  zone: string;
  people: Person[];
  start: string;
  /** The schedule has none yet: the form is open from the start. */
  first: boolean;
}) {
  const [open, setOpen] = useState(first);
  if (!open)
    return (
      <button
        type="button"
        className="btn-secondary btn-sm"
        onClick={() => setOpen(true)}
      >
        Add a rotation
      </button>
    );
  return (
    <div className="space-y-3">
      <h3 className="text-[15px] font-medium">Add a rotation</h3>
      <LayerForm
        scheduleId={scheduleId}
        zone={zone}
        people={people}
        start={start}
        onSaved={() => setOpen(false)}
      />
      {!first && (
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => setOpen(false)}
        >
          Cancel
        </button>
      )}
    </div>
  );
}
