"use client";

import { useState, useTransition, type FormEvent, type ReactNode } from "react";
import type { ActionState } from "@/app/app/actions";
import { changeSchema, undoSchema } from "@/app/app/apps/schema-actions";
import { LocalTime } from "@/components/LocalTime";
import type {
  RuleMatch,
  RuleSubject,
  SchemaKind,
  SchemaVia,
} from "@/db/schema";
import type {
  CategoryView,
  Change,
  FieldType,
  FieldView,
  LevelView,
  Like,
  SchemaColor,
} from "@/lib/app-schema";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";

/**
 * The lists and forms of an app's levels, categories, fields and rules. Each control sends its change through the same
 * action as every other, applied at once; merges and removes ask first.
 * Values come from the page, since the schema module is server-only.
 */

/** What every list takes from the page: the app, who looks, and the choices. */
export interface SchemaContext {
  appId: string;
  manager: boolean;
  now: number;
  colors: Array<{ name: SchemaColor; value: string }>;
  ranges: Array<{
    like: Like;
    name: string;
    from: number;
    to: number;
    /** Where a level moved into the range starts. */
    start: number;
  }>;
  /** The team's people, by email, for a category's owner. */
  members: string[];
  keyMax: Record<SchemaKind, number>;
  labelMax: number;
  unitMax: number;
}

interface Choice {
  key: string;
  label: string;
}

/** Sends changes, keeping the answer for the row or form that sent them. */
function useSchemaAction(appId: string) {
  const [state, setState] = useState<ActionState>({});
  const [pending, start] = useTransition();
  const send = (changes: Change[], done?: () => void) =>
    start(async () => {
      const data = new FormData();
      data.set("appId", appId);
      data.set("changes", JSON.stringify(changes));
      const result = await changeSchema({}, data);
      start(() => {
        setState(result);
        if (result.ok) done?.();
      });
    });
  return { state, setState, send, pending };
}

const text = (data: FormData, name: string) =>
  String(data.get(name) ?? "").trim();

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The settings a form changed, against what the row had. */
function changed(
  next: Record<string, unknown>,
  had: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(next).filter(([k, v]) => v !== had[k]),
  );
}

function choiceName(c: Choice): string {
  return c.label === c.key ? c.key : `${c.label} (${c.key})`;
}

