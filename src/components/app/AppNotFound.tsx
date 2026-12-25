"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/** The dashboard's own areas: anything else after /app/ is a page's id. */
const AREAS = new Set([
  "account",
  "apps",
  "dashboards",
  "explore",
  "find",
  "issues",
  "logs",
  "new",
  "on-call",
  "pages",
  "probers",
  "projects",
  "releases",
  "server",
  "views",
]);

/**
 * What the dashboard says for something that is not there, inside the
 * dashboard's own frame: a status page or a project goes back to the list
 * of projects, an incident (on a page that is there) back to the page's
 * incidents, and anything else in the dashboard's own areas back to Now.
 */
export function AppNotFound({ scope }: { scope: "page" | "incident" }) {
  // /app/<pageId>/incidents/<incidentId>
  const parts = (usePathname() ?? "").split("/").filter(Boolean);
  const pageId = parts[1];
  // /app/projects/<projectId>/...
  const project = pageId === "projects" && parts.length > 2;
  const { title, back, label } =
    scope === "incident" && pageId
      ? {
          title: "This incident was deleted or never existed.",
          back: `/app/${pageId}/incidents`,
          label: "Back to incidents",
        }
      : project
        ? {
            title: "This project was deleted or never existed.",
            back: "/app/projects",
            label: "Your projects",
          }
        : pageId && AREAS.has(pageId)
          ? { title: "Nothing is here.", back: "/app", label: "Now" }
          : {
              title: "This status page was deleted or never existed.",
              back: "/app/projects",
              label: "Your projects",
            };
  return (
    <div className="panel max-w-[34rem] p-6">
      <h2 className="text-[16px] font-medium">{title}</h2>
      <Link href={back} className="btn-secondary mt-4 w-fit">
        {label}
      </Link>
    </div>
  );
}
