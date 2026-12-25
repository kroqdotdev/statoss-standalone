/**
 * The OpenAPI paths and shapes for making and changing a status page: the
 * page itself, its logo and favicon, its own domain, who can open it, and
 * checking a monitor now. openapi.ts merges them into the document; they
 * are written by hand next to the handlers (src/lib/api-pages.ts).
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

const ERROR_TEXT: Record<number, string> = {
  400: "The body did not pass validation.",
  401: "No key, or a key that is not valid.",
  403: "A read-only key on a write route, or a key that may not do this.",
  404: "Nothing by that id that this key reaches.",
  409: "It cannot be done as things stand.",
  422: "A limit of this server is reached.",
  429: "More than 120 requests in a minute on this key. Retry-After says in how many seconds the minute is up.",
  500: "Something went wrong on the server.",
};

function errors(...codes: Array<number | [number, string]>) {
  return Object.fromEntries(
    codes.map((c) => {
      const [code, text] = Array.isArray(c) ? c : [c, ERROR_TEXT[c]];
      return [
        String(code),
        {
          description: text,
          ...(code === 429
            ? {
                headers: {
                  "Retry-After": {
                    description: "Seconds until the minute is up.",
                    schema: { type: "integer" },
                  },
                },
              }
            : {}),
          content: { "application/json": { schema: ref("Error") } },
        },
      ];
    }),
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

const PAGE_PARAM = {
  name: "pageId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The page id, from GET /pages.",
};

const imageBody = {
  required: true,
  description:
    "The image itself, not wrapped in JSON, with its type in Content-Type. Up to 512 KB.",
  content: Object.fromEntries(
    [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "image/svg+xml",
      "image/x-icon",
    ].map((type) => [type, { schema: { type: "string", format: "binary" } }]),
  ),
};

const examplePage = {
  id: "9b1d4f2a-1111-4e3c-9a8b-7c6d5e4f3a2b",
  name: "Northwind",
  slug: "northwind",
  projectId: "3c2b1a09-5555-4d6e-8f7a-9b8c7d6e5f4a",
  url: "https://status.example.com/s/northwind",
  customDomain: null,
  description: null,
  supportUrl: null,
  timezone: "UTC",
  uptimeTarget: null,
  passwordProtected: false,
  private: false,
  showDeploys: false,
  showLocations: true,
  latencyLocations: null,
  homePlaces: null,
  uptimeRegions: null,
  accent: null,
  theme: "auto",
  noindex: false,
  range: "24h",
  poweredBy: true,
  foldGroups: false,
  overview: true,
  overviewHidden: [],
  vendorsCount: true,
  logoUrl: null,
  faviconUrl: null,
  createdAt: "2026-10-12T08:00:00.000Z",
};

const exampleDomain = {
  domain: "status.example.com",
  live: true,
};

export const pageApiSchemas: Record<string, Schema> = {
  PageInput: obj({
    name: str("1 to 80 characters. Left out, taken from url."),
    slug: str(
      "The address under /s/ on this server: 3 to 40 lowercase letters, digits and hyphens. Left out, one is made from the name.",
    ),
    url: str(
      "The first monitor's address. Without a scheme, https:// is added. The page is made without a monitor when the server's limits leave no room for one.",
    ),
    projectId: str(
      "The project it goes in, from GET /projects. Left out, a new project of its name.",
    ),
  }),
  PageCreated: obj(
    {
      page: ref("Page"),
      monitor: nullable(ref("Monitor")),
      monitorError: str(
        "Only when url was given and the limits left no room for the monitor: why the page was made without it.",
      ),
    },
    ["page", "monitor"],
  ),
  PageRemoval: obj(
    {
      done: bool("false: nothing was deleted."),
      confirm: bool("true: send confirm to go ahead."),
      summary: str("What deleting the page would remove."),
      page: ref("Page"),
      monitors: int("How many monitors it has."),
    },
    ["done", "confirm", "summary", "page", "monitors"],
  ),
  Asset: obj({
    kind: str("logo or favicon.", { enum: ["logo", "favicon"] }),
    url: str("Where the image is served."),
    contentType: str("The type it was stored as."),
    bytes: int("Its size."),
    updatedAt: TIME,
  }),
  DomainInput: obj(
    {
      domain: str(
        "A hostname such as status.example.com, without a path. A scheme is dropped.",
      ),
    },
    ["domain"],
  ),
  Domain: obj({
    domain: nullable(str("The hostname, or null when the page has none.")),
    live: bool(
      "Whether the page answers on it. A saved domain is served at once; the proxy in front of the server gets its certificate.",
    ),
  }),
  Access: obj({
    pageId: str("The page."),
    mode: str("public, password or private.", {
      enum: ["public", "password", "private"],
    }),
    private: bool("Only the people and email domains allowed open the page."),
    passwordProtected: bool("A shared password is set. It is never shown."),
    viewerDomains: {
      ...list(str("An email domain.")),
      description: "Private page: email domains whose addresses may open it.",
    },
    viewerNetworks: nullable({
      ...list(str("An address or CIDR range.")),
      description: "Private page: networks that open it without signing in.",
    }),
    viewers: {
      ...list(
        obj({
          email: str("Lower case."),
          addedAt: TIME,
          lastSignedInAt: nullable(TIME),
        }),
      ),
      description:
        "The people on a private page's list. Only in the answer to a key that can write; a read key gets the rest without it.",
    },
    allowed: obj({
      private: bool("Always true: every page may be private."),
      password: bool("Always true: every page may have a password."),
      networks: bool("Always true: every private page may list networks."),
    }),
  }),
  AccessPatch: obj({
    private: bool(
      "true makes the page private and takes its password away; false opens it. A new viewer secret signs everyone out when it flips.",
    ),
    password: nullable(
      str(
        "A shared password, 6 to 200 characters, for a page that is not private. Null takes it away.",
      ),
    ),
    viewerDomains: {
      ...list(str("An email domain.")),
      description:
        "Private page: email domains whose addresses may open it. Replaces the list. Domains anyone can have an address at, such as gmail.com, are refused.",
    },
    viewerNetworks: {
      ...list(str("An address or CIDR range.")),
      description:
        "Private page: networks that open it without signing in. Replaces the list.",
    },
    addViewers: {
      ...list(str("An email address.")),
      description:
        "People to allow, up to 100. Each is mailed a link while the page is private.",
    },
    removeViewers: {
      ...list(str("An email address.")),
      description: "People to take off the list, up to 100.",
    },
    signOutViewers: bool(
      "true signs every viewer out and changes the page's key.",
    ),
  }),
  MonitorCheck: obj(
    {
      monitor: ref("Monitor"),
      check: nullable(
        obj({
          at: TIME,
          ok: bool("Whether it passed."),
          statusCode: nullable(int("http: the status received.")),
          latencyMs: nullable(int("The response time, in milliseconds.")),
          error: nullable(str("Why it failed, when it did.")),
          message: str("The result in a sentence."),
        }),
      ),
    },
    ["monitor", "check"],
  ),
};

export const pageSettingsTag = {
  name: "Page settings",
  description:
    "A page's logo, favicon, own domain and who can open it. The logo and favicon are sent as the image itself, not JSON, and have no MCP tool.",
};

export function createPageOperation() {
  return {
    tags: ["Pages"],
    operationId: "createPage",
    summary: "Make a page",
    description:
      "Makes a status page, and its first monitor when url is given. Needs a key for every page; a key held to one page gets a 403. The server's limit on pages applies. It goes in projectId's project, else a new project of its name.",
    requestBody: jsonBody(ref("PageInput"), {
      name: "Northwind",
      slug: "northwind",
      url: "https://api.northwind.example/health",
    }),
    responses: {
      "201": jsonResponse("The page, and its monitor.", ref("PageCreated"), {
        page: examplePage,
        monitor: null,
      }),
      ...errors(400, 401, 403, 409, 422, 429, 500),
    },
  };
}

export function deletePageOperation() {
  return {
    tags: ["Pages"],
    operationId: "deletePage",
    summary: "Delete a page",
    description:
      "Deletes the page with its monitors, history, incidents and subscribers, and frees its address. Only a key made by the team's owner or an admin can. Send confirm as the page's address, in the query or the body; without it the answer is 200 with what would go and nothing is deleted.",
    parameters: [
      PAGE_PARAM,
      {
        name: "confirm",
        in: "query",
        required: false,
        schema: { type: "string" },
        description: "The page's address, its slug, exactly.",
      },
    ],
    responses: {
      "200": jsonResponse(
        "Without confirm: what would go.",
        ref("PageRemoval"),
      ),
      "204": { description: "Deleted." },
      ...errors(400, 401, 403, 404, 429, 500),
    },
  };
}

export function pageSettingsPaths() {
  const assetPath = (kind: "logo" | "favicon", what: string) => ({
    parameters: [PAGE_PARAM],
    put: {
      tags: [pageSettingsTag.name],
      operationId: kind === "logo" ? "setLogo" : "setFavicon",
      summary: `Set the ${kind}`,
      description: `${what} PNG, JPEG, WebP, GIF, SVG or ICO, up to 512 KB. Send the file as the body.`,
      requestBody: imageBody,
      responses: {
        "200": jsonResponse("The stored image.", obj({ asset: ref("Asset") }), {
          asset: {
            kind,
            url: `${examplePage.url}/${kind}?v=1760256000000`,
            contentType: "image/png",
            bytes: 8123,
            updatedAt: "2026-10-12T08:00:00.000Z",
          },
        }),
        ...errors(400, 401, 403, 404, 429, 500),
      },
    },
    delete: {
      tags: [pageSettingsTag.name],
      operationId: kind === "logo" ? "removeLogo" : "removeFavicon",
      summary: `Remove the ${kind}`,
      responses: {
        "204": { description: "Removed, or there was none." },
        ...errors(401, 403, 404, 429, 500),
      },
    },
  });
  return {
    "/pages/{pageId}/logo": assetPath(
      "logo",
      "Shown above the headline and at the top of update emails.",
    ),
    "/pages/{pageId}/favicon": assetPath(
      "favicon",
      "The icon in the visitor's browser tab. Without one, the logo is used.",
    ),
    "/pages/{pageId}/domain": {
      parameters: [PAGE_PARAM],
      put: {
        tags: [pageSettingsTag.name],
        operationId: "setCustomDomain",
        summary: "Set the page's own domain",
        description:
          "Serves the page at a hostname of its own, from the next request on. Point the hostname's DNS at this server; the proxy in front of it gets the certificate (see /docs/domains). A hostname another page has is a 409.",
        requestBody: jsonBody(ref("DomainInput"), {
          domain: "status.example.com",
        }),
        responses: {
          "200": jsonResponse(
            "Where the domain stands.",
            obj({ domain: ref("Domain") }),
            {
              domain: exampleDomain,
            },
          ),
          ...errors(400, 401, 403, 404, 409, 429, 500),
        },
      },
      delete: {
        tags: [pageSettingsTag.name],
        operationId: "removeCustomDomain",
        summary: "Remove the page's own domain",
        description:
          "Takes the hostname off the page, which keeps its address under /s/. Another page may use the hostname after.",
        responses: {
          "204": { description: "Removed, or there was none." },
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/pages/{pageId}/domain/check": {
      parameters: [PAGE_PARAM],
      post: {
        tags: [pageSettingsTag.name],
        operationId: "checkCustomDomain",
        summary: "Check the page's own domain",
        description:
          "Where the page's domain stands. A saved domain is served at once, so this answers as the PUT did; kept for older scripts.",
        responses: {
          "200": jsonResponse(
            "Where the domain stands.",
            obj({ domain: ref("Domain") }),
            { domain: exampleDomain },
          ),
          ...errors(401, 403, 404, 429, 500),
        },
      },
    },
    "/pages/{pageId}/access": {
      parameters: [PAGE_PARAM],
      get: {
        tags: [pageSettingsTag.name],
        operationId: "getAccess",
        summary: "Who can open the page",
        description:
          "Public, behind a shared password, or private to the people and email domains allowed. A password or its hash is never shown. The list of people (viewers) is in the answer to a write key only.",
        responses: {
          "200": jsonResponse(
            "Who can open it.",
            obj({ access: ref("Access") }),
          ),
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: [pageSettingsTag.name],
        operationId: "updateAccess",
        summary: "Change who can open the page",
        description:
          "Send only what changes. A page is private or has a password, never both. Each person added to a private page is mailed a link, or shown one to copy when the server has no mail.",
        requestBody: jsonBody(ref("AccessPatch"), {
          private: true,
          viewerDomains: ["northwind.example"],
          addViewers: ["ana@partner.example"],
        }),
        responses: {
          "200": jsonResponse(
            "Who can open it now.",
            obj({ access: ref("Access") }),
          ),
          ...errors(400, 401, 403, 404, 422, 429, 500),
        },
      },
    },
    "/pages/{pageId}/monitors/{monitorId}/check": {
      parameters: [
        PAGE_PARAM,
        {
          name: "monitorId",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      ],
      post: {
        tags: ["Monitors"],
        operationId: "checkMonitor",
        summary: "Check a monitor now",
        description:
          "Runs one check and records it, as the dashboard's Check now does. Twelve a minute for the team; past that, a 429. A monitor the server's limits have paused, or one archived, is not checked (409).",
        responses: {
          "200": jsonResponse(
            "The monitor and what the check found.",
            ref("MonitorCheck"),
          ),
          ...errors(401, 403, 404, 409, 429, 500),
        },
      },
    },
  };
}
