"use client";

import { useEffect, useState } from "react";
import { readVendorPage } from "@/app/app/actions";
import { vendorName } from "@/lib/vendor-catalog";
import { groupComponents } from "@/lib/vendor-catalog";
import type { VendorLookup } from "@/lib/vendors";

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Which part of its vendor's page a component follows, picked from the
 * page as it is now. While the page is being read, or when it cannot be,
 * the saved choice stays as it is. A tick lets the component go: it keeps
 * its place, its incidents and its subscribers, and its state is set by hand.
 */
export function VendorComponentSelect({
  vendorUrl,
  value,
}: {
  vendorUrl: string;
  /** The vendor's component by name, or null for the whole page. */
  value: string | null;
}) {
  const [vendor, setVendor] = useState<VendorLookup | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [choice, setChoice] = useState(value ?? "");
  const [stop, setStop] = useState(false);
  useEffect(() => {
    let gone = false;
    readVendorPage(vendorUrl).then((result) => {
      if (gone) return;
      if ("error" in result) return setProblem(result.error);
      setVendor(result);
      // The saved name in the vendor's own spelling, so it is found in the list.
      setChoice(
        (now) => result.components.find((c) => same(c.name, now))?.name ?? now,
      );
    });
    return () => {
      gone = true;
    };
  }, [vendorUrl]);

  const listed =
    choice === "" ||
    (vendor?.components.some((c) => c.name === choice) ?? false);
  const sections = groupComponents(vendor?.components ?? []).map((g) => ({
    group: g.group,
    names: g.items.map((c) => c.name),
  }));

  return (
    <div className="space-y-2">
      {/* Sent empty, the vendor fields clear and the component is set by hand. */}
      <input type="hidden" name="vendorUrl" value={stop ? "" : vendorUrl} />
      <label className="block">
        <span className="label">
          Follows {vendor?.name ?? vendorName(vendorUrl)}
        </span>
        <select
          name="vendorComponent"
          className="field"
          value={choice}
          disabled={stop}
          onChange={(e) => setChoice(e.target.value)}
        >
          <option value="">The whole page</option>
          {!listed && (
            <option value={choice}>
              {choice}
              {vendor === null ? "" : " (not on the page any more)"}
            </option>
          )}
          {sections.map((section, n) =>
            section.group ? (
              <optgroup key={`${section.group}-${n}`} label={section.group}>
                {section.names.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </optgroup>
            ) : (
              section.names.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))
            ),
          )}
        </select>
        {problem && <span className="hint">{problem}</span>}
      </label>
      <label className="flex items-center gap-2 text-[13.5px]">
        <input
          type="checkbox"
          checked={stop}
          onChange={(e) => setStop(e.target.checked)}
          className="size-4 accent-[var(--brand)]"
        />
        Stop following and set the state by hand
      </label>
    </div>
  );
}
