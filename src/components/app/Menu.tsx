"use client";

import Link from "next/link";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ElementType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/**
 * Menus of actions on a thing: a row's "⋯" button, and the same list on a
 * right-click anywhere in the row (or the Menu key, or Shift+F10). A
 * right-click on a link or in a field keeps the browser's own menu, so
 * "Open in new tab" and paste still work; Shift with the right button
 * always does.
 *
 * Items are links, server actions (posted as a form with hidden fields,
 * after a confirm when one is set) or, from client code, callbacks.
 */

export type MenuItem =
  | {
      label: string;
      href: string;
      /** Opens outside the dashboard, in a new tab. */
      external?: boolean;
      danger?: boolean;
    }
  | {
      label: string;
      action: (form: FormData) => void | Promise<void>;
      fields?: Record<string, string>;
      /** Asked first; Cancel sends nothing. */
      confirm?: string;
      danger?: boolean;
    }
  | {
      label: string;
      onSelect: () => void;
      danger?: boolean;
    }
  | { separator: true };

type At = ({ x: number; y: number } | { anchor: DOMRect }) & {
  /** Opened from the keyboard: focus starts on the first item. */
  keys?: boolean;
};

const WIDTH = 224;

function MenuPanel({
  items,
  at,
  label,
  onClose,
  id,
}: {
  items: MenuItem[];
  at: At;
  label: string;
  onClose: (refocus: boolean) => void;
  id?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Placed after it is drawn: kept inside the window, flipped above the
  // button when there is no room below.
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left: number;
    let top: number;
    if ("anchor" in at) {
      left = at.anchor.right - WIDTH;
      top = at.anchor.bottom + 4;
      if (top + h > vh - 8) top = Math.max(8, at.anchor.top - h - 4);
    } else {
      left = at.x;
      top = at.y;
      if (top + h > vh - 8) top = Math.max(8, at.y - h);
    }
    left = Math.min(Math.max(8, left), vw - WIDTH - 8);
    setPos({ left, top });
    // From the keyboard, focus starts on the first item; from a pointer it
    // waits on the menu, where the arrow keys still reach the items.
    if (at.keys)
      el.querySelector<HTMLElement>("[role=menuitem]")?.focus({
        preventScroll: true,
      });
    else el.focus({ preventScroll: true });
  }, [at]);

  useEffect(() => {
    const away = (e: Event) => {
      if (panel.current && !panel.current.contains(e.target as Node))
        onClose(false);
    };
    // Escape closes the menu only, not a sheet or dialog it sits in.
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose(true);
      }
    };
    // Someone scrolling the page closes it; a scroll the page makes itself
    // (bringing a field into view, a phone's toolbar) does not.
    const gone = (e: Event) => {
      if (panel.current && panel.current.contains(e.target as Node)) return;
      onClose(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("touchstart", away);
    document.addEventListener("keydown", key, true);
    window.addEventListener("wheel", gone, { passive: true });
    window.addEventListener("touchmove", gone, { passive: true });
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("touchstart", away);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("wheel", gone);
      window.removeEventListener("touchmove", gone);
    };
  }, [onClose]);

  const move = (e: React.KeyboardEvent) => {
    const all = Array.from(
      panel.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [],
    );
    const at = all.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (at + 1) % all.length;
    else if (e.key === "ArrowUp")
      next = at < 0 ? all.length - 1 : (at - 1 + all.length) % all.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = all.length - 1;
    else if (e.key === "Tab") {
      onClose(false);
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    all[next]?.focus();
  };

  const row =
    "flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[14px] outline-none pointer-coarse:min-h-11 focus-visible:bg-hover hover:bg-hover focus:bg-hover";
  return createPortal(
    <div
      ref={panel}
      id={id}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={move}
      style={{
        position: "fixed",
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        width: WIDTH,
      }}
      // It comes in once it is placed: 140ms, 4px.
      className={`border-rule bg-bg-raised z-[60] rounded-xl border p-1.5 shadow-[var(--shadow)] focus:outline-none ${pos ? "animate-[rise-in_140ms_var(--ease-out)]" : ""}`}
    >
      {items.map((item, i) => {
        if ("separator" in item)
          return (
            <div key={`s${i}`} role="separator" className="bg-rule my-1 h-px" />
          );
        const tone = item.danger ? "text-fail" : "text-ink";
        if ("href" in item)
          return item.external ? (
            <a
              key={`${i}-${item.label}`}
              role="menuitem"
              tabIndex={-1}
              href={item.href}
              target="_blank"
              rel="noreferrer"
              onClick={() => onClose(false)}
              className={`${row} ${tone}`}
            >
              {item.label}
            </a>
          ) : (
            <Link
              key={`${i}-${item.label}`}
              role="menuitem"
              tabIndex={-1}
              href={item.href}
              onClick={() => onClose(false)}
              className={`${row} ${tone}`}
            >
              {item.label}
            </Link>
          );
        if ("onSelect" in item)
          return (
            <button
              key={`${i}-${item.label}`}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                onClose(true);
                item.onSelect();
              }}
              className={`${row} ${tone}`}
            >
              {item.label}
            </button>
          );
        return (
          <form
            key={`${i}-${item.label}`}
            action={item.action}
            onSubmit={(e) => {
              if (item.confirm && !window.confirm(item.confirm)) {
                e.preventDefault();
                return;
              }
              // Closed after the form has been read.
              setTimeout(() => onClose(true), 0);
            }}
          >
            {Object.entries(item.fields ?? {}).map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={v} />
            ))}
            <button
              type="submit"
              role="menuitem"
              tabIndex={-1}
              className={`${row} ${tone}`}
            >
              {item.label}
            </button>
          </form>
        );
      })}
    </div>,
    document.body,
  );
}