function Swatch({ value }: { value: string | null }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block size-3 shrink-0 rounded-[3px] ${value ? "" : "border-rule-strong border border-dashed"}`}
      style={value ? { background: value } : undefined}
    />
  );
}

function colorOf(ctx: SchemaContext, color: string): string | null {
  return ctx.colors.find((c) => c.name === color)?.value ?? null;
}

function Seen() {
  return <span className="chip bg-brand-tint text-brand">Seen</span>;
}

function Muted({ children }: { children: string }) {
  return <span className="chip bg-bg-sunken text-muted">{children}</span>;
}

/** "Last seen today 14:32." after the row's facts, or nothing for a row no event named. */
function LastSeen({ ts, now }: { ts: number | null; now: number }) {
  if (ts === null) return null;
  return (
    <>
      {" "}
      Last seen <LocalTime ts={ts} style="when" now={now} />.
    </>
  );
}

/** One row: its colour, its name and key, what it is, then its controls. */
function Row({
  swatch,
  label,
  itemKey,
  chips,
  facts,
  children,
}: {
  swatch?: string | null;
  label: string;
  itemKey: string;
  chips?: ReactNode;
  facts: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="flex items-start gap-3 px-4 py-3 lg:px-5">
      {swatch !== undefined && (
        <span className="flex h-[22px] items-center">
          <Swatch value={swatch} />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14.5px]">
          <span className="font-medium break-words">{label}</span>
          {label !== itemKey && (
            <code className="text-muted font-mono text-[12.5px] break-all">
              {itemKey}
            </code>
          )}
          {chips}
        </p>
        <p className="text-muted mt-0.5 text-[13px]">{facts}</p>
        {children}
      </div>
    </li>
  );
}

function Controls({ children }: { children: ReactNode }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
      {children}
    </div>
  );
}

function Toggle({
  open,
  onClick,
  children,
}: {
  open: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      className="btn-text"
      aria-expanded={open}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** A row's form, opened in it: paper set into the sheet, not a sheet of its own. */
function Panel({ children }: { children: ReactNode }) {
  return <div className="bg-surface-head mt-3 rounded-lg p-4">{children}</div>;
}

function ColorField({
  ctx,
  initial,
}: {
  ctx: SchemaContext;
  initial: SchemaColor;
}) {
  const [color, setColor] = useState<string>(initial);
  return (
    <label className="block">
      <span className="label">Colour</span>
      <span className="flex items-center gap-2">
        <select
          name="color"
          className="field"
          value={color}
          onChange={(e) => setColor(e.target.value)}
        >
          <option value="">Default</option>
          {ctx.colors.map((c) => (
            <option key={c.name} value={c.name}>
              {cap(c.name)}
            </option>
          ))}
        </select>
        <Swatch value={colorOf(ctx, color)} />
      </span>
    </label>
  );
}

function LabelField({
  ctx,
  initial,
  placeholder,
}: {
  ctx: SchemaContext;
  initial?: string;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="label">Label</span>
      <input
        name="label"
        className="field"
        maxLength={ctx.labelMax}
        defaultValue={initial}
        placeholder={placeholder}
      />
    </label>
  );
}

function KeyField({
  ctx,
  kind,
  placeholder,
}: {
  ctx: SchemaContext;
  kind: SchemaKind;
  placeholder: string;
}) {
  return (
    <label className="block">
      <span className="label">Key</span>
      <input
        name="key"
        className="field font-mono"
        maxLength={ctx.keyMax[kind]}
        placeholder={placeholder}
        required
      />
    </label>
  );
}

function Check({
  name,
  checked,
  children,
}: {
  name: string;
  checked?: boolean;
  children: string;
}) {
  return (
    <label className="flex items-center gap-2 text-[14.5px]">
      <input
        type="checkbox"
        name={name}
        defaultChecked={checked}
        className="size-4 accent-[var(--brand)]"
      />
      {children}
    </label>
  );
}

function SaveRow({
  pending,
  state,
  children = "Save",
  saved,
}: {
  pending: boolean;
  state: ActionState;
  children?: string;
  saved?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
      <button type="submit" className="btn-primary btn-sm" disabled={pending}>
        {children}
      </button>
      <FormMessage state={state} saved={saved} />
    </div>
  );
}

/** Keep, Edit, Merge into, Unmerge and Remove, as a row of one kind offers them. */
function RowControls({
  kind,
  row,
  targets,
  action,
  panel,
  setPanel,
  removable,
  extra,
  edit,
}: {
  kind: SchemaKind;
  row: { key: string; kept: boolean; mergedInto: string | null };
  targets: Choice[];
  action: ReturnType<typeof useSchemaAction>;
  panel: "edit" | "merge" | null;
  setPanel: (p: "edit" | "merge" | null) => void;
  removable: boolean;
  extra?: ReactNode;
  edit: ReactNode;
}) {
  const { state, setState, send, pending } = action;
  const toggle = (p: "edit" | "merge") => {
    setPanel(panel === p ? null : p);
    setState({});
  };
  const mergeable = removable && row.mergedInto === null;
  return (
    <>
      <Controls>
        {!row.kept && (
          <button
            type="button"
            className="btn-text"
            disabled={pending}
            onClick={() => send([{ op: "keep", kind, key: row.key }])}
          >
            Keep
          </button>
        )}
        <Toggle open={panel === "edit"} onClick={() => toggle("edit")}>
          Edit
        </Toggle>
        {extra}
        {mergeable && (
          <Toggle open={panel === "merge"} onClick={() => toggle("merge")}>
            Merge into
          </Toggle>
        )}
        {row.mergedInto !== null && (
          <button
            type="button"
            className="btn-text"
            disabled={pending}
            onClick={() => send([{ op: "unmerge", kind, key: row.key }])}
          >
            Unmerge
          </button>
        )}
        {removable && (
          <form
            className="flex"
            onSubmit={(e) => {
              e.preventDefault();
              send([{ op: "remove", kind, key: row.key }]);
            }}
          >
            <ConfirmButton
              question={`Remove ${row.key}?`}
              className="btn-text"
              disabled={pending}
            >
              Remove
            </ConfirmButton>
          </form>
        )}
      </Controls>
      {panel === "edit" && <Panel>{edit}</Panel>}
      {panel === "merge" && (
        <Panel>
          <MergeForm
            kind={kind}
            itemKey={row.key}
            targets={targets.filter((t) => t.key !== row.key)}
            send={(changes) => send(changes, () => setPanel(null))}
            pending={pending}
          />
        </Panel>
      )}
      {panel !== "edit" && state.error && (
        <div className="mt-2">
          <FormMessage state={state} />
        </div>
      )}
    </>
  );
}

function MergeForm({
  kind,
  itemKey,
  targets,
  send,
  pending,
}: {
  kind: SchemaKind;
  itemKey: string;
  targets: Choice[];
  send: (changes: Change[]) => void;
  pending: boolean;
}) {
  const [into, setInto] = useState(targets[0]?.key ?? "");
  if (targets.length === 0)
    return <p className="text-muted text-[13.5px]">Nothing to merge into.</p>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send([{ op: "merge", kind, key: itemKey, into }]);
      }}
      className="flex flex-wrap items-end gap-3"
    >
      <label className="block min-w-0 flex-1 basis-48">
        <span className="label">Into</span>
        <select
          className="field"
          value={into}
          onChange={(e) => setInto(e.target.value)}
        >
          {targets.map((t) => (
            <option key={t.key} value={t.key}>
              {choiceName(t)}
            </option>
          ))}
        </select>
      </label>
      <ConfirmButton
        question={`Merge ${itemKey} into ${into}?`}
        yes="Yes, merge"
        tone="primary"
        className="btn-secondary btn-sm"
        disabled={pending}
      >
        Merge
      </ConfirmButton>
    </form>
  );
}

// Levels

function LevelRow({
  ctx,
  level,
  targets,
}: {
  ctx: SchemaContext;
  level: LevelView;
  targets: Choice[];
}) {
  const action = useSchemaAction(ctx.appId);
  const [panel, setPanel] = useState<"edit" | "merge" | null>(null);
  const range = ctx.ranges.find((r) => r.like === level.like)!;
  return (
    <Row
      swatch={colorOf(ctx, level.color)}
      label={level.label}
      itemKey={level.key}
      chips={!level.kept && <Seen />}
      facts={
        <>
          {level.mergedInto !== null
            ? `Reads as ${level.mergedInto}.`
            : `Ranks as ${range.name}, ${level.severity}.`}
          {level.builtIn && " Built in."}
          <LastSeen ts={level.lastSeen} now={ctx.now} />
        </>
      }
    >
      {ctx.manager && (
        <RowControls
          kind="level"
          row={level}
          targets={targets}
          action={action}
          panel={panel}
          setPanel={setPanel}
          removable={!level.builtIn}
          edit={<LevelEdit ctx={ctx} level={level} action={action} />}
        />
      )}
    </Row>
  );
}

function LevelEdit({
  ctx,
  level,
  action,
}: {
  ctx: SchemaContext;
  level: LevelView;
  action: ReturnType<typeof useSchemaAction>;
}) {
  const { state, setState, send, pending } = action;
  const [like, setLike] = useState<Like>(level.like);
  const [severity, setSeverity] = useState(String(level.severity));
  const range = ctx.ranges.find((r) => r.like === like)!;
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const next: Record<string, unknown> = {
      label: text(data, "label"),
      color: text(data, "color") || null,
    };
    const had: Record<string, unknown> = {
      label: level.label,
      color: level.color,
    };
    const diff = changed(next, had);
    if (
      !level.builtIn &&
      (like !== level.like || Number(severity) !== level.severity)
    ) {
      diff.like = like;
      diff.severity = Number(severity);
    }
    if (Object.keys(diff).length === 0 && level.kept) {
      setState({ ok: true, message: "No change." });
      return;
    }
    send([{ op: "set", kind: "level", key: level.key, ...diff }]);
  };
  return (
    <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
      <LabelField ctx={ctx} initial={level.label} />
      <ColorField ctx={ctx} initial={level.color} />
      {!level.builtIn && (
        <>
          <label className="block">
            <span className="label">Ranks as</span>
            <select
              className="field"
              value={like}
              onChange={(e) => {
                const next = e.target.value as Like;
                setLike(next);
                setSeverity(
                  String(ctx.ranges.find((r) => r.like === next)!.start),
                );
              }}
            >
              {ctx.ranges.map((r) => (
                <option key={r.like} value={r.like}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Severity</span>
            <input
              type="number"
              className="field"
              min={range.from}
              max={range.to}
              value={severity}
              onChange={(e) => setSeverity(e.target.value)}
              required
            />
            <span className="hint">
              {range.from} to {range.to}
            </span>
          </label>
        </>
      )}
      <SaveRow pending={pending} state={state} />
    </form>
  );
}

function AddLevelForm({ ctx }: { ctx: SchemaContext }) {
  const { state, send, pending } = useSchemaAction(ctx.appId);
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const label = text(data, "label");
    send(
      [
        {
          op: "set",
          kind: "level",
          key: text(data, "key"),
          ...(label ? { label } : {}),
          like: text(data, "like") as Like,
        },
      ],
      () => form.reset(),
    );
  };
  return (
    <AddForm title="Add a level">
      <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
        <KeyField ctx={ctx} kind="level" placeholder="payment-failed" />
        <LabelField ctx={ctx} placeholder="Payment failed" />
        <label className="block">
          <span className="label">Ranks as</span>
          <select name="like" className="field" defaultValue="error">
            {ctx.ranges.map((r) => (
              <option key={r.like} value={r.like}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <SaveRow pending={pending} state={state} saved="Added.">
          Add level
        </SaveRow>
      </form>
    </AddForm>
  );
}

/** An add form, behind a button so the rows stay the page. */
function AddForm({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-5">
      <button
        type="button"
        className="btn-secondary btn-sm"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {title}
      </button>
      {open && <div className="mt-4">{children}</div>}
    </div>
  );
}

/** The five built-in levels first, then the app's own, each by severity. */
export function LevelList({
  ctx,
  levels,
}: {
  ctx: SchemaContext;
  levels: LevelView[];
}) {
  const ordered = [
    ...levels.filter((l) => l.builtIn),
    ...levels.filter((l) => !l.builtIn),
  ];
  const targets = levels
    .filter((l) => l.mergedInto === null)
    .map((l) => ({ key: l.key, label: l.label }));
  return (
    <>
      <ul className="sheet sheet-list">
        {ordered.map((l) => (
          <LevelRow key={l.key} ctx={ctx} level={l} targets={targets} />
        ))}
      </ul>
      {ctx.manager && <AddLevelForm ctx={ctx} />}
    </>
  );
}

// Categories

function CategoryRow({
  ctx,
  category,
  index,
  count,
  targets,
}: {
  ctx: SchemaContext;
  category: CategoryView;
  index: number;
  count: number;
  targets: Choice[];
}) {
  const action = useSchemaAction(ctx.appId);
  const { send, pending } = action;
  const [panel, setPanel] = useState<"edit" | "merge" | null>(null);
  const move = (position: number) =>
    send([{ op: "move", kind: "category", key: category.key, position }]);
  return (
    <Row
      swatch={colorOf(ctx, category.color)}
      label={category.label}
      itemKey={category.key}
      chips={
        <>
          {!category.kept && <Seen />}
          {category.hidden && <Muted>Hidden</Muted>}
        </>
      }
      facts={
        <>
          {category.mergedInto !== null
            ? `Reads as ${category.mergedInto}.`
            : category.owner
              ? `Owner ${category.owner.email}.`
              : "No owner."}
          <LastSeen ts={category.lastSeen} now={ctx.now} />
        </>
      }
    >
      {ctx.manager && (
        <RowControls
          kind="category"
          row={category}
          targets={targets}
          action={action}
          panel={panel}
          setPanel={setPanel}
          removable
          extra={
            <>
              <button
                type="button"
                className="btn-text"
                disabled={pending || index === 0}
                onClick={() => move(index - 1)}
              >
                Move up
              </button>
              <button
                type="button"
                className="btn-text"
                disabled={pending || index === count - 1}
                onClick={() => move(index + 1)}
              >
                Move down
              </button>
            </>
          }
          edit={<CategoryEdit ctx={ctx} category={category} action={action} />}
        />
      )}
    </Row>
  );
}

function CategoryEdit({
  ctx,
  category,
  action,
}: {
  ctx: SchemaContext;
  category: CategoryView;
  action: ReturnType<typeof useSchemaAction>;
}) {
  const { state, setState, send, pending } = action;
  const owner = category.owner?.email ?? "";
  // Someone who left still shows as the owner until another is chosen.
  const owners =
    owner && !ctx.members.includes(owner)
      ? [owner, ...ctx.members]
      : ctx.members;
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const diff = changed(
      {
        label: text(data, "label"),
        color: text(data, "color") || null,
        owner: text(data, "owner") || null,
        hidden: data.get("hidden") === "on",
      },
      {
        label: category.label,
        color: category.color,
        owner: owner || null,
        hidden: category.hidden,
      },
    );
    if (Object.keys(diff).length === 0 && category.kept) {
      setState({ ok: true, message: "No change." });
      return;
    }
    send([{ op: "set", kind: "category", key: category.key, ...diff }]);
  };
  return (
    <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
      <LabelField ctx={ctx} initial={category.label} />
      <ColorField ctx={ctx} initial={category.color} />
      <label className="block">
        <span className="label">Owner</span>
        <select name="owner" className="field" defaultValue={owner}>
          <option value="">None</option>
          {owners.map((email) => (
            <option key={email} value={email}>
              {email}
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-end pb-2.5">
        <Check name="hidden" checked={category.hidden}>
          Hidden
        </Check>
      </div>
      <SaveRow pending={pending} state={state} />
    </form>
  );
}

function AddCategoryForm({ ctx }: { ctx: SchemaContext }) {
  const { state, send, pending } = useSchemaAction(ctx.appId);
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const label = text(data, "label");
    send(
      [
        {
          op: "set",
          kind: "category",
          key: text(data, "key"),
          ...(label ? { label } : {}),
        },
      ],
      () => form.reset(),
    );
  };
  return (
    <AddForm title="Add a category">
      <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
        <KeyField ctx={ctx} kind="category" placeholder="billing" />
        <LabelField ctx={ctx} placeholder="Billing" />
        <SaveRow pending={pending} state={state} saved="Added.">
          Add category
        </SaveRow>
      </form>
    </AddForm>
  );
}

export function CategoryList({
  ctx,
  categories,
}: {
  ctx: SchemaContext;
  categories: CategoryView[];
}) {
  const targets = categories
    .filter((c) => c.mergedInto === null)
    .map((c) => ({ key: c.key, label: c.label }));
  return (
    <>
      {categories.length === 0 ? (
        <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">None.</p>
      ) : (
        <ul className="sheet sheet-list">
          {categories.map((c, i) => (
            <CategoryRow
              key={c.key}
              ctx={ctx}
              category={c}
              index={i}
              count={categories.length}
              targets={targets}
            />
          ))}
        </ul>
      )}
      {ctx.manager && <AddCategoryForm ctx={ctx} />}
    </>
  );
}

// Fields

function fieldFacts(f: FieldView): string {
  const parts = [
    `${f.type === "number" ? "Number" : "Text"}${f.unit ? ` in ${f.unit}` : ""}`,
  ];
  if (f.filterable) parts.push("filterable");
  if (f.builtIn) parts.push("built in");
  return `${parts.join(", ")}.`;
}

function FieldRow({
  ctx,
  field,
  targets,
}: {
  ctx: SchemaContext;
  field: FieldView;
  targets: Choice[];
}) {
  const action = useSchemaAction(ctx.appId);
  const [panel, setPanel] = useState<"edit" | "merge" | null>(null);
  return (
    <Row
      label={field.label}
      itemKey={field.key}
      chips={!field.kept && <Seen />}
      facts={
        <>
          {field.mergedInto !== null
            ? `Reads as ${field.mergedInto}.`
            : fieldFacts(field)}
          <LastSeen ts={field.lastSeen} now={ctx.now} />
        </>
      }
    >
      {ctx.manager && (
        <RowControls
          kind="field"
          row={field}
          targets={targets}
          action={action}
          panel={panel}
          setPanel={setPanel}
          removable
          edit={<FieldEdit ctx={ctx} field={field} action={action} />}
        />
      )}
    </Row>
  );
}

function FieldInputs({
  ctx,
  field,
}: {
  ctx: SchemaContext;
  field?: FieldView;
}) {
  return (
    <>
      <label className="block">
        <span className="label">Type</span>
        <select name="type" className="field" defaultValue={field?.type}>
          <option value="text">Text</option>
          <option value="number">Number</option>
        </select>
      </label>
      <label className="block">
        <span className="label">Unit</span>
        <input
          name="unit"
          className="field"
          maxLength={ctx.unitMax}
          defaultValue={field?.unit ?? ""}
          placeholder="ms"
        />
      </label>
      <div className="flex items-end pb-2.5">
        <Check name="filterable" checked={field?.filterable}>
          Filterable
        </Check>
      </div>
    </>
  );
}

function FieldEdit({
  ctx,
  field,
  action,
}: {
  ctx: SchemaContext;
  field: FieldView;
  action: ReturnType<typeof useSchemaAction>;
}) {
  const { state, setState, send, pending } = action;
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const diff = changed(
      {
        label: text(data, "label"),
        type: text(data, "type") as FieldType,
        unit: text(data, "unit") || null,
        filterable: data.get("filterable") === "on",
      },
      {
        label: field.label,
        type: field.type,
        unit: field.unit,
        filterable: field.filterable,
      },
    );
    if (Object.keys(diff).length === 0 && field.kept) {
      setState({ ok: true, message: "No change." });
      return;
    }
    send([{ op: "set", kind: "field", key: field.key, ...diff }]);
  };
  return (
    <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
      <LabelField ctx={ctx} initial={field.label} />
      <FieldInputs ctx={ctx} field={field} />
      <SaveRow pending={pending} state={state} />
    </form>
  );
}

function AddFieldForm({ ctx }: { ctx: SchemaContext }) {
  const { state, send, pending } = useSchemaAction(ctx.appId);
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const label = text(data, "label");
    const unit = text(data, "unit");
    send(
      [
        {
          op: "set",
          kind: "field",
          key: text(data, "key"),
          ...(label ? { label } : {}),
          type: text(data, "type") as FieldType,
          ...(unit ? { unit } : {}),
          filterable: data.get("filterable") === "on",
        },
      ],
      () => form.reset(),
    );
  };
  return (
    <AddForm title="Add a field">
      <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
        <KeyField ctx={ctx} kind="field" placeholder="duration" />
        <LabelField ctx={ctx} placeholder="Duration" />
        <FieldInputs ctx={ctx} />
        <SaveRow pending={pending} state={state} saved="Added.">
          Add field
        </SaveRow>
      </form>
    </AddForm>
  );
}

export function FieldList({
  ctx,
  fields,
}: {
  ctx: SchemaContext;
  fields: FieldView[];
}) {
  const targets = fields
    .filter((f) => f.mergedInto === null)
    .map((f) => ({ key: f.key, label: f.label }));
  return (
    <>
      {fields.length === 0 ? (
        <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">None.</p>
      ) : (
        <ul className="sheet sheet-list">
          {fields.map((f) => (
            <FieldRow key={f.key} ctx={ctx} field={f} targets={targets} />
          ))}
        </ul>
      )}
      {ctx.manager && <AddFieldForm ctx={ctx} />}
    </>
  );
}

// Rules

function RuleRow({
  ctx,
  rule,
  index,
  count,
}: {
  ctx: SchemaContext;
  rule: { id: string; text: string };
  index: number;
  count: number;
}) {
  const { state, send, pending } = useSchemaAction(ctx.appId);
  const move = (position: number) =>
    send([{ op: "move_rule", id: rule.id, position }]);
  return (
    <li className="flex gap-3 px-4 py-3 text-[14.5px] lg:px-5">
      <span aria-hidden="true" className="text-muted tabular-nums">
        {index + 1}.
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-words">{rule.text}</p>
        {ctx.manager && (
          <Controls>
            <button
              type="button"
              className="btn-text"
              disabled={pending || index === 0}
              onClick={() => move(index - 1)}
            >
              Move up
            </button>
            <button
              type="button"
              className="btn-text"
              disabled={pending || index === count - 1}
              onClick={() => move(index + 1)}
            >
              Move down
            </button>
            <form
              className="flex"
              onSubmit={(e) => {
                e.preventDefault();
                send([{ op: "remove_rule", id: rule.id }]);
              }}
            >
              <ConfirmButton
                question="Remove this rule?"
                className="btn-text"
                disabled={pending}
              >
                Remove
              </ConfirmButton>
            </form>
          </Controls>
        )}
        {state.error && (
          <div className="mt-2">
            <FormMessage state={state} />
          </div>
        )}
      </div>
    </li>
  );
}

/** A select value no category key can be: keys are trimmed. */
const NEW_CATEGORY = " new";

function AddRuleForm({
  ctx,
  subjects,
  matches,
  levels,
  categories,
  valueMax,
}: {
  ctx: SchemaContext;
  subjects: Array<{ value: RuleSubject; name: string }>;
  matches: Array<{ value: RuleMatch; name: string }>;
  levels: Choice[];
  categories: Choice[];
  valueMax: number;
}) {
  const { state, send, pending } = useSchemaAction(ctx.appId);
  const [subject, setSubject] = useState<RuleSubject>(subjects[0].value);
  const [category, setCategory] = useState("");
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    send(
      [
        {
          op: "add_rule",
          rule: {
            subject,
            tagKey: subject === "tag" ? text(data, "tagKey") : null,
            match: text(data, "match") as RuleMatch,
            value: text(data, "value"),
            level: text(data, "level") || null,
            category:
              category === NEW_CATEGORY
                ? text(data, "newCategory") || null
                : category || null,
          },
        },
      ],
      () => {
        form.reset();
        setSubject(subjects[0].value);
        setCategory("");
      },
    );
  };
  return (
    <AddForm title="Add a rule">
      <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">When</span>
          <select
            name="subject"
            className="field"
            value={subject}
            onChange={(e) => setSubject(e.target.value as RuleSubject)}
          >
            {subjects.map((s) => (
              <option key={s.value} value={s.value}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {subject === "tag" && (
          <label className="block">
            <span className="label">Tag key</span>
            <input
              name="tagKey"
              className="field font-mono"
              maxLength={ctx.keyMax.field}
              placeholder="route"
              required
            />
          </label>
        )}
        <label className="block">
          <span className="label">Match</span>
          <select name="match" className="field" defaultValue="is">
            {matches.map((m) => (
              <option key={m.value} value={m.value}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">Value</span>
          <input
            name="value"
            className="field"
            maxLength={valueMax}
            placeholder="payments"
            required
          />
        </label>
        <label className="block">
          <span className="label">Sets level</span>
          <select name="level" className="field" defaultValue="">
            <option value="">None</option>
            {levels.map((l) => (
              <option key={l.key} value={l.key}>
                {choiceName(l)}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">Sets category</span>
          <select
            name="category"
            className="field"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">None</option>
            {categories.map((c) => (
              <option key={c.key} value={c.key}>
                {choiceName(c)}
              </option>
            ))}
            <option value={NEW_CATEGORY}>New category</option>
          </select>
        </label>
        {category === NEW_CATEGORY && (
          <label className="block">
            <span className="label">New category</span>
            <input
              name="newCategory"
              className="field font-mono"
              maxLength={ctx.keyMax.category}
              placeholder="billing"
              required
            />
          </label>
        )}
        <SaveRow pending={pending} state={state} saved="Added.">
          Add rule
        </SaveRow>
      </form>
    </AddForm>
  );
}

export function RuleList({
  ctx,
  rules,
  max,
  ...form
}: {
  ctx: SchemaContext;
  rules: Array<{ id: string; text: string }>;
  max: number;
  subjects: Array<{ value: RuleSubject; name: string }>;
  matches: Array<{ value: RuleMatch; name: string }>;
  levels: Choice[];
  categories: Choice[];
  valueMax: number;
}) {
  return (
    <>
      {rules.length === 0 ? (
        <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">None.</p>
      ) : (
        <ol className="sheet sheet-list">
          {rules.map((r, i) => (
            <RuleRow
              key={r.id}
              ctx={ctx}
              rule={r}
              index={i}
              count={rules.length}
            />
          ))}
        </ol>
      )}
      <p className="text-muted mt-3 text-[13px]">
        An event&apos;s own <code className="font-mono">statoss.level</code> and{" "}
        <code className="font-mono">statoss.category</code> tags win over rules.
      </p>
      {ctx.manager &&
        (rules.length < max ? (
          <AddRuleForm ctx={ctx} {...form} />
        ) : (
          <p className="text-muted mt-6 text-[14.5px]">At most {max} rules.</p>
        ))}
    </>
  );
}

// History

const VIA: Record<SchemaVia, string> = {
  dashboard: "in the dashboard",
  api: "through the API",
  mcp: "through the MCP",
};

export interface ChangeLine {
  id: string;
  at: number;
  actor: string;
  via: SchemaVia;
  summary: string;
  undone: boolean;
}

function ChangeRow({
  ctx,
  change,
}: {
  ctx: SchemaContext;
  change: ChangeLine;
}) {
  const [state, setState] = useState<ActionState>({});
  const [pending, start] = useTransition();
  const undo = () =>
    start(async () => {
      const data = new FormData();
      data.set("appId", ctx.appId);
      data.set("changeId", change.id);
      const result = await undoSchema({}, data);
      start(() => setState(result));
    });
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-1 px-4 py-3 lg:px-5">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14.5px]">
          <span className="break-words">{change.summary}</span>
          {change.undone && <Muted>Undone</Muted>}
        </p>
        <p className="text-muted mt-0.5 text-[13px] break-words">
          <LocalTime ts={change.at} style="dateTime" now={ctx.now} />,{" "}
          {change.actor}, {VIA[change.via]}.
        </p>
        {state.error && (
          <div className="mt-2">
            <FormMessage state={state} />
          </div>
        )}
      </div>
      {ctx.manager && !change.undone && (
        <button
          type="button"
          className="btn-text"
          disabled={pending}
          onClick={undo}
        >
          Undo
        </button>
      )}
    </li>
  );
}

export function ChangeList({
  ctx,
  changes,
}: {
  ctx: SchemaContext;
  changes: ChangeLine[];
}) {
  if (changes.length === 0)
    return <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">None yet.</p>;
  return (
    <ul className="sheet sheet-list">
      {changes.map((c) => (
        <ChangeRow key={c.id} ctx={ctx} change={c} />
      ))}
    </ul>
  );
}
