"use client";

import { MailOff, type MailState } from "./MailOff";
import { useState } from "react";
import { sendTestAlert, type ActionState } from "@/app/app/actions";
import type { DestinationKind } from "@/db/schema";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

const NAMES: Record<DestinationKind, string> = {
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
  telegram: "Telegram",
  pagerduty: "PagerDuty",
  opsgenie: "Opsgenie",
  pushover: "Pushover",
  ntfy: "ntfy",
  webhook: "Webhook",
};

const ORDER: DestinationKind[] = [
  "email",
  "slack",
  "discord",
  "teams",
  "telegram",
  "pagerduty",
  "opsgenie",
  "pushover",
  "ntfy",
  "webhook",
];

/** The one field each kind needs: its label and what it looks like. */
const FIELD: Record<
  DestinationKind,
  { label: string; placeholder: string; type: string }
> = {
  email: {
    label: "Email address",
    placeholder: "ops@example.com",
    type: "email",
  },
  slack: {
    label: "Slack webhook URL",
    placeholder: "https://hooks.slack.com/services/...",
    type: "url",
  },
  discord: {
    label: "Discord webhook URL",
    placeholder: "https://discord.com/api/webhooks/...",
    type: "url",
  },
  pagerduty: {
    label: "PagerDuty integration key",
    placeholder: "Integration key",
    type: "text",
  },
  opsgenie: {
    label: "Opsgenie integration key",
    placeholder: "Integration key",
    type: "text",
  },
  ntfy: {
    label: "ntfy topic URL",
    placeholder: "https://ntfy.sh/your-topic",
    type: "url",
  },
  telegram: {
    label: "Chat ID",
    placeholder: "-1001234567890",
    type: "text",
  },
  pushover: {
    label: "User key",
    placeholder: "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
    type: "text",
  },
  teams: {
    label: "Teams workflow URL",
    placeholder: "https://...logic.azure.com/workflows/...",
    type: "url",
  },
  webhook: { label: "Webhook URL", placeholder: "https://", type: "url" },
};

/**
 * The token a kind cannot send without, asked for before the field above:
 * the steps give the token first.
 */
const TOKEN: Partial<
  Record<DestinationKind, { label: string; placeholder: string }>
> = {
  telegram: {
    label: "Bot token",
    placeholder: "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
  },
  pushover: {
    label: "Application token",
    placeholder: "azGDORePK8gMaC0QOYAMyEEuzJnyUi",
  },
};

/** Where to get each service's address, and the page that walks through it. */
const HINTS: Partial<Record<DestinationKind, { text: string; href: string }>> =
  {
    slack: {
      text: "In Slack: Apps, Incoming Webhooks, choose a channel, copy the URL.",
      href: "/integrations/slack#setup",
    },
    discord: {
      text: "In Discord: the channel's settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.",
      href: "/integrations/discord#setup",
    },
    teams: {
      text: 'In Teams: Workflows, "Post to a channel when a webhook request is received", pick the channel, copy the URL.',
      href: "/integrations/microsoft-teams#setup",
    },
    telegram: {
      text: "Make a bot with @BotFather, add it to the chat, then paste its token and the chat ID.",
      href: "/integrations/telegram#setup",
    },
    pushover: {
      text: "Create an application at pushover.net/apps/build, then paste its token and your user key.",
      href: "/integrations/pushover#setup",
    },
    webhook: {
      text: "Every alert is POSTed as signed JSON. The signing secret shows once it is saved.",
      href: "/docs/alerts#webhook",
    },
  };

/**
 * The fields for one new destination, inside a form that saves it: a row
 * of kinds, then the fields the chosen kind needs. Sends `kind`, `target`,
 * and for ntfy, Telegram and Pushover `secret`, for Opsgenie `eu`, for
 * Pushover `emergency`. Nothing is sent until a kind is picked.
 */
