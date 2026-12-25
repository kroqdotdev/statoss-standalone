"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { AGENTS, isAgentId, opensInTab, type AgentId } from "@/lib/agent-links";
import { MenuButton, type MenuItem } from "../Menu";

/**
 * Opens the issue in a coding agent with the prompt typed in: one button
 * for the agent last chosen, a menu for the others and for copying the
 * prompt. Until one is chosen, the button is the menu. The choice is kept
 * in the browser, where the agents are installed.
 */

const KEY = "statoss.agent";
const CHANGED = "statoss-agent-changed";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

function stored(): AgentId | null {
  try {
    const value = window.localStorage.getItem(KEY);
    return isAgentId(value) ? value : null;
  } catch {
    return null;
  }
}

function remember(agent: AgentId) {
  try {
    window.localStorage.setItem(KEY, agent);
  } catch {
    // Not kept; the menu asks again next time.
  }
  window.dispatchEvent(new Event(CHANGED));
}

export function OpenInAgent({
  prompt,
  links,
  repositoryHref,
}: {
  prompt: string;
  links: Record<AgentId, string>;
  /** The app's settings, for a manager when the app has no repository. */
  repositoryHref: string | null;
}) {
  const chosen = useSyncExternalStore(subscribe, stored, () => null);
  const [copy, setCopy] = useState<"idle" | "done" | "refused">("idle");

  const open = (agent: AgentId) => {
    remember(agent);
    const link = links[agent];
    if (opensInTab(link)) window.open(link, "_blank", "noopener,noreferrer");
    else window.location.assign(link);
  };

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopy("done");
    } catch {
      setCopy("refused");
    }
  };

  useEffect(() => {
    if (copy !== "done") return;
    const t = setTimeout(() => setCopy("idle"), 1500);
    return () => clearTimeout(t);
  }, [copy]);

  const items: MenuItem[] = [
    ...AGENTS.map((a) => ({
      label: a.name,
      onSelect: () => open(a.id),
    })),
    { separator: true },
    { label: "Copy prompt", onSelect: copyPrompt },
    ...(repositoryHref
      ? [{ label: "Set repository", href: repositoryHref }]
      : []),
  ];

  const name = AGENTS.find((a) => a.id === chosen)?.name;
  return (
    <>
      {name && chosen ? (
        <span className="inline-flex">
          <button
            type="button"
            className="btn-secondary btn-sm rounded-r-none"
            onClick={() => open(chosen)}
          >
            Open in {name}
          </button>
          <MenuButton
            items={items}
            label="Other agents"
            className="btn-secondary btn-sm -ml-px rounded-l-none px-2"
          >
            <span className="sr-only">Other agents</span>
            <span aria-hidden="true" className="text-muted">
              ▾
            </span>
          </MenuButton>
        </span>
      ) : (
        <MenuButton items={items} label="Open in agent">
          Open in agent
          <span aria-hidden="true" className="text-muted -ml-0.5">
            ▾
          </span>
        </MenuButton>
      )}
      <span role="status" className="sr-only">
        {copy === "done" ? "Prompt copied" : ""}
      </span>
      {copy === "done" && (
        <span aria-hidden="true" className="text-muted text-[13px]">
          Prompt copied
        </span>
      )}
      {copy === "refused" && (
        <label className="basis-full">
          <span className="text-fail text-[13px]">
            The clipboard refused; copy the prompt from here.
          </span>
          <textarea
            readOnly
            autoFocus
            rows={8}
            value={prompt}
            onFocus={(e) => e.currentTarget.select()}
            className="field mt-1 font-mono text-[12.5px]"
          />
        </label>
      )}
    </>
  );
}
