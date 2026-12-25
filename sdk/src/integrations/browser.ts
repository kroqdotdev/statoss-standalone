import type { Client } from "../client.js";
import { isObject, safely, scrubUrl } from "../utils.js";

type HistoryMethod = (this: unknown, ...args: unknown[]) => unknown;

interface Win {
  location?: { href?: string; origin?: string };
  history?: Record<string, unknown>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  document?: {
    addEventListener?: (
      type: string,
      listener: (event: unknown) => void,
      options?: unknown,
    ) => void;
    removeEventListener?: (
      type: string,
      listener: (event: unknown) => void,
      options?: unknown,
    ) => void;
  };
}

function relative(url: string, origin: string | undefined): string {
  const clean = scrubUrl(url);
  return origin && clean.startsWith(`${origin}/`)
    ? clean.slice(origin.length)
    : clean;
}

/** Breadcrumbs for pushState, replaceState and popstate. */
export function installNavigation(client: Client): (() => void) | undefined {
  const w = globalThis as unknown as Win;
  const history = w.history;
  if (!history || !w.location) return undefined;
  let last = safely(() => w.location?.href) ?? "";

  const record = () => {
    const to = safely(() => w.location?.href);
    if (typeof to !== "string" || to === last) return;
    const origin = safely(() => w.location?.origin);
    const from = last;
    last = to;
    client.addBreadcrumb(
      {
        category: "navigation",
        data: { from: relative(from, origin), to: relative(to, origin) },
      },
      { from, to },
    );
  };

  const restore: (() => void)[] = [];
  for (const name of ["pushState", "replaceState"]) {
    const original = history[name];
    if (typeof original !== "function") continue;
    const fn = original as HistoryMethod;
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const result = fn.apply(this, args);
      safely(record);
      return result;
    };
    history[name] = wrapper;
    restore.push(() => {
      if (history[name] === wrapper) history[name] = original;
    });
  }
  w.addEventListener?.("popstate", record);
  return () => {
    for (const undo of restore) undo();
    safely(() => w.removeEventListener?.("popstate", record));
  };
}

interface ElementLike {
  tagName?: unknown;
  id?: unknown;
  className?: unknown;
  parentElement?: unknown;
  getAttribute?: (name: string) => string | null;
}

const ATTRIBUTES = ["name", "type", "title", "alt", "aria-label"];
const MAX_SELECTOR = 80;
const MAX_DEPTH = 5;

function describeElement(el: ElementLike): string {
  if (typeof el.tagName !== "string") return "";
  let out = el.tagName.toLowerCase();
  if (typeof el.id === "string" && el.id) out += `#${el.id}`;
  if (typeof el.className === "string" && el.className.trim()) {
    out += el.className
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .map((c) => `.${c}`)
      .join("");
  }
  for (const attr of ATTRIBUTES) {
    const value = safely(() => el.getAttribute?.(attr));
    if (typeof value === "string" && value)
      out += `[${attr}="${value.slice(0, 30)}"]`;
  }
  return out;
}

/** A short CSS-like path to an element, such as `div#app > button.buy[type="submit"]`. */
export function selectorFor(target: unknown): string {
  const parts: string[] = [];
  let el: unknown = target;
  let length = 0;
  for (let depth = 0; isObject(el) && depth < MAX_DEPTH; depth++) {
    const part = describeElement(el as ElementLike);
    if (!part || part === "html") break;
    if (parts.length > 0 && length + part.length + 3 > MAX_SELECTOR) break;
    parts.unshift(part);
    length += part.length + 3;
    el = (el as ElementLike).parentElement;
  }
  return parts.join(" > ");
}

/** A breadcrumb per click, once a second at most for the same element. */
export function installClicks(client: Client): (() => void) | undefined {
  const doc = (globalThis as unknown as Win).document;
  if (!doc || typeof doc.addEventListener !== "function") return undefined;
  let lastTarget: unknown;
  let lastTime = 0;
  const onClick = (event: unknown) => {
    safely(() => {
      const target = isObject(event) ? event.target : undefined;
      if (!isObject(target)) return;
      const time = Date.now();
      if (target === lastTarget && time - lastTime < 1000) return;
      lastTarget = target;
      lastTime = time;
      const selector = selectorFor(target);
      if (selector)
        client.addBreadcrumb(
          { category: "ui.click", message: selector },
          { event },
        );
    });
  };
  const options = { capture: true, passive: true };
  doc.addEventListener("click", onClick, options);
  return () => {
    safely(() => doc.removeEventListener?.("click", onClick, options));
  };
}
