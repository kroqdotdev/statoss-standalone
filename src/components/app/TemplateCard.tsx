"use client";

import { FromFile } from "./FromFile";
import { useState } from "react";
import { removeTemplate } from "@/app/app/[pageId]/incidents/templates/actions";
import { IMPACT_LABELS, STATUS_LABELS } from "@/lib/incidents";
import type { TemplateView } from "@/lib/templates";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { TemplateForm } from "./TemplateForm";

export function TemplateCard({
  pageId,
  template,
  monitors,
  fromFile = false,
}: {
  pageId: string;
  template: TemplateView;
  monitors: Array<{ id: string; name: string }>;
  /** Made by a file in incidents/templates/. */
  fromFile?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const affects = template.monitorIds
    .map((id) => monitors.find((m) => m.id === id)?.name)
    .filter((n): n is string => n !== undefined);
  // "Incident: Payments are failing. Investigating, major outage. Affects Checkout."
  const summary = `${[
    `${template.kind === "maintenance" ? "Maintenance" : "Incident"}: ${template.title.replace(/[.!?]+$/, "")}`,
    template.kind === "incident"
      ? [
          template.status
            ? (STATUS_LABELS[template.status as keyof typeof STATUS_LABELS] ??
              template.status)
            : "",
          IMPACT_LABELS[template.impact].toLowerCase(),
        ]
          .filter((p) => p !== "")
          .join(", ")
      : "",
    affects.length > 0 ? `Affects ${affects.join(", ")}` : "",
  ]
    .filter((p) => p !== "")
    .join(". ")}.`;
  const toggle = () => {
    setSaved(false);
    setEditing((v) => !v);
  };
  const items: MenuItem[] = [
    {
      label: editing ? "Close the editor" : "Edit",
      onSelect: toggle,
    },
    { separator: true },
    {
      label: "Delete template",
      action: removeTemplate,
      fields: { pageId, templateId: template.id },
      confirm: `Delete ${template.name}?`,
      danger: true,
    },
  ];
  return (
    <ContextRow
      as="li"
      items={items}
      label={template.name}
      className="data-[menu-open=true]:bg-surface-hover px-4 py-4 lg:px-5"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="bg-rule-strong mt-[7px] size-2.5 shrink-0 rounded-full"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15.5px] leading-tight font-medium">
            {template.name}
          </h3>
          {fromFile && <FromFile what="template" className="mt-1" />}
          <p className="text-muted mt-1 text-[13.5px] leading-snug">
            {summary}
          </p>
          {!editing && template.body && (
            <p className="text-muted mt-2 text-[14.5px] leading-relaxed whitespace-pre-line">
              {template.body}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {saved && !editing && (
            <span className="text-muted mr-2 text-[13.5px]">Saved.</span>
          )}
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={toggle}
          >
            {editing ? "Cancel" : "Edit"}
          </button>
          <RowMenuButton />
        </div>
      </div>
      {editing && (
        <div className="border-rule mt-4 border-t pt-4 pl-[1.375rem]">
          <TemplateForm
            pageId={pageId}
            monitors={monitors}
            template={template}
            onDone={() => {
              setEditing(false);
              setSaved(true);
            }}
          />
        </div>
      )}
    </ContextRow>
  );
}