export function NewDestinationFields({
  slackConnect,
  resetKey = 0,
  mail = { on: true, admin: false },
}: {
  /**
   * "Connect Slack": a link to where it starts, or "save" to submit the
   * form around it first (its action then goes to Slack), or null when
   * this server has no Slack app.
   */
  slackConnect: string | "save" | null;
  /** Changes after a save, closing the fields. */
  resetKey?: number;
  /** Without mail, email is not offered. */
  mail?: MailState;
}) {
  const [picked, setPicked] = useState<{
    kind: DestinationKind;
    at: number;
  } | null>(null);
  // A save closes the fields; a kind picked after it opens them again.
  const kind = picked && picked.at === resetKey ? picked.kind : null;
  const kinds = mail.on ? ORDER : ORDER.filter((k) => k !== "email");
  const field = kind ? FIELD[kind] : null;
  const token = kind ? TOKEN[kind] : undefined;
  const hint = kind ? HINTS[kind] : undefined;
  return (
    <div className="space-y-3">
      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-label="Add a destination"
      >
        {kinds.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kind === k}
            onClick={() =>
              setPicked(kind === k ? null : { kind: k, at: resetKey })
            }
            className={`btn-sm ${kind === k ? "btn-primary" : "btn-secondary"}`}
          >
            {kind === k ? NAMES[k] : `+ ${NAMES[k]}`}
          </button>
        ))}
      </div>
      {!mail.on && <MailOff admin={mail.admin} />}
      {kind && field && (
        <div className="space-y-2">
          <input type="hidden" name="kind" value={kind} />
          {kind === "slack" && slackConnect && (
            <p className="text-[13.5px]">
              {slackConnect === "save" ? (
                <button
                  type="submit"
                  name="then"
                  value="slack"
                  className="btn-secondary btn-sm"
                >
                  Connect Slack
                </button>
              ) : (
                <a href={slackConnect} className="btn-secondary btn-sm">
                  Connect Slack
                </a>
              )}
              <span className="text-muted ml-2">
                and pick a channel in Slack, or paste a webhook URL below.
              </span>
            </p>
          )}
          {token && (
            <label className="block">
              <span className="label">{token.label}</span>
              <input
                key={kind}
                name="secret"
                type="password"
                spellCheck={false}
                autoComplete="off"
                autoFocus
                className="field"
                placeholder={token.placeholder}
              />
            </label>
          )}
          <label className="block">
            <span className="label">{field.label}</span>
            <input
              key={kind}
              name="target"
              type={field.type}
              spellCheck={false}
              autoComplete="off"
              autoFocus={!token}
              className="field"
              placeholder={field.placeholder}
            />
          </label>
          {kind === "ntfy" && (
            <label className="block">
              <span className="label">Access token</span>
              <input
                name="secret"
                type="password"
                autoComplete="off"
                className="field"
                placeholder="optional"
              />
            </label>
          )}
          {kind === "opsgenie" && (
            <label className="flex items-center gap-2 text-[13.5px]">
              <input
                type="checkbox"
                name="eu"
                className="size-4 accent-[var(--brand)]"
              />
              EU instance
            </label>
          )}
          {kind === "pushover" && (
            <label className="flex items-center gap-2 text-[13.5px]">
              <input
                type="checkbox"
                name="emergency"
                className="size-4 accent-[var(--brand)]"
              />
              Repeat until acknowledged
            </label>
          )}
          {kind === "email" && (
            <p className="hint">
              A link goes to the address first; alerts follow once it is opened.
            </p>
          )}
          {hint && (
            <p className="hint">
              {hint.text}{" "}
              <a href={hint.href} className="link">
                How
              </a>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Sends one test alert to every destination the page has saved. It uses
 * what is saved, not the form.
 */
export function TestAlertForm({
  pageId,
  alertsEnabled,
}: {
  pageId: string;
  alertsEnabled: boolean;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    sendTestAlert,
    {},
  );
  return (
    <form onSubmit={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="pageId" value={pageId} />
      <button
        type="submit"
        disabled={pending || !alertsEnabled}
        className="btn-secondary"
      >
        {pending ? "Sending" : "Send a test alert"}
      </button>
      {!alertsEnabled && (
        <span className="text-muted text-[13.5px]">
          Turn alerts on and save first.
        </span>
      )}
      <FormMessage state={state} />
    </form>
  );
}
