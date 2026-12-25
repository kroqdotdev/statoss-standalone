"use client";

import { useRef, useState } from "react";
import {
  createEmptyProject,
  createPage,
  type ActionState,
} from "@/app/app/actions";
import { siteName } from "@/lib/address";
import { normalizeSlug } from "@/lib/slug";
import { FormMessage } from "./FormMessage";
import { ProbeUrl } from "./ProbeUrl";
import { useFormAction } from "./useFormAction";

/**
 * A new page from one address: the site to check names the page and its
 * address as it is typed, a test check runs on the spot, and the page is
 * made with that site as its first monitor. The name and address can be
 * changed before it is made; with no site, the page starts empty. With no
 * project named, the page starts a project of its name.
 */
export function NewPageForm({
  addressPrefix,
  addressSuffix,
  projectId = null,
}: {
  addressPrefix: string;
  addressSuffix: string;
  /** The project the page joins; null starts a new one. */
  projectId?: string | null;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useFormAction<ActionState>(createPage, {});
  const [url, setUrl] = useState("");
  const [typedName, setName] = useState<string | null>(null);
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  // The name follows the site until the owner types one of their own.
  const name = typedName ?? siteName(url);
  const shownSlug = slugTouched ? slug : normalizeSlug(name);

  return (
    <form ref={form} onSubmit={action} className="mt-8 space-y-6">
      {projectId && <input type="hidden" name="projectId" value={projectId} />}
      <div className="space-y-2">
        <label className="block">
          <span className="label">Site to check</span>
          <input
            name="url"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            className="field"
            placeholder="northwind.com"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <span className="hint">
            A website or an API. It becomes the first monitor, and more can be
            added next. Leave it empty to start with none.
          </span>
        </label>
        {url.trim() !== "" && <ProbeUrl form={form} resetKey={url} />}
      </div>
      <label className="block">
        <span className="label">Page name</span>
        <input
          name="name"
          required
          maxLength={80}
          autoComplete="off"
          className="field"
          placeholder="Northwind"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {!projectId && (
          <span className="hint">The project and its status page.</span>
        )}
      </label>
      <div>
        <label className="label" htmlFor="slug">
          Address
        </label>
        <div className="bg-bg-raised focus-within:border-ink flex items-stretch rounded-lg border border-[var(--field-border)] transition-[border-color,box-shadow] focus-within:shadow-[0_0_0_3px_var(--up-soft)]">
          <span className="border-rule bg-bg-sunken text-muted flex items-center rounded-l-lg border-r px-3 text-[14.5px]">
            {addressPrefix}
          </span>
          <input
            id="slug"
            name="slug"
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            className="placeholder:text-faint min-w-0 flex-1 bg-transparent px-3 py-2.5 text-[15px] outline-none"
            placeholder="northwind"
            value={shownSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(normalizeSlug(e.target.value));
            }}
          />
          {addressSuffix && (
            <span className="border-rule bg-bg-sunken text-muted flex items-center rounded-r-lg border-l px-3 text-[14.5px]">
              {addressSuffix}
            </span>
          )}
        </div>
      </div>
      <div className="border-rule bg-bg rounded-xl border p-4">
        <p className="display-sm mt-1 flex items-center gap-2.5 text-[1.8rem]">
          <span aria-hidden="true" className="bg-up size-2.5 rounded-full" />
          {name.trim() || "Northwind"} is up.
        </p>
      </div>
      <FormMessage state={state} />
      <button type="submit" disabled={pending} className="btn-primary btn-lg">
        {pending
          ? "Creating"
          : url.trim() !== ""
            ? "Create the page"
            : "Create and add monitors"}
      </button>
    </form>
  );
}

/** A project by name alone, where the server has no room for another status page. */
export function NewProjectForm() {
  const [state, action, pending] = useFormAction<ActionState>(
    createEmptyProject,
    {},
  );
  return (
    <form onSubmit={action} className="mt-8 space-y-6">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          required
          maxLength={80}
          autoComplete="off"
          autoFocus
          className="field"
          placeholder="Northwind"
        />
      </label>
      <FormMessage state={state} />
      <button type="submit" disabled={pending} className="btn-primary btn-lg">
        {pending ? "Creating" : "Create the project"}
      </button>
    </form>
  );
}
