import { DESTINATION_KINDS } from "@/db/schema";
import { ACK_TIMEOUT_CHOICES } from "./on-call";

/**
 * The OpenAPI paths and shapes of the account's setup: alert destinations,
 * a page's alert settings and test alert, a page's subscribers, the team
 * and API keys. openapi.ts merges them into the document, where they are
 * always present: every account has them.
 */

type Schema = Record<string, unknown>;

const str = (description: string, extra: Schema = {}): Schema => ({
  type: "string",
  description,
  ...extra,
});
const int = (description: string, extra: Schema = {}): Schema => ({
  type: "integer",
  description,
  ...extra,
});
const bool = (description: string): Schema => ({
  type: "boolean",
  description,
});
const nullable = (schema: Schema): Schema =>
  typeof schema.type === "string"
    ? { ...schema, type: [schema.type, "null"] }
    : { oneOf: [schema, { type: "null" }] };
const ref = (name: string): Schema => ({
  $ref: `#/components/schemas/${name}`,
});
const list = (items: Schema): Schema => ({ type: "array", items });
const obj = (
  properties: Record<string, Schema>,
  required: string[] = [],
): Schema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
});
const TIME = str("ISO 8601, UTC.", { format: "date-time" });
const strings = (description: string): Schema => ({
  ...list({ type: "string" }),
  description,
});

const ERROR_TEXT: Record<number, string> = {
  400: "The body or the query did not pass validation.",
  401: "No key, or a key that is not valid.",
  403: "A read-only key, a key that does not reach this, or a person who is not the team's owner or an admin.",
  404: "Nothing by that id that this key reaches.",
  409: "It cannot be done as things stand.",
  422: "A limit of this server is reached.",
  429: "More than 120 requests in a minute on this key, or too many mails or tests for now. Retry-After says in how many seconds to try again.",
  500: "Something went wrong on the server.",
};

function errors(...codes: number[]) {
  return Object.fromEntries(
    codes.map((code) => [
      String(code),
      {
        description: ERROR_TEXT[code],
        ...(code === 429
          ? {
              headers: {
                "Retry-After": {
                  description: "Seconds until it may be tried again.",
                  schema: { type: "integer" },
                },
              },
            }
          : {}),
        content: { "application/json": { schema: ref("Error") } },
      },
    ]),
  );
}

const jsonBody = (schema: Schema, example: unknown) => ({
  required: true,
  content: { "application/json": { schema, example } },
});

const jsonResponse = (
  description: string,
  schema: Schema,
  example?: unknown,
) => ({
  description,
  content: {
    "application/json": {
      schema,
      ...(example !== undefined ? { example } : {}),
    },
  },
});

const pathParam = (name: string, description: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string" },
  description,
});

const PAGE_PARAM = pathParam("pageId", "The page id, from GET /pages.");
const DESTINATION_PARAM = pathParam(
  "destinationId",
  "The destination id, from GET /alert-destinations.",
);
const SUBSCRIBER_PARAM = pathParam(
  "subscriberId",
  "The subscriber id, from the page's list of subscribers.",
);
const INVITATION_PARAM = pathParam(
  "invitationId",
  "The invitation id, from GET /team.",
);
const MEMBER_PARAM = pathParam("memberId", "The member id, from GET /team.");
const KEY_PARAM = pathParam("keyId", "The key id, from GET /keys.");

const ROLES = ["admin", "member"];
const SUBSCRIBER_KINDS = ["email", "webhook", "slack", "discord", "teams"];

const DESTINATION_FIELDS: Record<string, Schema> = {
  target: str(
    "Where it goes: an email address, a webhook URL, an integration key, a Telegram chat ID or a Pushover user key.",
  ),
  secret: str(
    "ntfy: the access token. Telegram: the bot token. Pushover: the application token. A webhook that is given none gets a signing secret made for it.",
  ),
  eu: bool("Opsgenie: the EU region."),
  emergency: bool("Pushover: down alerts repeat until acknowledged."),
  pageIds: strings(
    "The pages that send alerts here. A change replaces the list.",
  ),
};

