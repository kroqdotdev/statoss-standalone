"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  deleteProject,
  moveAppTo,
  movePageTo,
  saveProject,
} from "@/app/app/projects/[projectId]/settings/actions";
import { MARK_HUES, markLetters, type MarkHue } from "@/lib/app-mark";
import { AppMark } from "../AppMark";
import { ConfirmButton } from "../ConfirmButton";
import { FormMessage } from "../FormMessage";
import { useFormAction } from "../useFormAction";

const HUE_NAME: Record<MarkHue, string> = {
  teal: "Teal",
  blue: "Blue",
  pink: "Pink",
  olive: "Olive",
  purple: "Purple",
  grey: "Grey",
};

/** A project's name, slug and colour. Read-only for anyone but the owner and admins. */
export function ProjectGeneralForm({
  project,
  canEdit,
}: {
  project: { id: string; name: string; slug: string; hue: MarkHue };
  canEdit: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveProject, {});
  const [name, setName] = useState(project.name);
  // The marks show the letters the name gives, as it is typed.
  const letters = markLetters(name);
  return (
    <form onSubmit={action}>
      <input type="hidden" name="projectId" value={project.id} />
      <fieldset
        disabled={!canEdit}
        className="m-0 min-w-0 space-y-5 border-0 p-0"
      >
        <label className="block">
          <span className="label">Name</span>
          <input
            name="name"
            className="field"
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            required
          />
        </label>
        <label className="block">
          <span className="label">Slug</span>
          <input
            name="slug"
            className="field font-mono"
            maxLength={40}
            defaultValue={project.slug}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            required
          />
          <span className="hint">The project&apos;s name in the API.</span>
        </label>
        <fieldset className="m-0 min-w-0 border-0 p-0">
          <legend className="label">Colour</legend>
          <div className="flex flex-wrap gap-2">
            {MARK_HUES.map((hue) => (
              <label
                key={hue}
                className="border-rule has-[:checked]:border-brand has-[:checked]:bg-brand-tint has-[:focus-visible]:outline-brand flex cursor-pointer items-center gap-2 rounded-lg border py-1.5 pr-3 pl-1.5 text-[14px] has-[:disabled]:cursor-default has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2"
              >
                <input
                  type="radio"
                  name="hue"
                  value={hue}
                  defaultChecked={hue === project.hue}
                  className="sr-only"
                />
                <AppMark mark={{ letters, hue }} size="lg" />
                {HUE_NAME[hue]}
              </label>
            ))}
          </div>
        </fieldset>
        {canEdit && (
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button type="submit" className="btn-primary" disabled={pending}>
              Save
            </button>
            <FormMessage state={state} />
          </div>
        )}
      </fieldset>
    </form>
  );
}

/**
 * Moves an app or a status page to another of the team's projects: pick
 * the project, then Move. A page takes the apps on it along.
 */
export function MoveForm({
  kind,
  id,
  name,
  targets,
}: {
  kind: "app" | "page";
  id: string;
  name: string;
  /** The team's other projects. */
  targets: Array<{ id: string; name: string }>;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    kind === "app" ? moveAppTo : movePageTo,
    {},
  );
  const [to, setTo] = useState("");
  return (
    <form onSubmit={action} className="min-w-0">
      <input
        type="hidden"
        name={kind === "app" ? "appId" : "pageId"}
        value={id}
      />
      <div className="flex items-center gap-2">
        <select
          name="projectId"
          aria-label={`Move ${name} to`}
          className="field w-auto max-w-[11rem] min-w-0 py-1.5 text-[13.5px] pointer-coarse:py-2.5"
          value={to}
          onChange={(e) => setTo(e.target.value)}
        >
          <option value="">Move to</option>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="btn-secondary btn-sm"
          disabled={pending || to === ""}
        >
          Move
        </button>
      </div>
      {kind === "page" && to !== "" && (
        <p className="text-muted mt-1.5 text-[13px]">Its apps move with it.</p>
      )}
      {state.error && (
        <div className="mt-1.5">
          <FormMessage state={state} />
        </div>
      )}
    </form>
  );
}

/** Removes a project that holds nothing; the first click asks. */
export function RemoveProjectForm({
  projectId,
  name,
  onCall = false,
}: {
  projectId: string;
  name: string;
  /** Its on-call holds sources or alerts, which go with it. */
  onCall?: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    deleteProject,
    {},
  );
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="projectId" value={projectId} />
      <ConfirmButton
        question={
          onCall
            ? `Remove ${name}, with its on-call sources, the alert rules on them and its alerts?`
            : `Remove ${name}?`
        }
        disabled={pending}
        label={`Remove ${name}`}
        className="btn-danger"
      >
        Remove project
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}
