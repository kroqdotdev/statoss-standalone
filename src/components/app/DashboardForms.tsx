"use client";

import {
  createContext,
  useContext,
  useId,
  useState,
  useTransition,
  type FormEvent,
  type ReactNode,
} from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addWidget,
  deleteDashboard,
  deleteWidget,
  moveWidget,
  newDashboard,
  renameDashboard,
  saveWidget,
} from "@/app/app/dashboards/dashboard-actions";
import type { WidgetQuery } from "@/lib/widgets";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * The forms of a team's dashboards: a new one,
 * its name, its removal, and each widget added, changed, moved and
 * removed. The choices come from the page, since the widget engine is
 * server-only.
 */

interface Choice {
  value: string;
  label: string;
}

interface Named {
  key: string;
  label: string;
}

/** One of the team's apps, with its schema's levels, categories and fields. */
export interface AppOption {
  id: string;
  name: string;
  levels: Array<Named & { severity: number }>;
  categories: Named[];
  fields: Named[];
}

export interface WidgetChoices {
  dashboardId: string;
  apps: AppOption[];
  /** The apps the filter bar chooses, which a widget naming none reads. */
  chosen: string[];
  kinds: Choice[];
  measures: Choice[];
  groupBys: Choice[];
  /** What log lines group by; offered when the measure is log lines. */
  logGroupBys: Choice[];
  titleMax: number;
  bodyMax: number;
  fieldsMax: number;
}

export interface WidgetValues {
  kind: string;
  title: string;
  width: string;
  body: string;
  query: WidgetQuery;
}

const Choices = createContext<WidgetChoices | null>(null);

/** Hands the dashboard's choices to every widget's form once. */
export function WidgetChoicesProvider({
  value,
  children,
}: {
  value: WidgetChoices;
  children: ReactNode;
}) {
  return <Choices.Provider value={value}>{children}</Choices.Provider>;
}

function useChoices(): WidgetChoices {
  const c = useContext(Choices);
  if (!c) throw new Error("WidgetChoicesProvider is missing");
  return c;
}

/** Sends a form to an action, keeping the answer for the form that sent it. */
function useSend(
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>,
) {
  const [state, setState] = useState<ActionState>({});
  const [pending, start] = useTransition();
  const submit = (
    e: FormEvent<HTMLFormElement>,
    done?: (form: HTMLFormElement) => void,
  ) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    start(async () => {
      const result = await action({}, data);
      start(() => {
        setState(result);
        if (result.ok) done?.(form);
      });
    });
  };
  return { state, setState, submit, pending };
}

