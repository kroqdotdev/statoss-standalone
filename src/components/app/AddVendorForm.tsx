"use client";

import { useId, useMemo, useState, useTransition } from "react";
import {
  addVendorComponents,
  readVendorPage,
  type ActionState,
} from "@/app/app/actions";
import { VENDORS } from "@/lib/vendor-catalog";
import { groupComponents } from "@/lib/vendor-catalog";
import type { VendorLookup } from "@/lib/vendors";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

const DOT: Record<"up" | "slow" | "down", string> = {
  up: "bg-up",
  slow: "bg-slow",
  down: "bg-fail",
};
const WORD: Record<"up" | "slow" | "down", string> = {
  up: "Operational",
  slow: "Degraded",
  down: "Down",
};

/** Something typed that could be a status page of its own, not a name in the list. */
function looksLikeAddress(text: string): boolean {
  return /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text.trim());
}

/**
 * Adds components that follow a vendor's status page, in two steps: find
 * the vendor (by name from the list, or by the address of its status page),
 * then tick the parts of it you depend on. The page is read when the vendor
 * is chosen, so the parts are picked from what is really there, with their
 * state right now, and nothing has to be typed the way the vendor spells it.
 */
export function AddVendorForm({
  pageId,
  groups,
}: {
  pageId: string;
  /** Group names already on the page, offered as suggestions. */
  groups: string[];
}) {
  const [query, setQuery] = useState("");
  const [vendor, setVendor] = useState<VendorLookup | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [reading, startReading] = useTransition();
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const groupListId = useId();
  const [state, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await addVendorComponents(prev, formData);
      if (result.ok) {
        setVendor(null);
        setQuery("");
        setPicked(new Set());
        setFilter("");
      }
      return result;
    },
    {},
  );

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q === ""
      ? VENDORS
      : VENDORS.filter(
          (v) => v.name.toLowerCase().includes(q) || v.url.includes(q),
        );
  }, [query]);

  const read = (input: string) =>
    startReading(async () => {
      setLookupError(null);
      const result = await readVendorPage(input);
      if ("error" in result) return setLookupError(result.error);
      setVendor(result);
      setPicked(new Set());
      setFilter("");
    });

  const toggle = (name: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });

  if (vendor === null)
    return (
      <div className="space-y-3">
        <div>
          <h2 className="text-[16px] font-medium">Follow a vendor</h2>
          <p className="text-muted mt-1 text-[13.5px] leading-relaxed">
            A component that takes its state from the vendor&apos;s own status
            page.
          </p>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const exact = matches.length === 1 ? matches[0].url : query;
            if (query.trim() !== "") read(exact);
          }}
          className="space-y-2"
        >
          <label className="block">
            <span className="label">Vendor</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="GitHub, or status.acme.com"
              spellCheck={false}
              autoCapitalize="none"
              className="field"
            />
          </label>
          <ul
            aria-label="Vendors"
            className="border-rule max-h-[13.5rem] overflow-y-auto rounded-lg border"
          >
            {looksLikeAddress(query) && (
              <li>
                <button
                  type="submit"
                  disabled={reading}
                  className="hover:bg-bg-sunken flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-[14.5px] pointer-coarse:min-h-11"
                >
                  <span>Read {query.trim().replace(/^https?:\/\//i, "")}</span>
                  <span className="text-muted text-[12.5px]">
                    a status page of its own
                  </span>
                </button>
              </li>
            )}
            {matches.map((v) => (
              <li key={v.url}>
                <button
                  type="button"
                  disabled={reading}
                  onClick={() => read(v.url)}
                  className="hover:bg-bg-sunken flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-[14.5px] pointer-coarse:min-h-11"
                >
                  <span>{v.name}</span>
                  <span className="text-muted truncate text-[12.5px]">
                    {new URL(v.url).host}
                  </span>
                </button>
              </li>
            ))}
            {matches.length === 0 && !looksLikeAddress(query) && (
              <li className="text-muted px-3 py-2 text-[13.5px]">
                Not in the list. Paste the address of its status page.
              </li>
            )}
          </ul>
          <p className="text-muted min-h-[1.25rem] text-[13.5px]" role="status">
            {reading ? "Reading the page" : ""}
            {!reading && lookupError ? (
              <span className="text-fail">{lookupError}</span>
            ) : null}
            {!reading && !lookupError && state.ok ? (state.message ?? "") : ""}
          </p>
        </form>
      </div>
    );

  const q = filter.trim().toLowerCase();
  const shown = vendor.components.filter(
    (c) =>
      q === "" ||
      c.name.toLowerCase().includes(q) ||
      (c.group ?? "").toLowerCase().includes(q),
  );
  const sections = groupComponents(shown);
  const count = picked.size;

  return (
    <form onSubmit={action} className="space-y-4">
      <input type="hidden" name="pageId" value={pageId} />
      <input type="hidden" name="vendorUrl" value={vendor.url} />
      <input type="hidden" name="vendorName" value={vendor.name} />
      {[...picked].map((name) => (
        <input key={name} type="hidden" name="pick" value={name} />
      ))}
      <div>
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-[16px] font-medium">{vendor.name}</h2>
          <button
            type="button"
            className="link text-[13.5px]"
            onClick={() => {
              setVendor(null);
              setPicked(new Set());
            }}
          >
            Another vendor
          </button>
        </div>
        <p className="text-muted mt-1 flex flex-wrap items-center gap-x-2 text-[13.5px]">
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${DOT[vendor.state]}`}
            />
            {WORD[vendor.state]} right now
          </span>
          <a
            href={vendor.url}
            target="_blank"
            rel="noreferrer"
            className="link"
          >
            {new URL(vendor.url).host}
          </a>
        </p>
        {vendor.incidents.slice(0, 2).map((i) => (
          <p key={i.url + i.name} className="mt-1 text-[13.5px]">
            Open incident:{" "}
            <a href={i.url} target="_blank" rel="noreferrer" className="link">
              {i.name}
            </a>
          </p>
        ))}
      </div>

      {/* min-w-0: a fieldset otherwise refuses to be narrower than its longest name. */}
      <fieldset className="min-w-0 space-y-2">
        <legend className="label flex w-full items-baseline justify-between">
          <span>What do you depend on?</span>
          {count > 0 && (
            <span className="text-muted font-normal">{count} ticked</span>
          )}
        </legend>
        {vendor.components.length > 10 && (
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Filter ${vendor.components.length} components`}
            aria-label="Filter components"
            className="field"
          />
        )}
        {/* relative: what is absolutely positioned inside must stay inside the scroll box. */}
        <div className="border-rule relative max-h-[17rem] overflow-y-auto rounded-lg border py-1">
          {q === "" && (
            <label className="hover:bg-bg-sunken flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[14.5px] pointer-coarse:min-h-11">
              <input
                type="checkbox"
                checked={picked.has("")}
                onChange={(e) => toggle("", e.target.checked)}
                className="size-4 accent-[var(--brand)]"
              />
              <span className="flex-1">The whole page</span>
              <span
                aria-hidden="true"
                className={`size-1.5 rounded-full ${DOT[vendor.state]}`}
              />
            </label>
          )}
          {sections.map((section, n) => (
            <div key={`${section.group ?? ""}-${n}`}>
              {section.group && (
                <p className="display-sm text-muted px-3 pt-2 pb-0.5 text-[14.5px]">
                  {section.group}
                </p>
              )}
              {section.items.map((c) => (
                <label
                  key={c.name}
                  className="hover:bg-bg-sunken flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[14.5px] pointer-coarse:min-h-11"
                >
                  <input
                    type="checkbox"
                    checked={picked.has(c.name)}
                    onChange={(e) => toggle(c.name, e.target.checked)}
                    className="size-4 accent-[var(--brand)]"
                  />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  <span
                    role="img"
                    aria-label={WORD[c.state]}
                    title={WORD[c.state]}
                    className={`size-1.5 shrink-0 rounded-full ${DOT[c.state]}`}
                  />
                </label>
              ))}
            </div>
          ))}
          {shown.length === 0 && q !== "" && (
            <p className="text-muted px-3 py-2 text-[13.5px]">
              Nothing on the page matches.
            </p>
          )}
        </div>
      </fieldset>

      <label className="block">
        <span className="label">Group on your page</span>
        <input
          name="groupName"
          maxLength={60}
          list={groupListId}
          className="field"
        />
        <datalist id={groupListId}>
          {groups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <span className="hint">
          Empty puts them under Third-party services.
        </span>
      </label>

      <div className="flex flex-col gap-3">
        <button
          type="submit"
          disabled={pending || count === 0}
          className="btn-primary"
        >
          {pending
            ? "Adding"
            : count === 0
              ? "Tick what to follow"
              : count === 1
                ? "Add component"
                : `Add ${count} components`}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
