"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDrizzle } from "@/db";
import { monitor, statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import type { ActionState } from "@/app/app/actions";
import { isImpact, isIncidentStatus } from "@/lib/incidents";
import { audit } from "@/lib/audit";
import { requireTeam } from "@/lib/session";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  updateTemplate,
  type TemplateInput,
} from "@/lib/templates";
import { liveMonitor } from "@/lib/monitor-live";

async function ownedPage(pageId: string) {
  const { session, team } = await requireTeam();
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) redirect("/app");
  return { session, team, page };
}

const schema = z.object({
  name: z.string().trim().min(1, "Name the template.").max(60),
  title: z.string().trim().min(1, "Give it a title.").max(120),
  body: z.string().trim().max(4000),
});

/** Reads the template form; the same shape creates and updates. */
function parseTemplate(
  pageId: string,
  formData: FormData,
): { input: TemplateInput; error?: undefined } | { error: string } {
  const parsed = schema.safeParse({
    name: formData.get("name"),
    title: formData.get("title"),
    body: formData.get("body") ?? "",
  });
  if (!parsed.success)
    return {
      error: parsed.error.issues[0]?.message ?? "Check the form and try again.",
    };
  const kind =
    formData.get("kind") === "maintenance" ? "maintenance" : "incident";
  const status = formData.get("status");
  const impact = formData.get("impact");
  if (
    kind === "incident" &&
    (!isIncidentStatus(status) || status === "resolved")
  )
    return { error: "Pick a status." };
  if (kind === "incident" && !isImpact(impact))
    return { error: "Pick an impact." };
  const ticked = new Set(formData.getAll("monitorIds").map(String));
  const monitorIds = getDrizzle()
    .select({ id: monitor.id })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .all()
    .map((m) => m.id)
    .filter((id) => ticked.has(id));
  return {
    input: {
      name: parsed.data.name,
      kind,
      title: parsed.data.title,
      status: kind === "incident" && isIncidentStatus(status) ? status : null,
      impact: kind === "incident" && isImpact(impact) ? impact : "none",
      body: parsed.data.body,
      monitorIds,
    },
  };
}

export async function saveTemplate(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const parsed = parseTemplate(page.id, formData);
  if (parsed.error !== undefined) return { error: parsed.error };
  const db = getDrizzle();
  const id = String(formData.get("templateId") ?? "");
  if (id) {
    if (!getTemplate(db, page.id, id))
      return { error: "That template no longer exists." };
    updateTemplate(db, page.id, id, parsed.input);
  } else {
    createTemplate(db, page.id, parsed.input, Date.now());
  }
  await audit(
    team.id,
    session.user,
    "template.saved",
    { type: "template", id: id || null, label: parsed.input.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}/incidents`, "layout");
  return { ok: true, message: id ? "Template saved." : "Template added." };
}

export async function removeTemplate(formData: FormData): Promise<void> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const id = String(formData.get("templateId") ?? "");
  const gone = getTemplate(getDrizzle(), page.id, id);
  deleteTemplate(getDrizzle(), page.id, id);
  if (gone)
    await audit(
      team.id,
      session.user,
      "template.removed",
      { type: "template", id, label: gone.name },
      page.name,
    );
  revalidatePath(`/app/${page.id}/incidents`, "layout");
}
