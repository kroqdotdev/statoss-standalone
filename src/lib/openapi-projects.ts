import { MARK_HUES } from "./app-mark";

/**
 * The OpenAPI paths and shapes of projects: the products a team runs, each
 * holding status pages and apps. In the document whatever else is on,
 * since every page is in one. openapi.ts merges them in.
 */

type Schema = Record<string, unknown>;

const str = (description: string, extra: Schema = {}): Schema => ({
  type: "string",
  description,
  ...extra,
});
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
  403: "A read-only key on a write route, or a key held to one page, which cannot make, change or remove projects.",
  404: "Nothing by that id or slug that this key reaches.",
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

const PROJECT_PARAM = {
  name: "project",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The project's id or slug, from GET /projects.",
};

const member = (what: string): Schema =>
  obj(
    {
      id: str(`The ${what}'s id.`),
      name: str(`The ${what}'s name.`),
      slug: str(`The ${what}'s slug.`),
    },
    ["id", "name", "slug"],
  );

const exampleProject = {
  id: "3c2b1a09-5555-4d6e-8f7a-9b8c7d6e5f4a",
  name: "Northwind",
  slug: "northwind",
  hue: "purple",
  createdAt: "2026-09-01T08:00:00.000Z",
  pages: [
    {
      id: "9b1d4f2a-1111-4e3c-9a8b-7c6d5e4f3a2b",
      name: "Northwind",
      slug: "northwind",
    },
  ],
  apps: [
    {
      id: "6e5d4c3b-7777-4b8a-9c0d-1e2f3a4b5c6d",
      name: "Checkout API",
      slug: "checkout-api",
    },
  ],
};

export const projectSchemas: Record<string, Schema> = {
  Project: obj(
    {
      id: str("The project id."),
      name: str("The project's name, up to 80 characters."),
      slug: str("Unique in the team. Works wherever a project id does."),
      hue: str("The colour its marks are drawn in.", {
        enum: [...MARK_HUES],
      }),
      createdAt: TIME,
      pages: {
        ...list(member("status page")),
        description: "The status pages in it that this key reaches.",
      },
      apps: {
        ...list(member("app")),
        description:
          "The apps in it that this key reaches. Empty for a team without errors.",
      },
    },
    ["id", "name", "slug", "hue", "createdAt", "pages", "apps"],
  ),
};

/** The paths of the projects, which are in the document always. */
export function projectPaths() {
  const one = (description: string) =>
    jsonResponse(description, obj({ project: ref("Project") }), {
      project: exampleProject,
    });
  return {
    "/projects": {
      get: {
        tags: ["Projects"],
        operationId: "listProjects",
        summary: "List projects",
        description:
          "The team's projects by name, each with its status pages and apps. A key held to one page gets only the project that page is in.",
        responses: {
          "200": jsonResponse(
            "The projects.",
            obj({ projects: list(ref("Project")) }),
            { projects: [exampleProject] },
          ),
          ...errors(401, 429, 500),
        },
      },
      post: {
        tags: ["Projects"],
        operationId: "createProject",
        summary: "Make a project",
        description:
          "Makes an empty project. Its slug and colour are chosen for it; change them with updateProject. At most 150 projects. A key held to one page cannot make projects, as it cannot make pages.",
        requestBody: jsonBody(
          obj({ name: str("1 to 80 characters.") }, ["name"]),
          { name: "Northwind" },
        ),
        responses: {
          "201": one("The project."),
          ...errors(400, 401, 403, 429, 500),
        },
      },
    },
    "/projects/{project}": {
      get: {
        tags: ["Projects"],
        operationId: "getProject",
        summary: "One project",
        description: "Its name, slug, colour, status pages and apps.",
        parameters: [PROJECT_PARAM],
        responses: {
          "200": one("The project."),
          ...errors(401, 404, 429, 500),
        },
      },
      patch: {
        tags: ["Projects"],
        operationId: "updateProject",
        summary: "Change a project",
        description:
          "Name, slug or hue; what the body leaves out stays, and a field that is not one of these is a 400. Move a page or an app with projectId on updatePage or updateApp.",
        parameters: [PROJECT_PARAM],
        requestBody: jsonBody(
          obj({
            name: str("1 to 80 characters."),
            slug: str("Lowercase letters, digits and dashes, up to 40."),
            hue: str("One of the colours a mark is drawn in.", {
              enum: [...MARK_HUES],
            }),
          }),
          { name: "Northwind Trading", hue: "teal" },
        ),
        responses: {
          "200": one("The project after the change."),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
      delete: {
        tags: ["Projects"],
        operationId: "removeProject",
        summary: "Remove a project",
        description:
          "Removes a project that holds no status page and no app. One that does is a 409: move or remove them first. So is one whose on-call holds sources or alerts: the dashboard's Project settings removes it with them, after asking.",
        parameters: [PROJECT_PARAM],
        responses: {
          "204": { description: "Removed." },
          ...errors(
            401,
            403,
            404,
            [
              409,
              "The project still holds a status page or an app, or its on-call holds sources or alerts.",
            ],
            429,
            500,
          ),
        },
      },
    },
  };
}

export const projectTag = {
  name: "Projects",
  description:
    "The products a team runs. Each holds status pages and apps, and every page and app is in exactly one.",
};