/** Shapes of the account's setup. Merged into the document's schemas. */
export const accountSchemas: Record<string, Schema> = {
  AlertDestination: obj({
    id: str("The destination id."),
    kind: str("What kind of destination it is.", {
      enum: [...DESTINATION_KINDS],
    }),
    name: str(
      "How the dashboard names it: an address, a channel, a host, or the last four characters of a key.",
    ),
    target: nullable(
      str(
        "An email address. Other kinds: where it points, only for a key that writes; null for a read key and for a Slack channel that was connected.",
      ),
    ),
    secret: nullable(
      str(
        "A webhook's signing secret or an ntfy token, only for a key that writes. A bot's or an application's token is never shown.",
      ),
    ),
    eu: bool("Opsgenie: the EU region."),
    emergency: bool("Pushover: down alerts repeat until acknowledged."),
    confirmed: bool(
      "false: an email address waits for the link mailed to it and gets no alerts until it is opened.",
    ),
    available: bool(
      "Always true. Kept for clients written for older versions.",
    ),
    pageIds: strings("The pages that send alerts here."),
    createdAt: TIME,
  }),
  AlertDestinationInput: obj(
    {
      kind: str("What kind of destination.", { enum: [...DESTINATION_KINDS] }),
      ...DESTINATION_FIELDS,
    },
    ["kind", "target"],
  ),
  AlertDestinationPatch: obj(DESTINATION_FIELDS),
  AlertSettings: obj({
    pageId: str("The page."),
    alertsEnabled: bool(
      "false: the page still shows every outage and nobody is told.",
    ),
    alertOwnerEmail: bool("Whether the account's own address gets the alerts."),
    repeatAlertMinutes: int(
      "Minutes between repeats of the down alert while down; 0 for none.",
      { minimum: 0, maximum: 1440 },
    ),
    regionHoldMinutes: int(
      "Minutes a monitor down from one region, while the others get through, waits before the alert and the incident; 0 is at once. Two regions or more are at once.",
      { minimum: 0, maximum: 60 },
    ),
    monthlyReport: bool("Whether the owner gets the monthly uptime report."),
    destinationIds: strings(
      "The account's destinations the page sends to, at most 20.",
    ),
    destinations: list(
      obj({
        id: str("The destination id."),
        kind: str("Its kind."),
        name: str("How the dashboard names it."),
        confirmed: bool("false: an address that waits for its link."),
        available: bool("Always true."),
      }),
    ),
    memberIds: strings(
      "People on the team (user ids) whose addresses also get the alerts.",
    ),
    escalationPolicyId: nullable(
      str("The on-call escalation policy that pages for the page."),
    ),
    ackTimeoutMinutes: int(
      "How long an acknowledgement lasts before the alert pages again; 0 is until resolved.",
      { enum: [...ACK_TIMEOUT_CHOICES] },
    ),
    subscriberOutageMinutes: int(
      "Minutes an automatic incident is open before subscribers are told; -1 is never.",
    ),
  }),
  AlertSettingsPatch: obj({
    alertsEnabled: bool("Alerts on or off."),
    alertOwnerEmail: bool("The account's own address gets the alerts."),
    repeatAlertMinutes: int("0 to 1440.", { minimum: 0, maximum: 1440 }),
    regionHoldMinutes: int("0 to 60.", { minimum: 0, maximum: 60 }),
    monthlyReport: bool("The monthly uptime report to the owner."),
    destinationIds: strings(
      "The account's destinations the page sends to, replacing the list. At most 20.",
    ),
    memberIds: strings(
      "People on the team besides the owner, replacing the list.",
    ),
    escalationPolicyId: nullable(
      str("One of the team's policies, or null for none. With on-call."),
    ),
    ackTimeoutMinutes: int("With on-call.", {
      enum: [...ACK_TIMEOUT_CHOICES],
    }),
    subscriberOutageMinutes: int("0 to 1440, or -1 for never.", {
      minimum: -1,
      maximum: 1440,
    }),
  }),
  PageAlertTest: obj({
    sent: bool("true when every destination took it."),
    emailSkipped: bool(
      "true when the email destinations were left out: too many test emails this hour.",
    ),
    results: list(
      obj({
        destinationId: str("The destination."),
        kind: str("Its kind."),
        name: str("Where it went, such as email to ops@example.com."),
        sent: bool("Whether it took the alert."),
        error: nullable(str("What went wrong and what to do about it.")),
      }),
    ),
  }),
  Subscriber: obj({
    id: str("The subscriber id."),
    pageId: str("The page."),
    kind: str("How they are told.", { enum: SUBSCRIBER_KINDS }),
    target: str(
      "An address; a webhook's host, as its URL is a secret; a channel's name.",
    ),
    confirmed: bool(
      "false: an email address that has not opened its link is not subscribed and gets nothing.",
    ),
    confirmedAt: nullable(TIME),
    monitorIds: nullable(
      strings("The monitors they follow; null is the whole page."),
    ),
    secret: nullable(
      str(
        "A webhook's signing secret, only for a key that writes; null otherwise.",
      ),
    ),
    createdAt: TIME,
  }),
  SubscriberInput: obj({
    email: str(
      "The address to subscribe. It gets the confirmation mail and is subscribed once it opens the link. Instead of url.",
    ),
    url: str(
      "An https webhook that gets every incident update as signed JSON, or a Discord or Teams webhook for that channel. Instead of email.",
    ),
    monitorIds: strings(
      "Only these monitors' incidents. Left out, none or all of them: the whole page.",
    ),
  }),
  TeamMember: obj({
    id: str("The member id, for PATCH and DELETE."),
    userId: str("Their user id, for memberIds in alert settings."),
    name: str("Their name."),
    email: str("Their address."),
    role: str("What they can do.", { enum: ["owner", "admin", "member"] }),
    twoFactor: bool("Whether they sign in with two-factor."),
    joinedAt: TIME,
  }),
  TeamInvitation: obj({
    id: str("The invitation id."),
    email: str("Who it was sent to."),
    role: str("The role they join as.", { enum: ROLES }),
    expiresAt: TIME,
  }),
  Team: obj({
    team: obj({
      id: str("The team id, which is its owner's user id."),
      name: str("The team's name."),
      ownerEmail: str("The owner's address."),
      requireTwoFactor: bool("Whether people need two-factor sign-in."),
      seats: obj({
        used: int("People on the team, the owner included."),
        max: int("The most this server allows."),
      }),
    }),
    members: list(ref("TeamMember")),
    invitations: list(ref("TeamInvitation")),
  }),
  ApiKey: obj({
    id: str("The key id."),
    name: str("The name given at creation."),
    prefix: str("The first characters of the key, to tell keys apart."),
    access: str("read, or write for read and write.", {
      enum: ["read", "write"],
    }),
    pageId: nullable(
      str("The one page the key reaches, or null for every page."),
    ),
    madeBy: nullable(
      str(
        "The name of the connected app whose token made the key, or null for a key made in the dashboard or by another key. The key is deleted when the app is disconnected or its access revoked.",
      ),
    ),
    createdAt: TIME,
    lastUsedAt: nullable(TIME),
  }),
  ApiKeyInput: obj(
    {
      name: str("What the key is for, up to 60 characters."),
      access: str("read, or write for read and write. Default read.", {
        enum: ["read", "write"],
      }),
      pageId: nullable(
        str(
          "Hold the key to this page. Left out: every page, or the page the key making it is held to.",
        ),
      ),
    },
    ["name"],
  ),
  NewApiKey: obj({
    key: ref("ApiKey"),
    secret: str("The key itself, sk_... Shown here once and not stored."),
  }),
};

