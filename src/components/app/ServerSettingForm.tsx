"use client";

import { useId } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  resetServerSetting,
  saveServerSetting,
} from "@/app/app/server/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** One setting as the Server screen draws it; the page reads it on the server. */
export interface SettingRow {
  key: string;
  label: string;
  help: string;
  env: string;
  type: "int" | "bool" | "text" | "list" | "choice";
  /** The value now, as the field shows it: a list one per line. */
  value: string;
  /** The default, as the field would show it. */
  defaultValue: string;
  origin: "environment" | "file" | "dashboard" | "default";
  min?: number;
  max?: number;
  choices?: readonly string[];
}

const ORIGIN: Record<SettingRow["origin"], string> = {
  environment: "Set in the environment",
  file: "Set in config.yaml",
  dashboard: "Set here",
  default: "Default",
};

function Field({ row, id }: { row: SettingRow; id: string }) {
  switch (row.type) {
    case "bool":
      return (
        <label className="flex items-center gap-2.5 text-[14.5px]">
          <input
            id={id}
            type="checkbox"
            name="value"
            defaultChecked={row.value === "on"}
            className="size-4 accent-[var(--brand)]"
          />
          On
        </label>
      );
    case "choice":
      return (
        <select
          id={id}
          name="value"
          defaultValue={row.value}
          className="field max-w-[16rem]"
        >
          {row.choices?.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      );
    case "int":
      return (
        <input
          id={id}
          name="value"
          type="number"
          inputMode="numeric"
          defaultValue={row.value}
          min={row.min}
          max={row.max}
          step={1}
          className="field max-w-[12rem] tabular-nums"
        />
      );
    case "list":
      return (
        <textarea
          id={id}
          name="value"
          defaultValue={row.value}
          rows={Math.max(2, row.value.split("\n").length)}
          spellCheck={false}
          className="field font-mono text-[13px]"
        />
      );
    case "text":
      return (
        <input
          id={id}
          name="value"
          defaultValue={row.value}
          maxLength={row.max}
          className="field"
        />
      );
  }
}

/** What the field shows read-only, for a value the environment or the file decides. */
function shownValue(row: SettingRow): string {
  if (row.value === "") return "Empty";
  if (row.type === "list") return row.value.split("\n").join(", ");
  return row.value;
}

export function ServerSettingForm({ row }: { row: SettingRow }) {
  const [saveState, save, saving] = useFormAction<ActionState>(
    saveServerSetting,
    {},
  );
  const [resetState, reset, resetting] = useFormAction<ActionState>(
    resetServerSetting,
    {},
  );
  const id = useId();
  const locked = row.origin === "environment" || row.origin === "file";
  const resetId = `${id}-reset`;
  return (
    <div className="border-rule border-t py-5 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <label htmlFor={locked ? undefined : id} className="font-medium">
          {row.label}
        </label>
        <span className="text-muted text-[12.5px]">
          {ORIGIN[row.origin]}
          {row.origin === "environment" && (
            <>
              {" "}
              <code className="font-mono">{row.env}</code>
            </>
          )}
        </span>
      </div>
      <p className="text-muted mt-1 text-[13.5px] leading-snug text-pretty">
        {row.help}
      </p>
      {locked ? (
        <p className="mt-2.5 text-[14.5px] break-words tabular-nums">
          {shownValue(row)}
        </p>
      ) : (
        <>
          <form onSubmit={save} className="mt-2.5 space-y-2.5">
            <input type="hidden" name="key" value={row.key} />
            <Field row={row} id={id} />
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={saving}
                className="btn-secondary btn-sm"
              >
                {saving ? "Saving" : "Save"}
              </button>
              {row.origin === "dashboard" && (
                <button
                  type="submit"
                  form={resetId}
                  disabled={resetting}
                  className="btn-ghost btn-sm"
                >
                  Reset to default
                </button>
              )}
              <FormMessage state={saveState} />
              <FormMessage state={resetState} />
            </div>
          </form>
          {row.origin === "dashboard" && (
            <form id={resetId} onSubmit={reset} className="hidden">
              <input type="hidden" name="key" value={row.key} />
            </form>
          )}
        </>
      )}
      <p className="text-faint mt-2 text-[12.5px]">
        <code className="font-mono">{row.env}</code>
        {row.type === "int" && row.min !== undefined && (
          <>
            {" "}
            · {row.min.toLocaleString("en-US")} to{" "}
            {row.max?.toLocaleString("en-US")}
          </>
        )}
        {" · "}default{" "}
        {row.defaultValue === ""
          ? "empty"
          : row.defaultValue.split("\n").join(", ")}
      </p>
    </div>
  );
}
