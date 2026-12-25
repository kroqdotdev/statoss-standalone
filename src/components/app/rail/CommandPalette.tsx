"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { paletteSearch, type PaletteHit } from "@/app/app/apps/actions";
import { AppTag, ScopeTag } from "@/components/app/AppMark";
import { sectionsOf, type Section } from "@/lib/app-areas";
import type { Found, FoundGroup } from "@/lib/find";

/**
 * Cmd+K (Ctrl+K elsewhere): go to an area, or find a project or a page by
 * name, an app by name or the app a pasted DSN belongs to. From two characters it also finds the team's issues,
 * monitors, incidents and releases, listed under the places by kind.
 * Arrow keys move, Enter opens, Escape closes.
 */

interface Entry {
  label: string;
  detail: string;
  href: string;
}

/** Characters typed before the server is asked for things: FIND_MIN in src/lib/find.ts. */
export const FIND_FROM = 2;

/** A project's sections the palette lists beside its Issues and Logs, as the sidebar has them. */
const PROJECT_PLACES: Section[] = ["monitors", "incidents", "page", "settings"];

/** Dispatched on window to open the palette: the sidebar's search box. */
export const PALETTE_EVENT = "statoss:palette";

/** The project the sidebar shows, as the palette needs it. */
export interface PaletteScope {
  id: string;
  name: string;
}

/**
 * Where the palette goes, for the areas a team has. With the sidebar on a
 * project, Issues, Events, Releases, Logs and Log patterns open that
 * project's screens and say its name, and its Monitors, Incidents, Status
 * page and Project settings are listed too; with all projects, or none,
 * they open the lists of every project.
 */
export function places({
  onCall,
  projects,
  scope = null,
}: {
  onCall: boolean;
  /** How many projects the team has: one is not a list to go to. */
  projects: number;
  /** The project the sidebar shows; null for all projects or none. */
  scope?: PaletteScope | null;
}): Entry[] {
  /** A list of the scope's: the project's own screen, named for it, or every project's. */
  const area = (label: string, detail: string, path: string): Entry =>
    scope
      ? {
          label,
          detail: scope.name,
          href: `/app/projects/${scope.id}/${path}`,
        }
      : { label, detail, href: `/app/${path}` };
  /** The project's own sections, which no list of every project has. */
  const own: Entry[] = scope
    ? sectionsOf(scope.id)
        .filter((s) => PROJECT_PLACES.includes(s.key))
        .map((s) => ({ label: s.label, detail: scope.name, href: s.href }))
    : [];
  return [
    { label: "Now", detail: "Go to", href: "/app" },
    ...(projects > 1
      ? [{ label: "All projects", detail: "Go to", href: "/app/projects" }]
      : []),
    ...(onCall
      ? [{ label: "On-call", detail: "Go to", href: "/app/on-call" }]
      : []),
    area("Issues", "Go to", "issues"),
    area("Releases", "Issues", "releases"),
    area("Logs", "Go to", "logs"),
    area("Log patterns", "Logs", "logs?tab=patterns"),
    ...own,
    area("Events", "Issues", "explore"),
    { label: "Dashboards", detail: "Go to", href: "/app/dashboards" },
    { label: "Apps", detail: "Go to", href: "/app/apps" },
    { label: "New app", detail: "Apps", href: "/app/apps/new" },
    { label: "New project", detail: "Projects", href: "/app/new" },
    { label: "API keys", detail: "Settings", href: "/app/account/keys" },
    { label: "Settings", detail: "Go to", href: "/app/account" },
  ];
}

export function CommandPalette({
  onCall = false,
  projects = 0,
  scope = null,
}: {
  onCall?: boolean;
  projects?: number;
  /** The project the sidebar shows; null for all projects or none. */
  scope?: PaletteScope | null;
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // Cmd on a Mac, where Ctrl+K deletes to the end of the line; Ctrl elsewhere.
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const onKey = (e: KeyboardEvent) => {
      if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(PALETTE_EVENT, onOpen);
    };
  }, []);

  // Mounted afresh on each opening, so it always starts empty.
  return open ? (
    <Palette
      onClose={() => setOpen(false)}
      go={places({ onCall, projects, scope })}
      projectId={scope?.id ?? null}
    />
  ) : null;
}