export const accountTags = [
  {
    name: "Alert destinations",
    description:
      "Where the account's alerts can go: email addresses, chat channels, pagers and webhooks. Pages pick from the list.",
  },
  {
    name: "Alert settings",
    description: "When a page's alerts go out and to whom, and a test alert.",
  },
  {
    name: "Subscribers",
    description:
      "A page's subscribers: email addresses that confirm, and webhooks and channels the owner adds.",
  },
  {
    name: "Team",
    description:
      "The people on the account, invitations, and roles. For the owner and admins.",
  },
  {
    name: "API keys",
    description:
      "The account's API keys. A key makes keys no broader than itself, and one made through a connected app is deleted when the app is disconnected or its access revoked. For the owner and admins.",
  },
];

const exampleDestination = {
  id: "5b0f3c1e-0000-4d2a-9f8e-7a6b5c4d3e2f",
  kind: "email",
  name: "ops@example.com",
  target: "ops@example.com",
  secret: null,
  eu: false,
  emergency: false,
  confirmed: false,
  available: true,
  pageIds: ["7c2d9e4a-0000-4b1c-8a3f-2e1d0c9b8a77"],
  createdAt: "2026-10-12T08:00:00.000Z",
};

const exampleSettings = {
  pageId: "7c2d9e4a-0000-4b1c-8a3f-2e1d0c9b8a77",
  alertsEnabled: true,
  alertOwnerEmail: true,
  repeatAlertMinutes: 30,
  regionHoldMinutes: 5,
  monthlyReport: false,
  destinationIds: [exampleDestination.id],
  destinations: [
    {
      id: exampleDestination.id,
      kind: "email",
      name: "ops@example.com",
      confirmed: true,
      available: true,
    },
  ],
  memberIds: [],
  escalationPolicyId: null,
  ackTimeoutMinutes: 0,
  subscriberOutageMinutes: 5,
};

