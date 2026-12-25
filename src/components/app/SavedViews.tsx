"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { removeView, renameView, saveView } from "@/app/app/views/actions";
import type { ViewArea } from "@/db/schema";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * Saved views in Logs, Issues and Explore: the
 * team's views to open, rename and remove, and the page's search and
 * filters saved under a name. Inside a project they are the project's
 * views, opened at its address. Focus stays in the menu as rows change,
 * and goes back to its button when Escape closes it.
 */

export interface ViewItem {
  id: string;
  name: string;
  /** The page shows this view now. */
  shown: boolean;
}

type Target = "link" | "rename" | "remove" | "confirm";

/** A view's new name; mounted afresh each time renaming starts. */
function RenameForm({
  view,
  nameMax,
  onSend,
  onCancel,
}: {
  view: ViewItem;
  nameMax: number;
  onSend: () => void;
  onCancel: () => void;
}) {
  const [renamed, rename, saving] = useFormAction<ActionState>(renameView, {});
  return (
    <li className="px-1 py-1.5">
      <form
        onSubmit={(e) => {
          // The same name changes nothing: close as Cancel does.
          const name = new FormData(e.currentTarget).get("name");
          if (typeof name === "string" && name.trim() === view.name) {
            e.preventDefault();
            onCancel();
            return;
          }
          onSend();
          rename(e);
        }}
        className="flex flex-wrap items-center gap-2"
      >
        <input type="hidden" name="viewId" value={view.id} />
        <label className="sr-only" htmlFor={`view-name-${view.id}`}>
          Name
        </label>
        <input
          id={`view-name-${view.id}`}
          name="name"
          defaultValue={view.name}
          maxLength={nameMax}
          required
          autoFocus
          className="field h-8 min-w-0 flex-1 text-[14px]"
        />
        <button type="submit" className="btn-primary btn-sm" disabled={saving}>
          Save
        </button>
        <button type="button" className="btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </form>
      <div className="mt-1">
        <FormMessage state={renamed} />
      </div>
    </li>
  );
}

function ViewRow({
  path,
  view,
  nameMax,
}: {
  path: string;
  view: ViewItem;
  nameMax: number;
}) {
  const [mode, setMode] = useState<"open" | "rename" | "remove">("open");
  // Renaming ends by itself once the view comes back under its new name.
  const [renamingFrom, setRenamingFrom] = useState<string | null>(null);
  const renaming = mode === "rename" && renamingFrom === view.name;
  const [removed, remove, removing] = useFormAction<ActionState>(
    removeView,
    {},
  );
  const link = useRef<HTMLAnchorElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  /** Where focus goes once the row has drawn its next state. */
  const next = useRef<Target | null>(null);
  useEffect(() => {
    const target = next.current;
    if (!target) return;
    next.current = null;
    ({ link, rename: renameButton, remove: removeButton, confirm })[
      target
    ].current?.focus();
  });
  // A rename sent and taken: focus on the view under its new name.
  const sent = useRef(false);
  useEffect(() => {
    if (!sent.current) return;
    sent.current = false;
    link.current?.focus();
  }, [view.name]);

  if (renaming)
    return (
      <RenameForm
        view={view}
        nameMax={nameMax}
        onSend={() => {
          sent.current = true;
        }}
        onCancel={() => {
          next.current = "rename";
          setMode("open");
        }}
      />
    );
  return (
    <li className="px-1 py-1">
      <div className="flex min-w-0 items-center gap-1">
        <Link
          ref={link}
          href={`${path}?view=${view.id}`}
          aria-current={view.shown ? "page" : undefined}
          className={`sheet-row min-w-0 flex-1 truncate rounded-md px-2 py-1 text-[14px] ${
            view.shown ? "sheet-row-selected font-medium" : ""
          }`}
        >
          {view.name}
        </Link>
        {mode === "remove" ? (
          <form onSubmit={remove} className="flex shrink-0 items-center gap-1">
            <input type="hidden" name="viewId" value={view.id} />
            <button
              ref={confirm}
              type="submit"
              className="btn-danger btn-sm"
              disabled={removing}
            >
              Remove
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                next.current = "remove";
                setMode("open");
              }}
            >
              Keep
            </button>
          </form>
        ) : (
          <>
            <button
              ref={renameButton}
              type="button"
              className="text-muted hover:text-ink shrink-0 rounded px-1.5 py-1 text-[12.5px]"
              aria-label={`Rename ${view.name}`}
              onClick={() => {
                setRenamingFrom(view.name);
                setMode("rename");
              }}
            >
              Rename
            </button>
            <button
              ref={removeButton}
              type="button"
              className="text-muted hover:text-ink shrink-0 rounded px-1.5 py-1 text-[12.5px]"
              aria-label={`Remove ${view.name}`}
              onClick={() => {
                next.current = "confirm";
                setMode("remove");
              }}
            >
              Remove
            </button>
          </>
        )}
      </div>
      {removed.error && (
        <div className="mt-1 px-2">
          <FormMessage state={removed} />
        </div>
      )}
    </li>
  );
}

