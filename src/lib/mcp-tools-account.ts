import { getDrizzle } from "@/db";
import { DESTINATION_KINDS } from "@/db/schema";
import type { Caller } from "./api";
import {
  addDestinationFor,
  addSubscriberFor,
  cancelInvitationFor,
  changeRoleFor,
  createKeyFor,
  getAlertSettings,
  getTeam,
  inviteMemberFor,
  listDestinations,
  listKeys,
  listSubscribers,
  patchAlertSettings,
  removeDestinationFor,
  removeMemberFor,
  removeSubscriberFor,
  resendDestinationFor,
  revokeKeyFor,
  SUBSCRIBER_KINDS,
  testDestinationFor,
  testPageAlertsFor,
  updateDestinationFor,
} from "./api-account";
import { objectSchema, type McpTool } from "./mcp";

/**
 * MCP tools for the rest of an account's setup: alert destinations, a
 * page's alert settings, its subscribers, the team and API keys. Each
 * answers with what the REST call answers, from the same module
 * (api-account.ts). Passwords, two-factor, single sign-on and deleting
 * the account are the dashboard's alone.
 */

const PAGE_ID = {
  type: "string",
  description: "The page id, from list_pages.",
};
const LIMIT = {
  type: "integer",
  description: "How many, from 1 to 100. Default 25.",
};
const CURSOR = {
  type: "string",
  description: "The cursor the last page gave, for the next.",
};
const DESTINATION_ID = {
  type: "string",
  description: "The destination id, from list_alert_destinations.",
};

const str = (description: string, extra: Record<string, unknown> = {}) => ({
  type: "string",
  description,
  ...extra,
});
const bool = (description: string) => ({ type: "boolean", description });
const int = (description: string) => ({ type: "integer", description });
const strings = (description: string) => ({
  type: "array",
  description,
  items: { type: "string" },
});

/** A tool's arguments as a REST body: without the ids the path would carry. */
function bodyOf(
  args: Record<string, unknown>,
  ...ids: string[]
): Record<string, unknown> {
  const body = { ...args };
  for (const id of ids) delete body[id];
  return body;
}

const id = (args: Record<string, unknown>, name: string) =>
  String(args[name] ?? "");

/** The fields a destination takes, besides its kind. */
const DESTINATION_FIELDS = {
  target: str(
    "Where it goes: an email address, a webhook URL, an integration key, a Telegram chat ID or a Pushover user key.",
  ),
  secret: str(
    "ntfy: the access token. Telegram: the bot token. Pushover: the application token. Left out for a webhook, a signing secret is made.",
  ),
  eu: bool("Opsgenie: the EU region."),
  emergency: bool("Pushover: down alerts repeat until acknowledged."),
  pageIds: strings(
    "The pages that send alerts here, from list_pages. For an update: all of them, replacing the list.",
  ),
};

/** Alert destinations of the account. */
function destinationTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_alert_destinations",
      description:
        "The account's alert destinations, oldest first: email addresses, chat channels, pagers and webhooks, each with the pages that send to it and whether it is confirmed. A key that writes also sees where each points. Not for a key held to one page.",
      inputSchema: objectSchema({}),
      run: () => listDestinations(db, caller),
    },
    {
      name: "add_alert_destination",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Adds an alert destination to the account, ticked on pageIds; the same one again is found, not doubled. An email address gets a link by mail and is not used until it is opened. Needs a write key.",
      inputSchema: objectSchema(
        {
          kind: str("What kind of destination.", {
            enum: [...DESTINATION_KINDS],
          }),
          ...DESTINATION_FIELDS,
        },
        ["kind", "target"],
      ),
      run: (args) => addDestinationFor(db, caller, request, args, Date.now()),
    },
    {
      name: "update_alert_destination",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Points a destination somewhere else and sets the pages that send to it; what is left out stays. An email address and a Slack channel that was connected are not changed, only their pages. Needs a write key.",
      inputSchema: objectSchema(
        { destinationId: DESTINATION_ID, ...DESTINATION_FIELDS },
        ["destinationId"],
      ),
      run: (args) =>
        updateDestinationFor(
          db,
          caller,
          request,
          id(args, "destinationId"),
          bodyOf(args, "destinationId"),
        ),
    },
    {
      name: "remove_alert_destination",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Removes a destination from the account and from every page that sends to it. Needs a write key.",
      inputSchema: objectSchema({ destinationId: DESTINATION_ID }, [
        "destinationId",
      ]),
      run: (args) => {
        removeDestinationFor(db, caller, request, id(args, "destinationId"));
        return { removed: id(args, "destinationId") };
      },
    },
    {
      name: "resend_destination_link",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Mails an email destination the link that confirms it, again. Needs a write key.",
      inputSchema: objectSchema({ destinationId: DESTINATION_ID }, [
        "destinationId",
      ]),
      run: (args) =>
        resendDestinationFor(db, caller, id(args, "destinationId")),
    },
    {
      name: "test_alert_destination",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Sends one test alert to one destination. A destination that refuses it answers sent: false with why. Needs a write key.",
      inputSchema: objectSchema({ destinationId: DESTINATION_ID }, [
        "destinationId",
      ]),
      run: (args) =>
        testDestinationFor(db, caller, id(args, "destinationId"), Date.now()),
    },
  ];
}