const exampleSubscriber = {
  id: "2e8a6c4b-0000-4f1d-b3a9-0c8e6a4b2d10",
  pageId: "7c2d9e4a-0000-4b1c-8a3f-2e1d0c9b8a77",
  kind: "email",
  target: "ana@example.com",
  confirmed: false,
  confirmedAt: null,
  monitorIds: null,
  secret: null,
  createdAt: "2026-10-12T08:05:00.000Z",
};

const exampleTeam = {
  team: {
    id: "u-4f2a",
    name: "Acme",
    ownerEmail: "owner@example.com",
    requireTwoFactor: false,
    seats: { used: 2, max: 25 },
  },
  members: [
    {
      id: "m-1",
      userId: "u-4f2a",
      name: "Owen",
      email: "owner@example.com",
      role: "owner",
      twoFactor: true,
      joinedAt: "2026-09-01T09:00:00.000Z",
    },
  ],
  invitations: [
    {
      id: "i-1",
      email: "dee@example.com",
      role: "member",
      expiresAt: "2026-10-19T08:00:00.000Z",
    },
  ],
};

const exampleKey = {
  id: "k-9a1b",
  name: "CI",
  prefix: "sk_Ab3dEf",
  access: "write",
  pageId: "7c2d9e4a-0000-4b1c-8a3f-2e1d0c9b8a77",
  madeBy: null,
  createdAt: "2026-10-12T08:10:00.000Z",
  lastUsedAt: null,
};

const reach = (what: string) =>
  `A key held to one page, or a token held to one app, does not reach ${what}.`;