export function SavedViews({
  area,
  path,
  views,
  query,
  filters,
  nameMax,
}: {
  area: ViewArea;
  /** The area's address in the page's scope: "/app/projects/<id>/issues". */
  path: string;
  views: ViewItem[];
  /** The page's search and filters, as a new view keeps them. */
  query: string;
  filters: string;
  nameMax: number;
}) {
  const [open, setOpen] = useState(false);
  /** How far left the panel moves to stay inside the window. */
  const [shift, setShift] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const newName = useRef<HTMLInputElement>(null);
  const [saved, save, saving] = useFormAction<ActionState>(saveView, {});

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node))
        setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const inside = box.current?.contains(document.activeElement);
      setOpen(false);
      if (inside) button.current?.focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  // A view saved or removed redraws the menu: focus that fell out of it
  // goes to the view the page shows, else the first, else the name field.
  const count = useRef(views.length);
  useEffect(() => {
    const changed = views.length !== count.current;
    count.current = views.length;
    if (!changed || !open) return;
    const held = panel.current?.contains(document.activeElement);
    if (held) return;
    (
      panel.current?.querySelector<HTMLElement>('a[aria-current="page"]') ??
      panel.current?.querySelector<HTMLElement>("ul a") ??
      newName.current
    )?.focus();
  }, [views.length, open]);

  const current = views.find((v) => v.shown);
  return (
    <div ref={box} className="relative">
      <button
        ref={button}
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => {
          const r = box.current?.getBoundingClientRect();
          const width = Math.min(352, window.innerWidth - 40);
          setShift(
            r ? Math.min(0, window.innerWidth - 20 - r.left - width) : 0,
          );
          setOpen((o) => !o);
        }}
        className="btn-secondary btn-sm max-w-[16rem]"
      >
        <span className="truncate">
          {current ? `Views: ${current.name}` : "Views"}
        </span>
        {views.length > 0 && !current && (
          <span className="text-muted ml-1.5 tabular-nums">{views.length}</span>
        )}
        <span aria-hidden="true" className="text-muted ml-2">
          ▾
        </span>
      </button>
      {open && (
        <div
          ref={panel}
          style={{ left: shift }}
          className="border-rule bg-bg-raised absolute z-30 mt-1 w-[min(22rem,calc(100vw-2.5rem))] rounded-lg border p-1.5 shadow-[var(--shadow)]"
        >
          {views.length === 0 ? (
            <p className="text-muted px-2.5 py-1.5 text-[13.5px]">
              No views yet.
            </p>
          ) : (
            <ul
              aria-label="Saved views"
              className="max-h-[16rem] overflow-y-auto"
            >
              {views.map((v) => (
                <ViewRow key={v.id} path={path} view={v} nameMax={nameMax} />
              ))}
            </ul>
          )}
          <form
            key={views.length}
            onSubmit={save}
            className="border-rule mt-1 border-t px-1.5 pt-2 pb-1"
          >
            <input type="hidden" name="area" value={area} />
            <input type="hidden" name="query" value={query} />
            <input type="hidden" name="filters" value={filters} />
            <label
              className="text-muted block text-[12.5px]"
              htmlFor={`view-new-${area}`}
            >
              Save this search as
            </label>
            <div className="mt-1 flex items-center gap-2">
              <input
                ref={newName}
                id={`view-new-${area}`}
                name="name"
                maxLength={nameMax}
                required
                className="field h-8 min-w-0 flex-1 text-[14px]"
              />
              <button
                type="submit"
                className="btn-primary btn-sm shrink-0"
                disabled={saving}
              >
                Save view
              </button>
            </div>
            <div className="mt-1.5">
              <FormMessage state={saved} />
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