/** A page's alert settings. */
function settingsTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "get_alert_settings",
      description:
        "A page's alert settings: whether alerts go out, repeat, the destinations and people they go to, who is paged and when subscribers hear of an outage.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) => getAlertSettings(db, caller, id(args, "pageId")),
    },
    {
      name: "update_alert_settings",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Changes a page's alert settings; what is left out stays. destinationIds replaces the account's destinations the page sends to (at most 20). The escalation policy and the acknowledgement time are for the owner's and admins' keys, with on-call. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          alertsEnabled: bool(
            "Off: the page still shows every outage, and nobody is told.",
          ),
          alertOwnerEmail: bool("Send alerts to the account's own address."),
          repeatAlertMinutes: int(
            "Repeat the down alert every so many minutes while down; 0 for never. Up to 1440.",
          ),
          regionHoldMinutes: int(
            "Minutes a monitor down from one region, while the others get through, waits before the alert and the incident; 0 at once. Up to 60.",
          ),
          monthlyReport: bool("The monthly uptime report by email."),
          destinationIds: strings(
            "The account's destinations the page sends to, from list_alert_destinations.",
          ),
          memberIds: strings(
            "People on the team (user ids, from get_team) whose addresses also get the alerts.",
          ),
          escalationPolicyId: str(
            "The on-call escalation policy that pages for this page; empty for none.",
          ),
          ackTimeoutMinutes: int(
            "How long an acknowledgement lasts before the alert pages again: 0 (until resolved), 30, 60, 240, 480 or 1440.",
          ),
          subscriberOutageMinutes: int(
            "Minutes down before subscribers hear of an automatic incident, up to 1440; -1 never.",
          ),
        },
        ["pageId"],
      ),
      run: (args) =>
        patchAlertSettings(
          db,
          caller,
          request,
          id(args, "pageId"),
          bodyOf(args, "pageId"),
          Date.now(),
        ),
    },
    {
      name: "test_page_alerts",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Sends one test alert to every destination the page sends to, as saved, and says which took it. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) =>
        testPageAlertsFor(db, caller, id(args, "pageId"), Date.now()),
    },
  ];
}

/** A page's subscribers. */
function subscriberTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_subscribers",
      description:
        "A page's subscribers, newest first, with the counts by kind and the page's allowance. A webhook shows its host, not its URL.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          limit: LIMIT,
          cursor: CURSOR,
          kind: str("Only this kind.", { enum: [...SUBSCRIBER_KINDS] }),
          status: str("Only confirmed, or only unconfirmed ones.", {
            enum: ["confirmed", "unconfirmed"],
          }),
        },
        ["pageId"],
      ),
      run: (args) =>
        listSubscribers(db, caller, id(args, "pageId"), {
          limit: args.limit,
          cursor: args.cursor,
          kind: args.kind,
          status: args.status,
        }),
    },
    {
      name: "add_subscriber",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Adds a subscriber to a page. An email address gets the confirmation mail the public form sends and is not subscribed until its link is opened. A webhook url is confirmed at once and answers with its signing secret; a Discord or Teams webhook adds that channel. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          email: str("The address to subscribe."),
          url: str("An https webhook, instead of an email address."),
          monitorIds: strings(
            "Only these monitors' incidents; left out, the whole page.",
          ),
        },
        ["pageId"],
      ),
      run: (args) =>
        addSubscriberFor(
          db,
          caller,
          request,
          id(args, "pageId"),
          bodyOf(args, "pageId"),
          Date.now(),
        ),
    },
    {
      name: "remove_subscriber",
      write: true,
      annotations: { destructiveHint: true },
      description: "Removes a subscriber from a page. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          subscriberId: str("The subscriber id, from list_subscribers."),
        },
        ["pageId", "subscriberId"],
      ),
      run: (args) => {
        removeSubscriberFor(
          db,
          caller,
          request,
          id(args, "pageId"),
          id(args, "subscriberId"),
        );
        return { removed: id(args, "subscriberId") };
      },
    },
  ];
}