/** What the server found, read from its answer; nothing for an answer of another shape. */
export function readGroups(body: unknown): FoundGroup[] {
  const groups = (body as { groups?: unknown } | null)?.groups;
  return Array.isArray(groups)
    ? (groups as FoundGroup[]).filter((g) => Array.isArray(g?.rows))
    : [];
}

/** A row of the list: a place or a name's hit, or a thing found, in the order the arrow keys walk. */
export interface Row {
  key: string;
  href: string;
  entry?: Entry;
  found?: Found;
}

/**
 * The palette's rows for some text: the hits by name, the places whose
 * label has the text, then the things found, kind by kind. `from` is
 * where each group's rows start among them.
 */
export function rowsOf(
  text: string,
  hits: Entry[],
  places: Entry[],
  groups: FoundGroup[],
): { rows: Row[]; groups: Array<FoundGroup & { from: number }> } {
  const q = text.trim().toLowerCase();
  const rows: Row[] = [
    ...hits,
    ...places.filter((g) => q === "" || g.label.toLowerCase().includes(q)),
  ].map((entry) => ({
    key: `${entry.href}-${entry.label}`,
    href: entry.href,
    entry,
  }));
  const placed = groups.map((g) => {
    const from = rows.length;
    for (const found of g.rows)
      rows.push({
        key: `${found.kind}-${found.id}`,
        href: found.href,
        found,
      });
    return { ...g, from };
  });
  return { rows, groups: placed };
}

