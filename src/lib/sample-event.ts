import type { StoredEvent } from "../../intake/event";

/**
 * The event the sample error page shows before an app has sent one: a
 * Next.js route failing on a cart item without a product, as intake would
 * store it. Times are relative to `now`, so it always reads as recent.
 */
export function sampleEvent(now: number): StoredEvent {
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  return {
    v: 1,
    eventId: "6f1c2b9d4a8e4c0fb7d35e21a9c4e870",
    timestamp: at(4 * 60_000),
    received: at(4 * 60_000 - 300),
    level: "error",
    platform: "node",
    environment: "production",
    release: "web@2.14.0",
    dist: "",
    serverName: "web-1",
    transaction: "POST /checkout",
    logger: "",
    type: "error",
    title: "TypeError: Cannot read properties of undefined (reading 'price')",
    culprit: "POST /checkout",
    message: "Cannot read properties of undefined (reading 'price')",
    exceptions: [
      {
        type: "TypeError",
        value: "Cannot read properties of undefined (reading 'price')",
        module: "",
        mechanism: {
          type: "onunhandledrejection",
          handled: false,
          synthetic: false,
        },
        frames: [
          {
            file: "node_modules/next/dist/server/route-modules/app-route/module.js",
            path: "/app/node_modules/next/dist/server/route-modules/app-route/module.js",
            module: "",
            function: "AppRouteRouteModule.do",
            line: 314,
            column: 22,
            inApp: false,
          },
          {
            file: "app/checkout/route.ts",
            path: "/app/app/checkout/route.ts",
            module: "",
            function: "POST",
            line: 42,
            column: 30,
            inApp: true,
            preContext: [
              "export async function POST(request: Request) {",
              "  const session = await getSession(request);",
              "  const cart = await loadCart(session.cartId);",
            ],
            contextLine:
              "  const total = cart.items.reduce((sum, i) => sum + i.product.price, 0);",
            postContext: ["  return Response.json({ total });", "}"],
          },
          {
            file: "app/checkout/route.ts",
            path: "/app/app/checkout/route.ts",
            module: "",
            function: "<anonymous>",
            line: 42,
            column: 64,
            inApp: true,
          },
        ],
      },
    ],
    stacktrace: [],
    breadcrumbs: [
      {
        timestamp: at(9 * 60_000),
        type: "navigation",
        category: "navigation",
        level: "info",
        message: "/cart to /checkout",
      },
      {
        timestamp: at(8 * 60_000),
        type: "http",
        category: "fetch",
        level: "info",
        message: "GET /api/cart 200",
      },
      {
        timestamp: at(5 * 60_000),
        type: "default",
        category: "ui.click",
        level: "info",
        message: "button#pay",
      },
      {
        timestamp: at(4 * 60_000 + 200),
        type: "http",
        category: "fetch",
        level: "error",
        message: "POST /checkout 500",
      },
    ],
    contexts: {
      runtime: { name: "node", version: "v22.11.0" },
      os: { name: "Linux", version: "6.8" },
    },
    request: {
      url: "https://shop.example.com/checkout",
      method: "POST",
      query: "",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh) Firefox/131.0",
        Cookie: "[Filtered]",
      },
    },
    user: { id: "8812", email: "", username: "", ip: "", name: "" },
    tags: {
      environment: "production",
      release: "web@2.14.0",
      browser: "Firefox 131",
      os: "macOS 15.1",
      url: "/checkout",
      handled: "no",
    },
    extra: {},
    fingerprint: [],
    grouping: {
      rule: "in_app_frames",
      parts: [
        "TypeError",
        "app/checkout/route.ts:POST",
        "app/checkout/route.ts:<anonymous>",
      ],
      hash: "0",
    },
    sdk: { name: "sentry.javascript.nextjs", version: "10.2.0" },
    modules: {},
    handled: false,
  };
}