/** Opens a menu and gives focus back where it was when it closes. */
function useMenu() {
  const [at, setAt] = useState<At | null>(null);
  const back = useRef<HTMLElement | null>(null);
  const open = useCallback((where: At) => {
    back.current = document.activeElement as HTMLElement | null;
    setAt(where);
  }, []);
  const close = useCallback((refocus: boolean) => {
    setAt(null);
    if (refocus) back.current?.focus();
  }, []);
  return { at, open, close };
}

/** The dots, drawn rather than typed so they sit on the button's centre. */
function Dots() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-4">
      <circle cx="3" cy="8" r="1.4" fill="currentColor" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
      <circle cx="13" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}

/**
 * A button that opens a menu: "⋯" by default, or a labelled button when
 * `children` is given.
 */
export function MenuButton({
  items,
  label,
  children,
  className,
}: {
  items: MenuItem[];
  /** What the menu is for, read out: "More for Checkout". */
  label: string;
  children?: ReactNode;
  className?: string;
}) {
  const { at, open, close } = useMenu();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  if (items.length === 0) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={children ? undefined : label}
        title={children ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        aria-controls={at ? id : undefined}
        onClick={(e) =>
          at
            ? close(false)
            : open({ anchor: e.currentTarget.getBoundingClientRect() })
        }
        onKeyDown={(e) => {
          if (
            (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") &&
            !at
          ) {
            e.preventDefault();
            open({
              anchor: e.currentTarget.getBoundingClientRect(),
              keys: true,
            });
          }
        }}
        className={
          className ??
          (children
            ? "btn-secondary btn-sm"
            : "text-muted hover:text-ink hover:bg-hover inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors pointer-coarse:size-11")
        }
      >
        {children ?? <Dots />}
      </button>
      {at && (
        <MenuPanel
          items={items}
          at={at}
          label={label}
          onClose={close}
          id={id}
        />
      )}
    </>
  );
}

const RowContext = createContext<{
  items: MenuItem[];
  label: string;
} | null>(null);

/** Whether a right-click here belongs to the browser: links and fields. */
function nativeTarget(t: EventTarget | null): boolean {
  return (
    t instanceof Element &&
    t.closest("a[href], input, textarea, select, [contenteditable=true]") !==
      null
  );
}

/**
 * A row with a menu: right-click anywhere in it that is not a link or a
 * field, or press the Menu key while focus is inside it. Put a
 * <RowMenuButton /> in it for the same menu on a button, which phones
 * need.
 */
export function ContextRow({
  as: Tag = "div",
  items,
  label,
  className,
  children,
  ...rest
}: {
  as?: ElementType;
  items: MenuItem[];
  label: string;
  className?: string;
  children: ReactNode;
} & Record<string, unknown>) {
  const { at, open, close } = useMenu();
  const self = useRef<HTMLElement>(null);
  return (
    <RowContext.Provider value={{ items, label }}>
      <Tag
        ref={self}
        {...rest}
        data-menu-open={at ? "true" : undefined}
        className={className}
        onContextMenu={(e: React.MouseEvent) => {
          if (items.length === 0 || e.shiftKey || nativeTarget(e.target))
            return;
          e.preventDefault();
          open({ x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e: React.KeyboardEvent) => {
          if (
            items.length > 0 &&
            (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
          ) {
            e.preventDefault();
            const r = (e.target as HTMLElement).getBoundingClientRect();
            open({ x: r.left + 12, y: r.bottom + 4, keys: true });
          }
        }}
      >
        {children}
      </Tag>
      {at && <MenuPanel items={items} at={at} label={label} onClose={close} />}
    </RowContext.Provider>
  );
}

/** The "⋯" button for the row it sits in, with the row's menu. */
export function RowMenuButton({ className }: { className?: string }) {
  const row = useContext(RowContext);
  if (!row) return null;
  return (
    <MenuButton items={row.items} label={row.label} className={className} />
  );
}