function Palette({
  onClose,
  go: places,
  projectId,
}: {
  onClose: () => void;
  go: Entry[];
  /** The project the sidebar shows: its things are found first. */
  projectId: string | null;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [found, setFound] = useState<{ q: string; hits: PaletteHit[] }>({
    q: "",
    hits: [],
  });
  const [things, setThings] = useState<{ q: string; groups: FoundGroup[] }>({
    q: "",
    groups: [],
  });
  /**
   * The chosen row by its key, so a row that arrives later above it does
   * not move the choice to another; none is the first row.
   */
  const [atKey, setAtKey] = useState<string | null>(null);
  const listId = useId();
  /** The arrow keys moved the choice, so the list scrolls to it; the pointer's does not. */
  const keyed = useRef(false);
  // Whatever had focus when the palette opened gets it back on closing.
  const [opener] = useState(() => document.activeElement);
  const close = () => {
    onClose();
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  };

  // Asked a beat after the last key, and only the newest answer is kept.
  useEffect(() => {
    const q = text.trim();
    if (q === "") return;
    let live = true;
    const timer = setTimeout(() => {
      paletteSearch(q)
        .then((hits) => {
          if (live) setFound({ q, hits });
        })
        .catch(() => {
          if (live) setFound({ q, hits: [] });
        });
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text]);

  // The team's things, from two characters: asked a beat after the last
  // key, an answer to older text is dropped, and one that fails finds nothing.
  useEffect(() => {
    const q = text.trim();
    // A pasted DSN is read here, by the name search; it is never sent in an address.
    if (q.length < FIND_FROM || /^https?:/i.test(q)) return;
    const asked = new AbortController();
    const keep = (groups: FoundGroup[]) => {
      if (!asked.signal.aborted) setThings({ q, groups });
    };
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q });
      if (projectId !== null) params.set("project", projectId);
      fetch(`/app/find?${params}`, { signal: asked.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => keep(readGroups(body)))
        .catch(() => keep([]));
    }, 180);
    return () => {
      clearTimeout(timer);
      asked.abort();
    };
  }, [text, projectId]);

  const typed = text.trim();
  const asking = typed.length >= FIND_FROM && !/^https?:/i.test(typed);
  // While an answer is on its way the last one stays, so the list does
  // not empty on every key; it is marked busy until the new one is in.
  const busy =
    (typed !== "" && found.q !== typed) || (asking && things.q !== typed);
  const { rows, groups } = rowsOf(
    text,
    typed !== "" ? found.hits : [],
    places,
    asking ? things.groups : [],
  );
  const keyAt = atKey === null ? -1 : rows.findIndex((r) => r.key === atKey);
  const chosen = keyAt === -1 ? 0 : keyAt;
  const choose = (i: number) => setAtKey(rows[i]?.key ?? null);

  useEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    document
      .getElementById(`${listId}-${chosen}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [chosen, listId]);

  const go = (row: Row | undefined) => {
    if (!row) return;
    close();
    router.push(row.href);
  };

  const option = (row: Row, i: number) => (
    <div
      key={row.key}
      id={`${listId}-${i}`}
      role="option"
      aria-selected={i === chosen}
      onMouseEnter={() => choose(i)}
      onMouseDown={(ev) => {
        ev.preventDefault();
        go(row);
      }}
      className={`text-ink cursor-pointer rounded-md px-3 py-2 text-[14.5px] ${
        i === chosen ? "bg-brand-tint" : ""
      }`}
    >
      {row.found ? (
        <FoundRow found={row.found} />
      ) : (
        <div className="flex items-baseline justify-between gap-4">
          {/* The name keeps at least half; a long detail is cut first. */}
          <span className="min-w-[50%] flex-1 truncate">
            {row.entry?.label}
          </span>
          <span className="text-muted min-w-0 truncate text-[12.5px]">
            {row.entry?.detail}
          </span>
        </div>
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Go to"
        className="border-rule bg-bg-raised w-full max-w-[34rem] overflow-hidden rounded-xl border shadow-[var(--shadow-deep)]"
      >
        <input
          autoFocus
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setAtKey(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              keyed.current = true;
              choose(Math.max(0, Math.min(chosen + 1, rows.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              keyed.current = true;
              choose(Math.max(chosen - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              go(rows[chosen]);
            }
          }}
          role="combobox"
          aria-label="Find"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={
            rows.length > 0 ? `${listId}-${chosen}` : undefined
          }
          placeholder="Find an issue, a monitor, an app or a page, or paste a DSN"
          className="border-rule text-ink placeholder:text-faint w-full border-b bg-transparent px-4 py-3.5 text-[16px] outline-none"
        />
        <div className="max-h-[50vh] scroll-py-1.5 overflow-y-auto p-1.5">
          <div
            id={listId}
            role="listbox"
            aria-label="Results"
            aria-busy={busy || undefined}
          >
            {rows.slice(0, groups[0]?.from ?? rows.length).map(option)}
            {groups.map((g) => (
              <div
                key={g.kind}
                role="group"
                aria-labelledby={`${listId}-${g.kind}`}
              >
                <div
                  id={`${listId}-${g.kind}`}
                  role="presentation"
                  className="text-muted px-3 pt-3 pb-1 text-[12.5px] font-medium"
                >
                  {g.label}
                </div>
                {g.rows.map((_, n) => option(rows[g.from + n], g.from + n))}
              </div>
            ))}
          </div>
          {/* Said once every answer is in, not while one is on its way. */}
          <p role="status" className="text-muted text-[14px]">
            {rows.length === 0 && !busy && (
              <span className="block px-3 py-3">Nothing found.</span>
            )}
          </p>
        </div>
        <p className="border-rule text-muted border-t px-4 py-2 text-[12px]">
          Arrow keys to move, Enter to open, Esc to close
        </p>
      </div>
    </div>
  );
}

/** A thing found: its title, name or version, then whose it is and what it is. */
function FoundRow({ found }: { found: Found }) {
  return (
    <>
      <span className="block truncate">{found.label}</span>
      <span className="text-muted mt-0.5 flex min-w-0 items-center gap-x-2.5 text-[12.5px] leading-[18px]">
        {found.mark && found.project ? (
          <ScopeTag
            mark={found.mark}
            project={found.project}
            app={found.part}
            size="sm"
          />
        ) : found.mark ? (
          <AppTag mark={found.mark} name={found.part} size="sm" />
        ) : (
          <span className="truncate">{found.part}</span>
        )}
        <span className="shrink-0 whitespace-nowrap">{found.what}</span>
      </span>
    </>
  );
}