/** The team. */
function teamTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  const memberId = str("The member id, from get_team.");
  return [
    {
      name: "get_team",
      description:
        "The team: its people with their roles, the invitations still open, and how many people it has. Owner and admins' keys only, and not a key held to one page.",
      inputSchema: objectSchema({}),
      run: () => getTeam(db, caller, Date.now()),
    },
    {
      name: "invite_member",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Invites someone by email as an admin or a member. They get the dashboard's invitation mail and have a week to open it. The same role again sends a reminder. The server's team size limit applies. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        {
          email: str("The address to invite."),
          role: str("What they can do.", { enum: ["admin", "member"] }),
        },
        ["email", "role"],
      ),
      run: (args) => inviteMemberFor(db, caller, request, args, Date.now()),
    },
    {
      name: "cancel_invitation",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Cancels an invitation that has not been answered. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        { invitationId: str("The invitation id, from get_team.") },
        ["invitationId"],
      ),
      run: (args) => {
        cancelInvitationFor(
          db,
          caller,
          request,
          id(args, "invitationId"),
          Date.now(),
        );
        return { cancelled: id(args, "invitationId") };
      },
    },
    {
      name: "change_member_role",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Makes a member an admin or an admin a member. The owner's role never changes. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        {
          memberId,
          role: str("The new role.", { enum: ["admin", "member"] }),
        },
        ["memberId", "role"],
      ),
      run: (args) =>
        changeRoleFor(
          db,
          caller,
          request,
          id(args, "memberId"),
          bodyOf(args, "memberId"),
        ),
    },
    {
      name: "remove_member",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Removes a person from the team. The API keys they made stop working and the invitations they sent are cancelled. The owner stays. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema({ memberId }, ["memberId"]),
      run: async (args) => {
        await removeMemberFor(db, caller, request, id(args, "memberId"));
        return { removed: id(args, "memberId") };
      },
    },
  ];
}

/** API keys. */
function keyTools(caller: Caller, request: Request | null): McpTool[] {
  const db = getDrizzle();
  return [
    {
      name: "list_api_keys",
      description:
        "The account's API keys, newest first: name, prefix, access, the page it is held to, the connected app that made it (madeBy), when it was made and last used. Never the key itself. Owner and admins' keys only; a key held to one page sees the keys for its page.",
      inputSchema: objectSchema({}),
      run: () => listKeys(db, caller),
    },
    {
      name: "create_api_key",
      write: true,
      description:
        "Makes an API key, no broader than the key making it: not more access, and from a key held to one page only for that page. The key is in the answer once and is not shown again. A key made through a connected app is deleted when the app is disconnected or its access revoked. At most 25 keys. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        {
          name: str("What the key is for, up to 60 characters."),
          access: str("read, or write for read and write. Default read.", {
            enum: ["read", "write"],
          }),
          pageId: str(
            "Hold the key to this page, from list_pages. Left out: every page, or the page the making key is held to.",
          ),
        },
        ["name"],
      ),
      run: (args) => createKeyFor(db, caller, request, args, Date.now()),
    },
    {
      name: "revoke_api_key",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Revokes an API key: whatever uses it stops working. Owner and admins' keys only. Needs a write key.",
      inputSchema: objectSchema(
        { keyId: str("The key id, from list_api_keys.") },
        ["keyId"],
      ),
      run: (args) => {
        revokeKeyFor(db, caller, request, id(args, "keyId"));
        return { revoked: id(args, "keyId") };
      },
    },
  ];
}

/** The tools for the account's own setup, next to the pages and monitors. */
export function accountSetupTools(
  caller: Caller,
  request: Request | null,
): McpTool[] {
  return [
    ...destinationTools(caller, request),
    ...settingsTools(caller, request),
    ...subscriberTools(caller, request),
    ...teamTools(caller, request),
    ...keyTools(caller, request),
  ];
}
