"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { signOut } from "@/lib/auth-client";

/**
 * The person row at the foot of the sidebar, and the menu it opens: the
 * account's common pages, the docs and signing out.
 */

function initials(name: string): string {
  const parts = name
    .replace(/@.*/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}

const ITEM =
  "flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[14px] pointer-coarse:min-h-11 hover:bg-hover focus-visible:bg-hover";

function Rule() {
  return <div className="bg-rule mx-0.5 my-1 h-px" />;
}

export function PersonMenu({
  userName,
  email,
}: {
  userName: string;
  email: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);

  // A new page closes it.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    if (focusFirst.current)
      panel.current?.querySelector<HTMLElement>("a, button")?.focus();
    const away = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) close(false);
    };
    // Escape closes the menu only, not the phone sheet it sits in.
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close(true);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [open, close]);

  const move = (e: React.KeyboardEvent) => {
    if (!open) return;
    const all = Array.from(
      panel.current?.querySelectorAll<HTMLElement>("a, button") ?? [],
    );
    const at = all.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (at + 1) % all.length;
    else if (e.key === "ArrowUp")
      next = at < 0 ? all.length - 1 : (at - 1 + all.length) % all.length;
    else if (e.key === "Home" && at >= 0) next = 0;
    else if (e.key === "End" && at >= 0) next = all.length - 1;
    if (next < 0) return;
    e.preventDefault();
    all[next]?.focus();
  };

  const showEmail = email !== "" && email !== userName;

  return (
    <div
      ref={wrap}
      className="relative pt-2"
      onKeyDown={move}
      // Focus leaving the row and the menu closes it.
      onBlur={(e) => {
        if (open && !wrap.current?.contains(e.relatedTarget as Node))
          close(false);
      }}
    >
      <button
        ref={button}
        type="button"
        aria-label={`${userName}, account`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={(e) => {
          if (open) {
            close(false);
            return;
          }
          // From the keyboard, focus goes to the first item.
          focusFirst.current = e.detail === 0;
          setOpen(true);
        }}
        className={`flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left transition-colors pointer-coarse:min-h-11 ${
          open ? "bg-bg shadow-[inset_0_0_0_1px_var(--rule)]" : "hover:bg-hover"
        }`}
      >
        <span
          aria-hidden="true"
          className="bg-brand-tint text-brand grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-semibold"
        >
          {initials(userName)}
        </span>
        <span className="min-w-0 flex-1 truncate text-[14px]">{userName}</span>
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="text-muted size-4 shrink-0"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8 9.5 12 5.5l4 4M8 14.5l4 4 4-4" />
        </svg>
      </button>

      {open && (
        <div
          ref={panel}
          id={panelId}
          // A click on its text keeps focus inside, so it stays open.
          tabIndex={-1}
          className={`person-menu border-rule bg-bg-raised fixed inset-x-2 bottom-2 z-[60] max-h-[calc(100dvh-1rem)] overflow-y-auto rounded-[10px] border p-1.5 shadow-[var(--shadow-deep)] outline-none motion-safe:animate-[chat-in_150ms_ease-out] lg:absolute lg:inset-x-auto lg:bottom-[calc(100%+6px)] lg:left-0 lg:max-h-[calc(100dvh-5.5rem)] lg:w-[21rem]`}
        >
          <div className="flex items-center gap-2.5 px-2 pt-2 pb-2.5">
            <span
              aria-hidden="true"
              className="bg-brand-tint text-brand grid size-[34px] shrink-0 place-items-center rounded-full text-[13px] font-semibold"
            >
              {initials(userName)}
            </span>
            <div className="min-w-0">
              <p className="truncate text-[15px] leading-tight font-semibold">
                {userName}
              </p>
              {showEmail && (
                <p className="text-muted truncate text-[13px]">{email}</p>
              )}
            </div>
          </div>
          <Rule />
          <ul>
            <li>
              <Link href="/app/account" className={ITEM}>
                Profile
              </Link>
            </li>
            <li>
              <Link href="/app/account/team" className={ITEM}>
                Members
              </Link>
            </li>
            <li>
              <Link href="/app/account/keys" className={ITEM}>
                API keys
              </Link>
            </li>
          </ul>
          <Rule />
          <ul>
            <li>
              <a href="/docs" target="_blank" rel="noreferrer" className={ITEM}>
                Docs
                <svg
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  className="text-muted size-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M8 6h10v10M18 6 6 18" />
                </svg>
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </li>
            <li>
              <button
                type="button"
                className={ITEM}
                onClick={async () => {
                  await signOut();
                  router.push("/");
                  router.refresh();
                }}
              >
                Sign out
              </button>
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}
