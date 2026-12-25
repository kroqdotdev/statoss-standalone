"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  dropKeyFromMenu,
  newApp,
  newKey,
  removeApp,
  saveApp,
  saveErrorsShare,
  saveKeyProtection,
  type KeyProtectionState,
} from "@/app/app/apps/actions";
import { ConfirmButton } from "./ConfirmButton";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { useFormAction } from "./useFormAction";

interface Choice {
  id: string;
  name: string;
}

/** A platform to pick, with its mark where the page drew one. */
interface PlatformChoice extends Choice {
  /** The platform's mark, drawn on the server: its paths stay out of the browser's code. */
  mark?: ReactNode;
}

function PlatformPicker({
  platforms,
  current,
}: {
  platforms: PlatformChoice[];
  current: string | null;
}) {
  return (
    <fieldset>
      <legend className="label">Platform</legend>
      <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {platforms.map((p) => (
          <label
            key={p.id}
            className="border-rule has-[:checked]:border-brand has-[:checked]:bg-brand-tint flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-[14px]"
          >
            <input
              type="radio"
              name="platform"
              value={p.id}
              defaultChecked={p.id === current}
              className="sr-only"
            />
            {p.mark && <span className="text-muted flex">{p.mark}</span>}
            {p.name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function PageSelect({
  pages,
  current,
}: {
  pages: Choice[];
  current: string | null;
}) {
  return (
    <label className="block">
      <span className="label">Status page</span>
      <select name="pageId" className="field" defaultValue={current ?? ""}>
        <option value="">None</option>
        {pages.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function NewAppForm({
  platforms,
  pages,
  projects,
  project,
}: {
  platforms: PlatformChoice[];
  /** The team's status pages, each with the project it is in. */
  pages: Array<Choice & { projectId: string | null }>;
  projects: Choice[];
  /** The project chosen to start with; null is a new one. */
  project: string | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(newApp, {});
  const [projectId, setProjectId] = useState(project ?? "");
  // An app shows on a page of its own project; a new project has none yet.
  const own = pages.filter(
    (p) => projectId !== "" && p.projectId === projectId,
  );
  return (
    <form onSubmit={action} className="space-y-5">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          placeholder="Checkout API"
          required
        />
      </label>
      <label className="block">
        <span className="label">Project</span>
        <select
          name="projectId"
          className="field"
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
        >
          <option value="">A new project</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <PlatformPicker
        platforms={platforms}
        current={platforms[0]?.id ?? null}
      />
      {own.length > 0 && (
        // Chosen afresh for each project: its pages are not another's.
        <PageSelect key={projectId} pages={own} current={null} />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary" disabled={pending}>
          Create app
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** An app's settings as one form: name, slug, repository, platform, page and, without on-call, issue emails. */
export function AppSettingsForm({
  app,
  platforms,
  pages,
}: {
  app: {
    id: string;
    name: string;
    slug: string;
    repository: string | null;
    platform: string | null;
    pageId: string | null;
  };
  platforms: PlatformChoice[];
  pages: Choice[];
  /** With on-call off: whether issues are emailed, and to whom. */
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveApp, {});
  return (
    <form onSubmit={action} className="space-y-5">
      <input type="hidden" name="appId" value={app.id} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          defaultValue={app.name}
          required
        />
      </label>
      <label className="block">
        <span className="label">Slug</span>
        <input
          name="slug"
          className="field font-mono"
          maxLength={40}
          defaultValue={app.slug}
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          required
        />
      </label>
      <label className="block">
        <span className="label">Repository</span>
        <input
          id="repository"
          name="repository"
          className="field font-mono"
          maxLength={200}
          defaultValue={app.repository ?? ""}
          placeholder="owner/name"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
        />
        <span className="hint">
          GitHub owner and name. Opens this project in T3 Code, Claude Code and
          Codex.
        </span>
      </label>
      <PlatformPicker platforms={platforms} current={app.platform} />
      <PageSelect pages={pages} current={app.pageId} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/**
 * One live key's allowed websites and events a minute, saved together:
 * who may use the key from a web page, and how much it may send.
 */
export function KeyProtectionForm({
  appId,
  keyValue,
  label,
  websites,
  rate,
  rateMin,
  rateMax,
}: {
  appId: string;
  keyValue: string;
  label: string;
  websites: string[];
  rate: number;
  rateMin: number;
  rateMax: number;
}) {
  const [state, action, pending] = useFormAction<KeyProtectionState>(
    saveKeyProtection,
    {},
  );
  // The box shows what was typed until a save answers, then the list as it
  // is kept: cleaned, in lower case, without repeats.
  const [text, setText] = useState(websites.join("\n"));
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state.websites) setText(state.websites.join("\n"));
  }
  return (
    <form onSubmit={action} className="space-y-4">
      <input type="hidden" name="appId" value={appId} />
      <input type="hidden" name="key" value={keyValue} />
      <p className="flex flex-wrap items-baseline gap-x-2 text-[14.5px]">
        <span className="font-medium">{label}</span>
        <code className="text-muted text-[12.5px]">
          ending {keyValue.slice(-6)}
        </code>
      </p>
      <label className="block">
        <span className="label">Allowed websites</span>
        <textarea
          name="websites"
          rows={3}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          className="field font-mono text-[13.5px]"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"example.com\n*.example.com"}
        />
        <span className="hint">
          One a line. *.example.com covers the sites below example.com. Empty
          allows any website.
        </span>
      </label>
      <label className="block">
        <span className="label">Events a minute</span>
        <input
          name="ratePerMinute"
          type="number"
          min={rateMin}
          max={rateMax}
          step={1}
          className="field w-32"
          defaultValue={rate}
          required
        />
        <span className="hint">
          {rateMin} to {rateMax.toLocaleString("en")}. The key is refused past
          it until the minute is up.
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** The share of the team's monthly errors one app may use, in percent. */
export function ErrorsShareForm({
  appId,
  share,
  min,
  max,
  hint,
}: {
  appId: string;
  share: number;
  min: number;
  max: number;
  /** What the saved share comes to, in words. */
  hint: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    saveErrorsShare,
    {},
  );
  return (
    <form onSubmit={action} className="space-y-4">
      <input type="hidden" name="appId" value={appId} />
      <label className="block">
        <span className="label">Share of the team&apos;s monthly errors</span>
        <span className="flex items-center gap-2 text-[14.5px]">
          <input
            name="share"
            type="number"
            min={min}
            max={max}
            step={1}
            className="field w-24"
            defaultValue={share}
            required
          />
          %
        </span>
        <span className="hint">{hint}</span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** One key: its label, its DSN, Copy at the right, and the menu to revoke it. */
export function KeyRow({
  appId,
  keyValue,
  dsn,
  label,
  revoked,
  manager,
  protection,
}: {
  appId: string;
  keyValue: string;
  dsn: string;
  label: string;
  revoked: boolean;
  manager: boolean;
  /** Where the key works and how much it may send, in one line. */
  protection: string;
}) {
  const menu: MenuItem[] = revoked
    ? []
    : [
        {
          label: "Copy the DSN",
          onSelect: () => {
            navigator.clipboard.writeText(dsn).catch(() => undefined);
          },
        },
        ...(manager
          ? [
              {
                label: "Allowed websites and rate",
                href: `/app/apps/${appId}/settings#keys`,
              } as const,
              { separator: true } as const,
              {
                label: "Revoke",
                action: dropKeyFromMenu,
                fields: { appId, key: keyValue },
                confirm: `Revoke ${label}? Events sent with it are refused.`,
                danger: true,
              },
            ]
          : []),
      ];
  return (
    <ContextRow
      as="li"
      items={menu}
      label={`More for ${label}`}
      className="data-[menu-open=true]:bg-surface-hover flex items-center gap-3 px-4 py-3 lg:px-5"
    >
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 text-[14.5px]">
          <span className="font-medium">{label}</span>
          {revoked && (
            <span className="chip bg-bg-sunken text-muted">Revoked</span>
          )}
        </p>
        <code
          className={`text-muted mt-0.5 block text-[12.5px] break-all ${revoked ? "line-through" : ""}`}
        >
          {dsn}
        </code>
        {!revoked && (
          <p className="text-muted mt-0.5 text-[13px]">{protection}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {!revoked && <CopyButton text={dsn} name={`Copy ${label}`} />}
        <RowMenuButton />
      </div>
    </ContextRow>
  );
}

export function AddKeyForm({ appId }: { appId: string }) {
  const [state, action, pending] = useFormAction<ActionState>(newKey, {});
  return (
    <form onSubmit={action} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="appId" value={appId} />
      <label className="block min-w-0 flex-1 basis-48">
        <span className="label">Label</span>
        <input
          name="label"
          className="field"
          maxLength={60}
          placeholder="Staging"
        />
      </label>
      <button type="submit" className="btn-secondary" disabled={pending}>
        Add key
      </button>
      <FormMessage state={state} />
    </form>
  );
}

export function DeleteAppForm({
  appId,
  name,
}: {
  appId: string;
  name: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(removeApp, {});
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="appId" value={appId} />
      <ConfirmButton
        question={`Remove ${name} and its keys?`}
        disabled={pending}
        label={`Remove ${name}`}
        className="btn-danger"
      >
        Remove app
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

/**
 * Looks again every few seconds while the app waits for its first error,
 * so "Error received" shows without a reload.
 */
export function WaitForFirstError({ received }: { received: boolean }) {
  const router = useRouter();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (received || tries > 360) return;
    const t = setTimeout(() => {
      router.refresh();
      setTries((n) => n + 1);
    }, 5000);
    return () => clearTimeout(t);
  }, [received, tries, router]);
  return null;
}