/** The paths of the account's setup. */
export function accountPaths() {
  const destination = (description: string) =>
    jsonResponse(description, obj({ destination: ref("AlertDestination") }), {
      destination: exampleDestination,
    });
  const settings = (description: string) =>
    jsonResponse(description, obj({ settings: ref("AlertSettings") }), {
      settings: exampleSettings,
    });
  return {
    "/alert-destinations": {
      get: {
        tags: ["Alert destinations"],
        operationId: "listAlertDestinations",
        summary: "List alert destinations",
        description: `The account's destinations, oldest first, with the pages that send to each. A key that writes also sees where each points. ${reach("the account's destinations")}`,
        responses: {
          "200": jsonResponse(
            "The destinations.",
            obj({ destinations: list(ref("AlertDestination")) }),
            { destinations: [exampleDestination] },
          ),
          ...errors(401, 403, 429, 500),
        },
      },
      post: {
        tags: ["Alert destinations"],
        operationId: "addAlertDestination",
        summary: "Add an alert destination",
        description:
          "Adds a destination to the account, ticked on pageIds. The same one again is found, not doubled. An email address is mailed a link and gets no alerts until it is opened. At most 50 destinations, and 20 on a page.",
        requestBody: jsonBody(ref("AlertDestinationInput"), {
          kind: "email",
          target: "ops@example.com",
          pageIds: exampleDestination.pageIds,
        }),
        responses: {
          "200": jsonResponse(
            "It was on the list already.",
            obj({
              destination: ref("AlertDestination"),
              created: bool("false."),
              confirmationSent: nullable(bool("null.")),
            }),
          ),
          "201": jsonResponse(
            "Added. For an email address, confirmationSent says whether the link went out.",
            obj({
              destination: ref("AlertDestination"),
              created: bool("true."),
              confirmationSent: nullable(
                bool("An email address: whether the link was mailed."),
              ),
            }),
            {
              destination: exampleDestination,
              created: true,
              confirmationSent: true,
            },
          ),
          ...errors(400, 401, 403, 422, 429, 500),
        },
      },
    },
    "/alert-destinations/{destinationId}": {
      patch: {
        tags: ["Alert destinations"],
        operationId: "updateAlertDestination",
        summary: "Change an alert destination",
        description:
          "Points it somewhere else and sets the pages that send to it; what the body leaves out stays. An email address and a Slack channel that was connected are not changed, only their pages.",
        parameters: [DESTINATION_PARAM],
        requestBody: jsonBody(ref("AlertDestinationPatch"), {
          pageIds: exampleDestination.pageIds,
        }),
        responses: {
          "200": destination("The destination."),
          ...errors(400, 401, 403, 404, 422, 429, 500),
        },
      },
      delete: {
        tags: ["Alert destinations"],
        operationId: "removeAlertDestination",
        summary: "Remove an alert destination",
        description:
          "Removes it from the account and from every page that sends to it.",
        parameters: [DESTINATION_PARAM],
        responses: {
          "204": { description: "Removed." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/alert-destinations/{destinationId}/resend": {
      post: {
        tags: ["Alert destinations"],
        operationId: "resendAlertDestinationLink",
        summary: "Send the confirmation link again",
        description:
          "Mails an email destination the link that confirms it. One already confirmed answers confirmed: true and sends nothing. The mail limits apply: a link held back is a 429.",
        parameters: [DESTINATION_PARAM],
        responses: {
          "200": jsonResponse(
            "Whether a link went out.",
            obj({
              sent: bool("true: a link was mailed."),
              confirmed: bool("true: it needed none."),
              destination: ref("AlertDestination"),
            }),
          ),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/alert-destinations/{destinationId}/test": {
      post: {
        tags: ["Alert destinations"],
        operationId: "testAlertDestination",
        summary: "Send a test alert",
        description:
          "Sends one test alert to the destination. One that refuses it answers sent: false with why. An email address that is not confirmed is a 409, and at most 5 test emails an hour go to one address.",
        parameters: [DESTINATION_PARAM],
        responses: {
          "200": jsonResponse(
            "Whether it took the alert.",
            obj({
              sent: bool("true: it took the alert."),
              error: nullable(str("What went wrong and what to do about it.")),
            }),
            { sent: true, error: null },
          ),
          ...errors(401, 403, 404, 409, 422, 429, 500),
        },
      },
    },
    "/pages/{pageId}/alert-settings": {
      get: {
        tags: ["Alert settings"],
        operationId: "getAlertSettings",
        summary: "A page's alert settings",
        description:
          "Whether alerts go out, how often they repeat, the destinations and people they go to, who is paged and when subscribers hear of an outage.",
        parameters: [PAGE_PARAM],
        responses: {
          "200": settings("The settings."),
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Alert settings"],
        operationId: "updateAlertSettings",
        summary: "Change a page's alert settings",
        description:
          "What the dashboard's Notifications tab saves; what the body leaves out stays. Everything is checked before anything is saved. The escalation policy and the acknowledgement time are for the owner's and admins' keys, with on-call.",
        parameters: [PAGE_PARAM],
        requestBody: jsonBody(ref("AlertSettingsPatch"), {
          repeatAlertMinutes: 30,
          destinationIds: [exampleDestination.id],
        }),
        responses: {
          "200": settings("The settings after the change."),
          ...errors(400, 401, 403, 404, 422, 429, 500),
        },
      },
    },
    "/pages/{pageId}/alert-settings/test": {
      post: {
        tags: ["Alert settings"],
        operationId: "testPageAlerts",
        summary: "Send a test alert for a page",
        description:
          "Sends one test alert to every destination the page sends to, as saved, and says which took it. A 409 when alerts are off or nothing can take them yet. Email is left out past 5 test emails an hour.",
        parameters: [PAGE_PARAM],
        responses: {
          "200": jsonResponse(
            "What each destination answered.",
            ref("PageAlertTest"),
            {
              sent: true,
              emailSkipped: false,
              results: [
                {
                  destinationId: exampleDestination.id,
                  kind: "email",
                  name: "email to ops@example.com",
                  sent: true,
                  error: null,
                },
              ],
            },
          ),
          ...errors(401, 403, 404, 409, 429, 500),
        },
      },
    },
    "/pages/{pageId}/subscribers": {
      get: {
        tags: ["Subscribers"],
        operationId: "listSubscribers",
        summary: "List a page's subscribers",
        description:
          "Newest first, a page at a time, with the counts by kind and the page's limit. A webhook shows its host, not its URL.",
        parameters: [
          PAGE_PARAM,
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", default: 25, minimum: 1, maximum: 100 },
            description: "How many, from 1 to 100.",
          },
          {
            name: "cursor",
            in: "query",
            schema: { type: "string" },
            description: "The cursor the last page gave, for the next.",
          },
          {
            name: "kind",
            in: "query",
            schema: { type: "string", enum: SUBSCRIBER_KINDS },
            description: "Only this kind.",
          },
          {
            name: "status",
            in: "query",
            schema: { type: "string", enum: ["confirmed", "unconfirmed"] },
            description: "Only confirmed, or only unconfirmed ones.",
          },
        ],
        responses: {
          "200": jsonResponse(
            "The subscribers.",
            obj({
              subscribers: list(ref("Subscriber")),
              cursor: nullable(
                str(
                  "Give it as ?cursor= for the next page; null when nothing is left.",
                ),
              ),
              counts: obj({
                total: int("All subscribers of the page."),
                confirmed: int("Those that have confirmed."),
                unconfirmed: int("Addresses that have not opened their link."),
                byKind: {
                  type: "object",
                  description: "The total for each kind.",
                  additionalProperties: { type: "integer" },
                },
              }),
              allowance: obj({
                cap: int(
                  "The most confirmed subscribers a page may have on this server.",
                ),
                confirmed: int("Confirmed subscribers now."),
              }),
            }),
            {
              subscribers: [exampleSubscriber],
              cursor: null,
              counts: {
                total: 1,
                confirmed: 0,
                unconfirmed: 1,
                byKind: {
                  email: 1,
                  webhook: 0,
                  slack: 0,
                  discord: 0,
                  teams: 0,
                },
              },
              allowance: {
                cap: 1000,
                confirmed: 0,
              },
            },
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
      post: {
        tags: ["Subscribers"],
        operationId: "addSubscriber",
        summary: "Add a subscriber",
        description:
          "An email address gets the confirmation mail the page's form sends and is not subscribed until its link is opened; it is never marked confirmed here. A webhook url is confirmed at once and answers with its signing secret, and a Discord or Teams webhook adds that channel. The server's subscriber limit and the mail limits apply. Bulk import is in the dashboard.",
        parameters: [PAGE_PARAM],
        requestBody: jsonBody(ref("SubscriberInput"), {
          email: "ana@example.com",
        }),
        responses: {
          "200": jsonResponse(
            "The address was on the list unconfirmed and its link was mailed again, or it was mailed too recently to send another.",
            obj({
              subscriber: ref("Subscriber"),
              created: bool("false."),
              confirmationSent: bool("Whether the link was mailed now."),
            }),
          ),
          "201": jsonResponse(
            "Added. confirmationSent says whether the confirmation mail went out; false when the mail limits held it back.",
            obj({
              subscriber: ref("Subscriber"),
              created: bool("true."),
              confirmationSent: nullable(
                bool("An email address: whether the confirmation mail went."),
              ),
            }),
            {
              subscriber: exampleSubscriber,
              created: true,
              confirmationSent: true,
            },
          ),
          ...errors(400, 401, 403, 404, 409, 422, 429, 500),
        },
      },
    },
    "/pages/{pageId}/subscribers/{subscriberId}": {
      delete: {
        tags: ["Subscribers"],
        operationId: "removeSubscriber",
        summary: "Remove a subscriber",
        parameters: [PAGE_PARAM, SUBSCRIBER_PARAM],
        responses: {
          "204": { description: "Removed." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/team": {
      get: {
        tags: ["Team"],
        operationId: "getTeam",
        summary: "The team",
        description: `The people with their roles, the invitations still open, and how many people it has. For the owner's and admins' keys. ${reach("the team")}`,
        responses: {
          "200": jsonResponse("The team.", ref("Team"), exampleTeam),
          ...errors(401, 403, 429, 500),
        },
      },
    },
    "/team/invitations": {
      post: {
        tags: ["Team"],
        operationId: "inviteMember",
        summary: "Invite someone",
        description:
          "Invites by email as an admin or a member, with the dashboard's mail, open for a week. The same role again sends a reminder and answers 200; another role replaces the invitation. The server's team size limit applies. At most 20 invitations wait, and the mail limits apply.",
        requestBody: jsonBody(
          obj(
            {
              email: str("Who to invite."),
              role: str("What they can do.", { enum: ROLES }),
            },
            ["email", "role"],
          ),
          { email: "dee@example.com", role: "member" },
        ),
        responses: {
          "200": jsonResponse(
            "A reminder for an invitation still open.",
            obj({
              invitation: ref("TeamInvitation"),
              renewed: bool("true."),
            }),
          ),
          "201": jsonResponse(
            "Invited. mailed says whether the mail went out.",
            obj({
              invitation: obj({
                id: str("The invitation id."),
                email: str("Who it was sent to."),
                role: str("The role they join as."),
                expiresAt: TIME,
                mailed: bool("Whether the invitation mail went."),
              }),
              renewed: bool("false."),
            }),
          ),
          ...errors(400, 401, 403, 409, 422, 429, 500),
        },
      },
    },
    "/team/invitations/{invitationId}": {
      delete: {
        tags: ["Team"],
        operationId: "cancelInvitation",
        summary: "Cancel an invitation",
        description: "Cancels one that has not been answered.",
        parameters: [INVITATION_PARAM],
        responses: {
          "204": { description: "Cancelled." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/team/members/{memberId}": {
      patch: {
        tags: ["Team"],
        operationId: "changeMemberRole",
        summary: "Change a role",
        description:
          "Makes a member an admin or an admin a member. The owner's role never changes. An admin made a member loses the invitations they sent.",
        parameters: [MEMBER_PARAM],
        requestBody: jsonBody(
          obj({ role: str("The new role.", { enum: ROLES }) }, ["role"]),
          { role: "admin" },
        ),
        responses: {
          "200": jsonResponse(
            "The member.",
            obj({ member: ref("TeamMember") }),
          ),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Team"],
        operationId: "removeMember",
        summary: "Remove a person",
        description:
          "Removes them from the team. The API keys they made stop working and the invitations they sent are cancelled. The owner stays.",
        parameters: [MEMBER_PARAM],
        responses: {
          "204": { description: "Removed." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/keys": {
      get: {
        tags: ["API keys"],
        operationId: "listApiKeys",
        summary: "List API keys",
        description:
          "Newest first, never the key itself. For the owner's and admins' keys. A key held to one page sees the keys held to its page.",
        responses: {
          "200": jsonResponse("The keys.", obj({ keys: list(ref("ApiKey")) }), {
            keys: [exampleKey],
          }),
          ...errors(401, 403, 429, 500),
        },
      },
      post: {
        tags: ["API keys"],
        operationId: "createApiKey",
        summary: "Make an API key",
        description:
          "Needs a key that writes, and the owner's or an admin's. The new key is no broader than the one making it: not more access, and from a key held to one page only for that page (a 403 otherwise). A token follows its person's role and scope, and a key made through a connected app is deleted when the app is disconnected or its access revoked (madeBy names it). At most 25 keys. The secret is in this answer once and is not stored.",
        requestBody: jsonBody(ref("ApiKeyInput"), {
          name: "CI",
          access: "write",
          pageId: exampleKey.pageId,
        }),
        responses: {
          "201": jsonResponse("The key and its secret.", ref("NewApiKey"), {
            key: exampleKey,
            secret: "sk_Ab3dEf...",
          }),
          ...errors(400, 401, 403, 422, 429, 500),
        },
      },
    },
    "/keys/{keyId}": {
      delete: {
        tags: ["API keys"],
        operationId: "revokeApiKey",
        summary: "Revoke an API key",
        description:
          "Whatever uses it stops working. A key held to one page revokes only the keys held to its page.",
        parameters: [KEY_PARAM],
        responses: {
          "204": { description: "Revoked." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
  };
}
