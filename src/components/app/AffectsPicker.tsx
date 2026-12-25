"use client";

import { useState } from "react";
import { IMPACT_LABELS, IMPACTS } from "@/lib/incidents";
import type { IncidentImpact } from "@/lib/state";

/** What a monitor's row says while the incident is open. */
const ROW_STATES: Array<[IncidentImpact, string]> = [
  ["degraded", "Degraded"],
  ["partial", "Partial outage"],
  ["major", "Major outage"],
  ["none", "No change"],
];

/**
 * The monitors an incident or a window covers. For an incident each ticked
 * monitor gets the state its row shows while it is open; its checks still
 * win when they say worse. Sends `monitorIds`, and `state:<id>` per ticked
 * monitor when states are asked for.
 */
export function AffectsPicker({
  monitors,
  checked,
  onToggle,
  states,
  onState,
  fallback = "partial",
  hint,
}: {
  monitors: Array<{ id: string; name: string }>;
  checked: string[];
  onToggle: (id: string, on: boolean) => void;
  /** For an incident: each ticked monitor's row state. Left out, none is asked. */
  states?: Record<string, string>;
  onState?: (id: string, state: string) => void;
  /** The state a ticked monitor shows before one is picked for it. */
  fallback?: string;
  hint: string;
}) {
  if (monitors.length === 0) return null;
  return (
    // A fieldset is as wide as its widest line unless told otherwise, and a
    // long monitor name would push past the card.
    <fieldset className="min-w-0">
      <legend className="label">Affects</legend>
      <ul className="space-y-1.5 pointer-coarse:space-y-0">
        {monitors.map((m) => {
          const on = checked.includes(m.id);
          return (
            <li
              key={m.id}
              className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1 pointer-coarse:min-h-11"
            >
              <label className="flex min-w-0 items-center gap-2 text-[14.5px]">
                <input
                  type="checkbox"
                  name="monitorIds"
                  value={m.id}
                  checked={on}
                  onChange={(e) => onToggle(m.id, e.target.checked)}
                  className="size-4 shrink-0 accent-[var(--brand)]"
                />
                <span className="truncate">{m.name}</span>
              </label>
              {on && states && onState && (
                <select
                  name={`state:${m.id}`}
                  aria-label={`State of ${m.name}`}
                  value={states[m.id] ?? fallback}
                  onChange={(e) => onState(m.id, e.target.value)}
                  className="field w-auto py-1.5 text-[13.5px]"
                >
                  {ROW_STATES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </li>
          );
        })}
      </ul>
      <span className="hint">{hint}</span>
    </fieldset>
  );
}

/**
 * An incident's impact and the monitors it covers, for the edit form: the
 * impact is asked for only while no ticked row has a state of its own,
 * since with one the page takes the worst of the rows.
 */
export function IncidentAffects({
  monitors,
  initial,
  impact,
}: {
  monitors: Array<{ id: string; name: string }>;
  /** The monitors named now, each with its row's state. */
  initial: Array<{ id: string; impact: string }>;
  impact: IncidentImpact;
}) {
  const [checked, setChecked] = useState(initial.map((m) => m.id));
  const [states, setStates] = useState<Record<string, string>>(
    Object.fromEntries(initial.map((m) => [m.id, m.impact])),
  );
  const [own, setOwn] = useState<string>(impact);
  const rowsStated = checked.some((id) => (states[id] ?? own) !== "none");
  return (
    <>
      <label className={rowsStated ? "hidden" : "block"}>
        <span className="label">Impact</span>
        <select
          name="impact"
          className="field"
          value={own}
          onChange={(e) => setOwn(e.target.value)}
        >
          {IMPACTS.map((i) => (
            <option key={i} value={i}>
              {IMPACT_LABELS[i]}
            </option>
          ))}
        </select>
        <span className="hint">
          What the page headline says while it is open.
        </span>
      </label>
      <AffectsPicker
        monitors={monitors}
        checked={checked}
        onToggle={(id, on) => {
          setChecked((c) => (on ? [...c, id] : c.filter((x) => x !== id)));
          if (on) setStates((s) => ({ [id]: own, ...s }));
        }}
        states={states}
        onState={(id, state) => setStates((s) => ({ ...s, [id]: state }))}
        fallback={own}
        hint={
          checked.length > 0
            ? "Each row shows this state while the incident is open."
            : "None ticked means the whole page."
        }
      />
    </>
  );
}

/** The picker holding its own ticks and states, for a form that is not otherwise controlled. */
export function AffectsField({
  monitors,
  initial,
  withStates,
  hint,
}: {
  monitors: Array<{ id: string; name: string }>;
  /** The monitors named now, each with its row's state. */
  initial: Array<{ id: string; impact: string }>;
  withStates: boolean;
  hint: string;
}) {
  const [checked, setChecked] = useState(initial.map((m) => m.id));
  const [states, setStates] = useState<Record<string, string>>(
    Object.fromEntries(initial.map((m) => [m.id, m.impact])),
  );
  return (
    <AffectsPicker
      monitors={monitors}
      checked={checked}
      onToggle={(id, on) =>
        setChecked((c) => (on ? [...c, id] : c.filter((x) => x !== id)))
      }
      states={withStates ? states : undefined}
      onState={(id, state) => setStates((s) => ({ ...s, [id]: state }))}
      hint={hint}
    />
  );
}
