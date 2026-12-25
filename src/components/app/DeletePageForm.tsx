"use client";

import { useState } from "react";

/** Deleting frees the address for anyone, so the name has to be typed first. */
export function DeletePageForm({
  pageId,
  name,
  rules = 0,
  action,
}: {
  pageId: string;
  name: string;
  /** Issue and log alert rules that send to the page; they are deleted with it. */
  rules?: number;
  action: (formData: FormData) => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const ready = typed.trim() === name;
  return (
    <form action={action} className="mt-4 space-y-3">
      <input type="hidden" name="pageId" value={pageId} />
      {rules > 0 && (
        <p className="text-[13.5px]">
          {rules} alert {rules === 1 ? "rule sends" : "rules send"} to this page
          and {rules === 1 ? "is" : "are"} deleted with it.
        </p>
      )}
      <label className="block max-w-[20rem]">
        <span className="label">Type the page name to confirm</span>
        <input
          className="field"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={name}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <button type="submit" disabled={!ready} className="btn-danger">
        Delete {name}
      </button>
    </form>
  );
}
