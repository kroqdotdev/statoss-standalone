"use client";

import { useEffect, useId, useRef, useState } from "react";

/**
 * A button that opens a short list of actions, for changes that should not
 * fire while someone arrows through a select (the Views menu in
 * SavedViews.tsx is the pattern). Choosing closes it and puts focus back on
 * the button; so does Escape; a click or Tab away closes it too. Arrow
 * keys move between the choices.
 */

export interface MenuChoice {
  value: string;
  label: string;
  /** The choice that holds now. */
  current?: boolean;
}

export function ActionMenu({
  label,
  choices,
  onChoose,
  disabled = false,
  className = "btn-secondary btn-sm",
}: {
  /** What the button says. */
  label: string;
  choices: MenuChoice[];
  onChoose: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [alignEnd, setAlignEnd] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLUListElement>(null);
  const id = useId();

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

  // A menu that turns busy while sending takes its list with it.
  const shown = open && !disabled;

  const items = () =>
    Array.from(panel.current?.querySelectorAll<HTMLElement>("button") ?? []);
  const show = (first: boolean) => {
    // Against the right edge when the list would run off the screen.
    const r = box.current?.getBoundingClientRect();
    setAlignEnd(r ? r.left + 256 > window.innerWidth - 8 : false);
    setOpen(true);
    if (first)
      requestAnimationFrame(() => {
        const all = items();
        (all.find((b) => b.dataset.current === "true") ?? all[0])?.focus();
      });
  };

  return (
    <div
      ref={box}
      className="relative"
      onBlur={(e) => {
        // Tab out of the menu closes it.
        if (open && !box.current?.contains(e.relatedTarget as Node | null))
          setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        aria-haspopup="true"
        aria-expanded={shown}
        aria-controls={shown ? id : undefined}
        // Not `disabled`: a disabled button drops focus, and the button is
        // where focus returns once a choice has been sent.
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled) return;
          if (open) setOpen(false);
          else show(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !disabled) {
            e.preventDefault();
            show(true);
          }
        }}
        className={`${className} ${disabled ? "opacity-60" : ""}`}
      >
        {label}
        <span aria-hidden="true" className="text-muted ml-1.5">
          ▾
        </span>
      </button>
      {shown && (
        <ul
          ref={panel}
          id={id}
          aria-label={label}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            const all = items();
            const at = all.indexOf(document.activeElement as HTMLElement);
            const step = e.key === "ArrowDown" ? 1 : -1;
            all[(at + step + all.length) % all.length]?.focus();
          }}
          className={`border-rule bg-bg-raised absolute z-30 mt-1 max-h-[16rem] w-[min(16rem,calc(100vw-2rem))] animate-[rise-in_140ms_var(--ease-out)] overflow-y-auto rounded-xl border p-1.5 shadow-[var(--shadow)] ${
            alignEnd ? "right-0" : "left-0"
          }`}
        >
          {choices.map((c) => (
            <li key={c.value}>
              <button
                type="button"
                data-current={c.current ? "true" : undefined}
                aria-current={c.current ? "true" : undefined}
                onClick={() => {
                  setOpen(false);
                  button.current?.focus();
                  onChoose(c.value);
                }}
                className={`block w-full rounded-md px-2.5 py-1.5 text-left text-[14px] pointer-coarse:min-h-11 ${
                  c.current ? "bg-brand-tint font-medium" : "hover:bg-hover"
                }`}
              >
                {c.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
