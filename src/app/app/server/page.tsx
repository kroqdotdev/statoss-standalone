import type { Metadata } from "next";
import Link from "next/link";
import { FormSection } from "@/components/app/FormSection";
import { PageHeader } from "@/components/app/PageHeader";
import {
  ServerSettingForm,
  type SettingRow,
} from "@/components/app/ServerSettingForm";
import { SettingsSection } from "@/components/app/SettingsSection";
import { getDrizzle } from "@/db";
import { formatBytes } from "@/lib/format";
import { requireAdmin } from "@/lib/session";
import {
  configPath,
  resolveSetting,
  SETTING_GROUPS,
  SETTINGS,
  unknownFileSettings,
  type AnyValue,
  type SettingKey,
} from "@/lib/settings";
import { serverStatus } from "./status";
import { existsSync } from "node:fs";
import { LocalTime } from "@/components/LocalTime";
import { configFileStatus } from "@/lib/config-file";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Server" };

/** A value as its field shows it: a list one per line, a switch on or off. */
function asField(value: AnyValue): string {
  if (Array.isArray(value)) return value.join("\n");
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

function rowOf(key: SettingKey): SettingRow {
  const def = SETTINGS[key];
  const { value, origin } = resolveSetting(key);
  return {
    key,
    label: def.label,
    help: def.help,
    env: def.env,
    type: def.type,
    value: asField(value),
    defaultValue: asField(def.default as AnyValue),
    origin,
    ...("min" in def ? { min: def.min, max: def.max } : {}),
    ...("max" in def && def.type === "text" ? { max: def.max } : {}),
    ...("choices" in def ? { choices: def.choices } : {}),
  };
}

/**
 * Server, for the admin alone: how the installation stands, and every
 * setting by group with where its value comes from. A setting the
 * environment or config.yaml decides is shown and not changed here.
 */
export default async function ServerPage() {
  await requireAdmin();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const status = serverStatus(getDrizzle(), now);
  const file = configFileStatus();
  const keys = Object.keys(SETTINGS) as SettingKey[];
  const unknown = unknownFileSettings();
  return (
    <>
      <PageHeader
        title="Server"
        sub="This installation's settings. Only the admin sees this screen."
        actions={
          <Link href="/app/probers" className="btn-secondary btn-sm">
            Probers
          </Link>
        }
      />

      <FormSection
        title="Status"
        description="Each part is turned on by the environment variables named under it."
      >
        <dl className="sheet divide-rule divide-y text-[14.5px]">
          <div className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)] lg:px-5">
            <dt className="text-muted">Version</dt>
            <dd className="tabular-nums">{status.version}</dd>
          </div>
          <div className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)] lg:px-5">
            <dt className="text-muted">Database</dt>
            <dd className="min-w-0">
              <code className="font-mono text-[13px] break-all">
                {status.databasePath}
              </code>
              <span className="text-muted tabular-nums">
                {status.databaseBytes === null
                  ? ", size not readable"
                  : `, ${formatBytes(status.databaseBytes)}`}
              </span>
            </dd>
          </div>
          <div className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)] lg:px-5">
            <dt className="text-muted">Config file</dt>
            <dd>
              <code className="font-mono text-[13px] break-all">
                {file?.path ?? configPath()}
              </code>
              <p className="mt-1 text-[14px]">
                {file === null ? (
                  existsSync(configPath()) ? (
                    "Not read yet."
                  ) : (
                    "Not there. Pages, monitors and settings can be kept in it."
                  )
                ) : file.appliedAt === null ? (
                  "Not applied yet."
                ) : (
                  <>
                    Applied{" "}
                    <LocalTime ts={file.appliedAt} style="when" now={now} />.
                  </>
                )}
              </p>
              {file?.error && (
                <p className="text-fail mt-1 text-[13.5px] whitespace-pre-wrap">
                  Not applied, the server keeps what it had: {file.error}
                </p>
              )}
              {file && file.warnings.length > 0 && (
                <ul className="text-timeout-ink mt-1 space-y-0.5 text-[13.5px]">
                  {file.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
              {unknown.length > 0 && (
                <p className="text-fail mt-1 text-[13.5px]">
                  Unknown under settings: {unknown.join(", ")}.
                </p>
              )}
            </dd>
          </div>
          {status.parts.map((part) => (
            <div
              key={part.name}
              className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)] lg:px-5"
            >
              <dt className="text-muted">{part.name}</dt>
              <dd className="min-w-0">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span
                    className={`chip ${part.on ? "bg-up-tint text-up" : "bg-bg-sunken text-muted"}`}
                  >
                    {part.on ? "On" : "Off"}
                  </span>
                  <span>{part.detail}</span>
                </span>
                <span className="text-faint mt-1 block text-[12.5px]">
                  {part.variables.map((v, i) => (
                    <span key={v}>
                      {i > 0 && ", "}
                      <code className="font-mono">{v}</code>
                    </span>
                  ))}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      </FormSection>

      <div className="border-rule mt-8 border-t pt-8">
        {SETTING_GROUPS.map((group) => (
          <SettingsSection key={group} title={group}>
            {keys
              .filter((key) => SETTINGS[key].group === group)
              .map((key) => {
                const row = rowOf(key);
                return (
                  <ServerSettingForm
                    // Drawn afresh after a save or a reset, with the new value.
                    key={`${key}:${row.origin}:${row.value}`}
                    row={row}
                  />
                );
              })}
          </SettingsSection>
        ))}
      </div>
    </>
  );
}
