import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  CategoryList,
  ChangeList,
  FieldList,
  LevelList,
  RuleList,
  type SchemaContext,
} from "@/components/app/SchemaForms";
import { SettingsSection } from "@/components/app/SettingsSection";
import { getDrizzle } from "@/db";
import {
  KEY_MAX,
  LABEL_MAX,
  MATCH_NAMES,
  RULES_MAX,
  RULE_VALUE_MAX,
  SCHEMA_COLORS,
  SEVERITY_RANGES,
  SUBJECT_NAMES,
  UNIT_MAX,
  appSchema,
  colorValue,
  describeRule,
  schemaChanges,
  severityFor,
} from "@/lib/app-schema";
import { teamApp } from "@/lib/apps";
import { canManage, teamMembers } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Levels, categories and fields" };

export default async function SchemaPage(
  props: PageProps<"/app/apps/[appId]/schema">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  const manager = canManage(team);
  const schema = appSchema(db, a);
  const changes = schemaChanges(db, a.id, 20);
  const ctx: SchemaContext = {
    appId: a.id,
    manager,
    // eslint-disable-next-line react-hooks/purity
    now: Date.now(),
    colors: SCHEMA_COLORS.map((name) => ({ name, value: colorValue(name) })),
    ranges: SEVERITY_RANGES.map((r) => ({
      like: r.like,
      name: r.name,
      from: r.from,
      to: r.to,
      start: severityFor(r.like),
    })),
    members: manager ? teamMembers(db, team.id).map((m) => m.email) : [],
    keyMax: { ...KEY_MAX },
    labelMax: LABEL_MAX,
    unitMax: UNIT_MAX,
  };
  const choices = (
    rows: { key: string; label: string; mergedInto: string | null }[],
  ) =>
    rows
      .filter((r) => r.mergedInto === null)
      .map((r) => ({ key: r.key, label: r.label }));
  const empty =
    schema.categories.length === 0 && schema.fields.every((f) => f.builtIn);
  return (
    <div className="max-w-[48rem]">
      {empty && (
        <p className="text-muted mb-6 text-[14.5px]">
          Events name levels, categories and fields with the tags{" "}
          <code className="font-mono text-[13.5px]">statoss.category</code> and{" "}
          <code className="font-mono text-[13.5px]">statoss.level</code>; values
          show up here as they arrive.
        </p>
      )}

      <SettingsSection title="Levels" description="Ordered by severity.">
        <LevelList ctx={ctx} levels={schema.levels} />
      </SettingsSection>

      <SettingsSection title="Categories" description="Shown in this order.">
        <CategoryList ctx={ctx} categories={schema.categories} />
      </SettingsSection>

      <SettingsSection title="Fields" description="Tag keys.">
        <FieldList ctx={ctx} fields={schema.fields} />
      </SettingsSection>

      <SettingsSection
        title="Rules"
        description="In order; the first that matches sets the level or category."
      >
        <RuleList
          ctx={ctx}
          rules={schema.rules.map((r) => ({ id: r.id, text: describeRule(r) }))}
          max={RULES_MAX}
          subjects={Object.entries(SUBJECT_NAMES).map(([value, name]) => ({
            value: value as keyof typeof SUBJECT_NAMES,
            name,
          }))}
          matches={Object.entries(MATCH_NAMES).map(([value, name]) => ({
            value: value as keyof typeof MATCH_NAMES,
            name,
          }))}
          levels={choices(schema.levels)}
          categories={choices(schema.categories)}
          valueMax={RULE_VALUE_MAX}
        />
      </SettingsSection>

      <SettingsSection title="History" description="The last 20 changes.">
        <ChangeList
          ctx={ctx}
          changes={changes.map((c) => ({
            id: c.id,
            at: c.at,
            actor: c.actor,
            via: c.via,
            summary: c.summary,
            undone: c.undoneAt !== null,
          }))}
        />
      </SettingsSection>
    </div>
  );
}
