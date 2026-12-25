import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { incidentTemplate, type IncidentTemplate } from "@/db/schema";
import { newId } from "./ids";
import type { IncidentImpact } from "./state";

/**
 * Saved starting points for incidents and maintenance windows. Owners
 * write the same three incidents forever; a template fills the form in
 * one pick and leaves the rest to edit.
 */

export interface TemplateInput {
  name: string;
  kind: "incident" | "maintenance";
  title: string;
  status: string | null;
  impact: IncidentImpact;
  body: string;
  monitorIds: string[];
}

export function listTemplates(db: Db, pageId: string): IncidentTemplate[] {
  return db
    .select()
    .from(incidentTemplate)
    .where(eq(incidentTemplate.pageId, pageId))
    .orderBy(asc(incidentTemplate.name), asc(incidentTemplate.createdAt))
    .all();
}

export function getTemplate(
  db: Db,
  pageId: string,
  id: string,
): IncidentTemplate | undefined {
  return db
    .select()
    .from(incidentTemplate)
    .where(
      and(eq(incidentTemplate.id, id), eq(incidentTemplate.pageId, pageId)),
    )
    .get();
}

export function createTemplate(
  db: Db,
  pageId: string,
  input: TemplateInput,
  now: number,
): string {
  const id = newId();
  db.insert(incidentTemplate)
    .values({
      id,
      pageId,
      name: input.name,
      kind: input.kind,
      title: input.title,
      status: input.status,
      impact: input.impact,
      body: input.body,
      monitorIds:
        input.monitorIds.length > 0 ? JSON.stringify(input.monitorIds) : null,
      createdAt: new Date(now),
    })
    .run();
  return id;
}

export function updateTemplate(
  db: Db,
  pageId: string,
  id: string,
  input: TemplateInput,
): void {
  db.update(incidentTemplate)
    .set({
      name: input.name,
      kind: input.kind,
      title: input.title,
      status: input.status,
      impact: input.impact,
      body: input.body,
      monitorIds:
        input.monitorIds.length > 0 ? JSON.stringify(input.monitorIds) : null,
    })
    .where(
      and(eq(incidentTemplate.id, id), eq(incidentTemplate.pageId, pageId)),
    )
    .run();
}

export function deleteTemplate(db: Db, pageId: string, id: string): void {
  db.delete(incidentTemplate)
    .where(
      and(eq(incidentTemplate.id, id), eq(incidentTemplate.pageId, pageId)),
    )
    .run();
}

/** The monitor ids a template ticks, parsed. */
export function templateMonitorIds(row: {
  monitorIds: string | null;
}): string[] {
  if (!row.monitorIds) return [];
  try {
    const parsed: unknown = JSON.parse(row.monitorIds);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

/** What the incident form needs to fill itself in from a template. */
export interface TemplateView {
  id: string;
  name: string;
  kind: "incident" | "maintenance";
  title: string;
  status: string | null;
  impact: IncidentImpact;
  body: string;
  monitorIds: string[];
}

export function templateViews(db: Db, pageId: string): TemplateView[] {
  return listTemplates(db, pageId).map((t) => ({
    id: t.id,
    name: t.name,
    kind: t.kind,
    title: t.title,
    status: t.status,
    impact: t.impact,
    body: t.body,
    monitorIds: templateMonitorIds(t),
  }));
}