export function NewDashboardForm({ max }: { max: number }) {
  const [state, action, pending] = useFormAction<ActionState>(newDashboard, {});
  return (
    <form onSubmit={action} className="space-y-5">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={max}
          placeholder="Checkout"
          required
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary" disabled={pending}>
          Create dashboard
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RenameDashboardForm({
  dashboardId,
  name,
  max,
}: {
  dashboardId: string;
  name: string;
  max: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    renameDashboard,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-3">
      <input type="hidden" name="dashboardId" value={dashboardId} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={max}
          defaultValue={name}
          required
        />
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

export function RemoveDashboardForm({ dashboardId }: { dashboardId: string }) {
  const [state, action, pending] = useFormAction<ActionState>(
    deleteDashboard,
    {},
  );
  const id = `remove-dashboard-${dashboardId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="dashboardId" value={dashboardId} />
      <ConfirmButton
        form={id}
        question="Remove this dashboard?"
        disabled={pending}
      >
        Remove dashboard
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/** One entry per key across lists, keeping the first label. */
function union<T extends Named>(lists: T[][]): T[] {
  const out = new Map<string, T>();
  for (const list of lists)
    for (const x of list) if (!out.has(x.key)) out.set(x.key, x);
  return [...out.values()];
}

/** The options, and any picked values they no longer hold. */
function withPicked(options: Named[], picked: string[]): Named[] {
  return [
    ...options,
    ...picked
      .filter((k) => !options.some((o) => o.key === k))
      .map((k) => ({ key: k, label: k })),
  ];
}

function Ticks({
  legend,
  name,
  options,
  picked,
  hint,
}: {
  legend: string;
  name: string;
  options: Named[];
  picked: string[];
  hint?: string;
}) {
  return (
    <fieldset className="min-w-0 sm:col-span-2">
      <legend className="label">{legend}</legend>
      {options.length === 0 ? (
        <p className="text-muted text-[13.5px]">None.</p>
      ) : (
        <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
          {options.map((o) => (
            <label
              key={o.key}
              className="flex min-w-0 items-center gap-2 text-[14px]"
            >
              <input
                type="checkbox"
                name={name}
                value={o.key}
                defaultChecked={picked.includes(o.key)}
                className="size-4 shrink-0 accent-[var(--brand)]"
              />
              <span className="break-all">{o.label}</span>
            </label>
          ))}
        </div>
      )}
      {hint && <span className="hint">{hint}</span>}
    </fieldset>
  );
}

function Select({
  label,
  name,
  options,
  value,
  defaultValue,
  onChange,
  className = "",
}: {
  label: string;
  name: string;
  options: Choice[];
  value?: string;
  defaultValue?: string;
  onChange?: (v: string) => void;
  className?: string;
}) {
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className="label">{label}</span>
      <select
        name={name}
        className="field"
        value={value}
        defaultValue={defaultValue}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const WIDTHS: Choice[] = [
  { value: "half", label: "Half" },
  { value: "full", label: "Full" },
];

/** A widget's settings: what it shows, of which events, and how wide. */
function WidgetForm({
  widgetId,
  values,
  onDone,
  submit,
}: {
  widgetId?: string;
  values: WidgetValues;
  onDone: () => void;
  submit: string;
}) {
  const c = useChoices();
  const q = values.query;
  const {
    state,
    submit: send,
    pending,
  } = useSend(widgetId ? saveWidget : addWidget);
  const [kind, setKind] = useState(values.kind);
  const [measure, setMeasure] = useState<string>(q.measure);
  const [groupBy, setGroupBy] = useState(q.groupBy);
  // Log lines and log streams take a search instead of the events' filters.
  const stream = kind === "stream";
  const logs = stream || measure === "logs";
  const groupChoices = logs ? c.logGroupBys : c.groupBys;
  const shownGroup = groupChoices.some((g) => g.value === groupBy)
    ? groupBy
    : (groupChoices[0]?.value ?? "none");
  const [apps, setApps] = useState<string[]>(q.apps);
  const [rows, setRows] = useState(Math.max(1, q.fields.length));
  const uid = useId();
  const ids = apps.length > 0 ? apps : c.chosen;
  const pool = c.apps.filter((a) => ids.includes(a.id));
  const levels = withPicked(
    union(pool.map((a) => a.levels)).sort((x, y) => y.severity - x.severity),
    q.levels,
  );
  const categories = withPicked(
    union(pool.map((a) => a.categories)),
    q.categories,
  );
  const fields = withPicked(union(pool.map((a) => a.fields)), [
    ...q.fields.map((f) => f.key),
    ...(q.field ? [q.field] : []),
  ]);
  const fieldChoices = fields.map((f) => ({
    value: f.key,
    label: f.label === f.key ? f.key : `${f.label} (${f.key})`,
  }));
  return (
    <form
      onSubmit={(e) =>
        send(e, (form) => {
          if (!widgetId) form.reset();
          onDone();
        })
      }
      className="grid gap-4 sm:grid-cols-2"
    >
      <input type="hidden" name="dashboardId" value={c.dashboardId} />
      {widgetId && <input type="hidden" name="widgetId" value={widgetId} />}
      <Select
        label="Kind"
        name="kind"
        options={c.kinds}
        value={kind}
        onChange={setKind}
      />
      <label className="block min-w-0">
        <span className="label">Title</span>
        <input
          name="title"
          className="field"
          maxLength={c.titleMax}
          defaultValue={values.title}
          placeholder={kind === "text" ? "Notes" : "From its query"}
        />
      </label>
      {kind === "text" ? (
        <label className="block min-w-0 sm:col-span-2">
          <span className="label">Text</span>
          <textarea
            name="body"
            rows={4}
            className="field"
            maxLength={c.bodyMax}
            defaultValue={values.body}
            required
          />
        </label>
      ) : (
        <>
          {!stream && (
            <Select
              label="Measure"
              name="measure"
              options={c.measures}
              value={measure}
              onChange={setMeasure}
            />
          )}
          {kind !== "number" && !stream && (
            <Select
              label="Group by"
              name="groupBy"
              options={groupChoices}
              value={shownGroup}
              onChange={(v) => setGroupBy(v as WidgetQuery["groupBy"])}
            />
          )}
          {kind !== "number" && !stream && shownGroup === "field" && !logs && (
            <Select
              label="Field to group by"
              name="field"
              options={fieldChoices}
              defaultValue={q.field ?? fieldChoices[0]?.value}
            />
          )}
          {kind !== "number" && !stream && shownGroup === "field" && logs && (
            <label className="block min-w-0">
              <span className="label">Attribute</span>
              <input
                name="field"
                className="field font-mono text-[13.5px]"
                maxLength={128}
                defaultValue={q.measure === "logs" ? (q.field ?? "") : ""}
                placeholder="http.status_code"
                required
              />
            </label>
          )}
          {logs && (
            <label className="block min-w-0 sm:col-span-2">
              <span className="label">Search</span>
              <input
                name="search"
                className="field font-mono text-[13.5px]"
                maxLength={2000}
                defaultValue={q.search}
                placeholder="level:error service:checkout"
                spellCheck={false}
                autoComplete="off"
              />
              <span className="hint">As in Logs. Empty for every line.</span>
            </label>
          )}
          <fieldset className="min-w-0 sm:col-span-2">
            <legend className="label">Apps</legend>
            <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
              {c.apps.map((a) => (
                <label
                  key={a.id}
                  className="flex min-w-0 items-center gap-2 text-[14px]"
                >
                  <input
                    type="checkbox"
                    name="app"
                    value={a.id}
                    checked={apps.includes(a.id)}
                    onChange={(e) =>
                      setApps(
                        e.target.checked
                          ? [...apps, a.id]
                          : apps.filter((x) => x !== a.id),
                      )
                    }
                    className="size-4 shrink-0 accent-[var(--brand)]"
                  />
                  <span className="break-all">{a.name}</span>
                </label>
              ))}
            </div>
            <span className="hint">None for the apps chosen above.</span>
          </fieldset>
          {!logs && (
            <EventFilters
              q={q}
              uid={uid}
              rows={rows}
              setRows={setRows}
              levels={levels}
              categories={categories}
              fields={fields}
              fieldChoices={fieldChoices}
              fieldsMax={c.fieldsMax}
            />
          )}
        </>
      )}
      <Select
        label="Width"
        name="width"
        options={WIDTHS}
        defaultValue={values.width}
      />
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          {submit}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** What events a widget counts: their levels, categories, fields and words. */
function EventFilters({
  q,
  uid,
  rows,
  setRows,
  levels,
  categories,
  fields,
  fieldChoices,
  fieldsMax,
}: {
  q: WidgetQuery;
  uid: string;
  rows: number;
  setRows: (n: number) => void;
  levels: Named[];
  categories: Named[];
  fields: Named[];
  fieldChoices: Choice[];
  fieldsMax: number;
}) {
  return (
    <>
      <Ticks
        legend="Levels"
        name="level"
        options={levels}
        picked={q.levels}
        hint="None for every level."
      />
      {categories.length > 0 && (
        <Ticks
          legend="Categories"
          name="category"
          options={categories}
          picked={q.categories}
          hint="None for every category."
        />
      )}
      {fields.length > 0 && (
        <fieldset className="min-w-0 space-y-2 sm:col-span-2">
          <legend className="label">Fields</legend>
          {Array.from({ length: rows }, (_, i) => (
            <div key={i} className="flex flex-wrap gap-2">
              <label className="sr-only" htmlFor={`${uid}-fk-${i}`}>
                Field {i + 1}
              </label>
              <select
                id={`${uid}-fk-${i}`}
                name="fieldKey"
                className="field w-auto max-w-full min-w-0 flex-1"
                defaultValue={q.fields[i]?.key ?? ""}
              >
                <option value="">Any field</option>
                {fieldChoices.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
              <label className="sr-only" htmlFor={`${uid}-fv-${i}`}>
                Value {i + 1}
              </label>
              <input
                id={`${uid}-fv-${i}`}
                name="fieldValue"
                className="field min-w-0 flex-1"
                maxLength={200}
                defaultValue={q.fields[i]?.value ?? ""}
                placeholder="is"
              />
            </div>
          ))}
          {rows < fieldsMax && (
            <button
              type="button"
              className="btn-text"
              onClick={() => setRows(rows + 1)}
            >
              Another field
            </button>
          )}
        </fieldset>
      )}
      <label className="block min-w-0 sm:col-span-2">
        <span className="label">Search</span>
        <input
          name="search"
          className="field font-mono text-[13.5px]"
          maxLength={2000}
          // An older widget's words, kept as the one phrase they were.
          defaultValue={
            q.search || (/\s/.test(q.text) ? `"${q.text}"` : q.text)
          }
          placeholder="level:error timeout"
          spellCheck={false}
          autoComplete="off"
        />
        <span className="hint">As in Events. Empty for every event.</span>
      </label>
    </>
  );
}

const NEW_WIDGET: WidgetValues = {
  kind: "bar",
  title: "",
  width: "half",
  body: "",
  query: {
    apps: [],
    measure: "events",
    groupBy: "level",
    field: null,
    levels: [],
    categories: [],
    fields: [],
    text: "",
    search: "",
  },
};

/** "Add a widget", and its form under it once pressed. */
export function AddWidget() {
  const [open, setOpen] = useState(false);
  // Each opening starts a fresh form.
  const [round, setRound] = useState(0);
  return (
    <div>
      <button
        type="button"
        className="btn-secondary btn-sm"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setRound(round + 1);
        }}
      >
        Add a widget
      </button>
      {open && (
        <div className="sheet-inset mt-3 max-w-[48rem] p-4">
          <WidgetForm
            key={round}
            values={NEW_WIDGET}
            submit="Add widget"
            onDone={() => setOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

/** A widget's Edit, Move up, Move down and Remove. */
export function WidgetControls({
  widgetId,
  values,
  first,
  last,
}: {
  widgetId: string;
  values: WidgetValues;
  first: boolean;
  last: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const move = useSend(moveWidget);
  const remove = useSend(deleteWidget);
  const error = move.state.error ? move.state : remove.state;
  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button
          type="button"
          className="btn-text"
          aria-expanded={editing}
          onClick={() => setEditing(!editing)}
        >
          Edit
        </button>
        <form className="flex" onSubmit={(e) => move.submit(e)}>
          <input type="hidden" name="widgetId" value={widgetId} />
          <input type="hidden" name="direction" value="up" />
          <button
            type="submit"
            className="btn-text"
            disabled={first || move.pending}
          >
            Move up
          </button>
        </form>
        <form className="flex" onSubmit={(e) => move.submit(e)}>
          <input type="hidden" name="widgetId" value={widgetId} />
          <input type="hidden" name="direction" value="down" />
          <button
            type="submit"
            className="btn-text"
            disabled={last || move.pending}
          >
            Move down
          </button>
        </form>
        <form className="flex" onSubmit={(e) => remove.submit(e)}>
          <input type="hidden" name="widgetId" value={widgetId} />
          <ConfirmButton
            question="Remove this widget?"
            className="btn-text"
            disabled={remove.pending}
          >
            Remove
          </ConfirmButton>
        </form>
      </div>
      {error.error && (
        <div className="mt-2">
          <FormMessage state={error} />
        </div>
      )}
      {editing && (
        <div className="sheet-inset mt-3 p-4">
          <WidgetForm
            widgetId={widgetId}
            values={values}
            submit="Save"
            onDone={() => setEditing(false)}
          />
        </div>
      )}
    </div>
  );
}
