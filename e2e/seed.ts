/**
 * Fills a fresh database for the browser journeys: one owner with a page
 * in trouble (an outage with an open incident, a slow monitor, a past
 * post-mortem, groups, several check types, a component, subscribers,
 * deploy markers, three regions), a locked page, a private page, and an
 * empty page.
 * Run before the server starts; the file is named by DB_PATH.
 *
 *   DB_PATH=.e2e/e2e.db pnpm exec tsx e2e/seed.ts
 */
import { rmSync } from "node:fs";
import { hashPassword } from "better-auth/crypto";
import { openDb } from "@/db";
import { eq } from "drizzle-orm";
import {
  account,
  appRelease,
  issue,
  alertDestination,
  deploy,
  incident,
  incidentMonitor,
  incidentTemplate,
  incidentUpdate,
  monitor,
  pageAlertDestination,
  pageViewer,
  prober,
  statusPage,
  subscriber,
  user,
} from "@/db/schema";
import {
  insertCheck,
  insertRegionCheck,
  setRegionStates,
  setState,
} from "@/lib/checks";
import { triggerAlert } from "@/lib/alert-records";
import { recordSeen } from "@/lib/app-schema";
import { createApp } from "@/lib/apps";
import { recordComponentState } from "@/lib/component-history";
import { applyGroups } from "@/lib/errors-sync";
import { createRule, defaultRuleInput } from "@/lib/issue-alerts";
import { shortId } from "@/lib/issues";
import { hashPassword as hashPagePassword } from "@/lib/page-access";
import { ensureProjects, movePage } from "@/lib/projects";

export const OWNER = {
  email: "owner@example.com",
  password: "journey-Passw0rd",
};
export const PAGE_PASSWORD = "letmein";
/** On the private page's list. */
export const VIEWER_EMAIL = "viewer@example.com";
/** One person to invite per project, so the desktop and phone runs do not meet. */
export const TEAMMATE_PASSWORD = "teammate-Passw0rd";

async function main() {
  const path = process.env.DB_PATH;
  if (!path) throw new Error("DB_PATH is not set");
  // The seed wipes the file first, so it only ever touches the journeys'
  // own folder: a shell with a real .env exported must not lose its database.
  if (!/(^|\/)\.e2e\//.test(path))
    throw new Error(`DB_PATH must be under .e2e/, not ${path}`);
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(path + suffix, { force: true });
  const { db, sqlite } = openDb(path);
  const now = Date.now();
  const H = 3600_000;
  const MIN = 60_000;
  const DAY = 24 * H;

  db.insert(user)
    .values({
      id: "u1",
      name: "Owner",
      email: OWNER.email,
      emailVerified: true,
      // The first account, so the server's admin.
      createdAt: new Date(now - 60 * DAY),
    })
    .run();
  db.insert(account)
    .values({
      id: "a1",
      accountId: "u1",
      providerId: "credential",
      userId: "u1",
      password: await hashPassword(OWNER.password),
    })
    .run();
  // One person per project who sets up two-factor sign-in, so the desktop
  // and phone runs do not meet.
  for (const project of ["desktop", "phone"]) {
    db.insert(user)
      .values({
        id: `twofactor-${project}`,
        name: `Tove ${project}`,
        email: `twofactor-${project}@example.com`,
        emailVerified: true,
      })
      .run();
    db.insert(account)
      .values({
        id: `a-twofactor-${project}`,
        accountId: `twofactor-${project}`,
        providerId: "credential",
        userId: `twofactor-${project}`,
        password: await hashPassword(TEAMMATE_PASSWORD),
      })
      .run();
  }
  for (const project of ["desktop", "phone"]) {
    db.insert(user)
      .values({
        id: `teammate-${project}`,
        name: `Tess ${project}`,
        email: `teammate-${project}@example.com`,
        emailVerified: true,
      })
      .run();
    db.insert(account)
      .values({
        id: `a-teammate-${project}`,
        accountId: `teammate-${project}`,
        providerId: "credential",
        userId: `teammate-${project}`,
        password: await hashPassword(TEAMMATE_PASSWORD),
      })
      .run();
  }
  // The probers besides this server, which is helsinki (playwright.config.ts).
  // The last two are named by Fly.io's region codes.
  db.insert(prober)
    .values(
      [
        {
          name: "falkenstein",
          label: "Falkenstein, Germany",
          region: "Europe",
        },
        { name: "iad", region: "North America" },
        { name: "sin", region: "Asia" },
      ].map((p) => ({
        ...p,
        firstSeenAt: now - 40 * DAY,
        lastSeenAt: now - MIN,
      })),
    )
    .run();
  db.insert(statusPage)
    .values({
      id: "p1",
      userId: "u1",
      name: "Northwind",
      slug: "northwind",
      showDeploys: true,
      uptimeTarget: 99.9,
      description: "Status of the Northwind API, dashboard and checkout.",
      supportUrl: "https://northwind.example/support",
      createdAt: new Date(now - 40 * DAY),
      setupDoneAt: new Date(now - 39 * DAY),
    })
    .run();
  db.insert(statusPage)
    .values({
      id: "p2",
      userId: "u1",
      name: "Northwind Internal",
      slug: "northwind-internal",
      passwordHash: hashPagePassword(PAGE_PASSWORD),
      theme: "dark",
      accent: "#e0a526",
      defaultRange: "7d",
      poweredBy: false,
      createdAt: new Date(now - 10 * DAY),
      setupDoneAt: new Date(now - 10 * DAY),
    })
    .run();
  db.insert(statusPage)
    .values({
      id: "p3",
      userId: "u1",
      name: "Fresh page",
      slug: "fresh-page",
      createdAt: new Date(now - MIN),
    })
    .run();
  // A private page: one person on its list, and one email domain.
  db.insert(statusPage)
    .values({
      id: "p4",
      userId: "u1",
      name: "Northwind Partners",
      slug: "northwind-partners",
      isPrivate: true,
      viewerSecret: "journey-viewer-secret",
      viewerDomains: ["partner.example"],
      createdAt: new Date(now - 5 * DAY),
      setupDoneAt: new Date(now - 5 * DAY),
    })
    .run();
  db.insert(pageViewer)
    .values({
      id: "pv1",
      pageId: "p4",
      email: VIEWER_EMAIL,
      createdAt: new Date(now - 5 * DAY),
    })
    .run();

  const mons = [
    {
      id: "m1",
      name: "API",
      url: "https://api.northwind.example/health",
      groupName: "Core",
      slowThresholdMs: 400,
      base: 110,
    },
    {
      id: "m2",
      name: "Dashboard",
      url: "https://app.northwind.example",
      groupName: "Core",
      slowThresholdMs: 600,
      base: 180,
    },
    {
      id: "m3",
      name: "Checkout",
      url: "https://checkout.northwind.example/ping",
      groupName: "Payments",
      slowThresholdMs: null,
      base: 240,
    },
    {
      id: "m4",
      name: "Marketing site with a rather long name that wraps",
      url: "https://www.northwind.example",
      groupName: null,
      slowThresholdMs: null,
      base: 70,
    },
  ];
  mons.forEach((m, i) =>
    db
      .insert(monitor)
      .values({
        id: m.id,
        pageId: "p1",
        name: m.name,
        url: m.url,
        groupName: m.groupName,
        slowThresholdMs: m.slowThresholdMs,
        position: i,
        createdAt: new Date(now - 40 * DAY),
      })
      .run(),
  );
  db.insert(monitor)
    .values({
      id: "m5",
      pageId: "p1",
      name: "Postgres",
      type: "tcp",
      url: "db.northwind.example",
      port: 5432,
      groupName: "Core",
      position: 4,
    })
    .run();
  db.insert(monitor)
    .values({
      id: "m6",
      pageId: "p1",
      name: "Nightly backup",
      type: "heartbeat",
      url: "",
      heartbeatToken: "hb-token-for-the-journeys",
      heartbeatPeriodSeconds: 86400,
      heartbeatGraceSeconds: 3600,
      heartbeatLastAt: now - 5 * H,
      position: 5,
    })
    .run();
  db.insert(monitor)
    .values({
      id: "m7",
      pageId: "p1",
      name: "TLS certificate",
      type: "certificate",
      url: "northwind.example",
      port: 443,
      warnDays: 14,
      position: 6,
    })
    .run();
  db.insert(monitor)
    .values({
      id: "c0",
      pageId: "p1",
      name: "Mobile app",
      type: "component",
      url: "",
      groupName: "Core",
      position: 7,
    })
    .run();
  db.insert(monitor)
    .values({
      id: "q1",
      pageId: "p2",
      name: "Admin",
      url: "https://admin.northwind.example",
      position: 0,
    })
    .run();

  // The regions take turns, and a region's places take turns inside it;
  // each place reads the sites at its own distance.
  const regions: Array<{
    region: string;
    places: Array<[string, number]>;
  }> = [
    {
      region: "europe",
      places: [
        ["helsinki", 1.0],
        ["falkenstein", 1.5],
      ],
    },
    { region: "north-america", places: [["iad", 3.4]] },
    { region: "asia", places: [["sin", 5.2]] },
  ];
  let seed = 11;
  const rnd = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  sqlite.transaction(() => {
    for (const m of mons) {
      // 13 days of raw checks at 5 minute steps, the last 26 hours every minute.
      for (
        let t = now - 13 * DAY, i = 0;
        t < now;
        t += t > now - 26 * H ? MIN : 5 * MIN, i++
      ) {
        const turn = regions[i % 3];
        const [location, f] =
          turn.places[Math.floor(i / 3) % turn.places.length];
        // Checkout is down everywhere now; the website was down from North
        // America alone for 25 minutes three days ago.
        const outage = m.id === "m3" && t > now - 40 * MIN;
        const past =
          m.id === "m1" && t > now - 3 * DAY && t < now - 3 * DAY + 25 * MIN;
        const slow = m.id === "m2" && t > now - 90 * MIN;
        const reading = (factor: number) =>
          Math.round(
            m.base * factor * (slow ? 4.2 : 1) * (0.85 + rnd() * 0.35),
          );
        if (outage || past) {
          // While something is down every region checks every run.
          const failing = outage ? regions : [regions[1]];
          const at = insertCheck(sqlite, {
            monitorId: m.id,
            ts: t,
            ok: 0,
            statusCode: outage ? 503 : null,
            latencyMs: null,
            error: outage ? "unexpected status 503" : "timeout",
            location: failing[0].places[0][0],
            remoteOk: 0,
            remoteLocation: failing[0].places[failing[0].places.length - 1][0],
          });
          for (const r of regions) {
            if (r === failing[0]) continue;
            const [place, factor] = r.places[0];
            const down = failing.includes(r);
            insertRegionCheck(sqlite, {
              monitorId: m.id,
              ts: at,
              region: r.region,
              location: place,
              ok: down ? 0 : 1,
              statusCode: down ? 503 : 200,
              latencyMs: down ? null : reading(factor),
              error: down ? "unexpected status 503" : null,
            });
          }
        } else {
          const ms = reading(f);
          insertCheck(sqlite, {
            monitorId: m.id,
            ts: t,
            ok: 1,
            statusCode: 200,
            latencyMs: ms,
            error: null,
            location,
            // Response times count from Europe unless the page says more.
            latencyCounted: turn.region === "europe" ? 1 : 0,
            // Where the time went, as the probers record it.
            timing: {
              dnsMs: 1 + (i % 3),
              connectMs: Math.round(ms * 0.2),
              tlsMs: Math.round(ms * 0.25),
              firstByteMs: ms - (1 + (i % 3)) - Math.round(ms * 0.45),
            },
            slow:
              turn.region === "europe" &&
              m.slowThresholdMs !== null &&
              ms > m.slowThresholdMs
                ? 1
                : 0,
          });
        }
      }
    }
    for (let t = now - 2 * DAY; t < now; t += t > now - H ? MIN : 5 * MIN) {
      insertCheck(sqlite, {
        monitorId: "m5",
        ts: t,
        ok: 1,
        statusCode: null,
        latencyMs: 12 + Math.round(rnd() * 6),
        error: null,
        location: "helsinki",
      });
      insertCheck(sqlite, {
        monitorId: "q1",
        ts: t,
        ok: 1,
        statusCode: 200,
        latencyMs: 90,
        error: null,
        location: "helsinki",
      });
    }
    for (let t = now - 2 * DAY; t < now; t += 60 * MIN) {
      insertCheck(sqlite, {
        monitorId: "m6",
        ts: t,
        ok: 1,
        statusCode: null,
        latencyMs: null,
        error: null,
      });
      insertCheck(sqlite, {
        monitorId: "m7",
        ts: t,
        ok: 1,
        statusCode: null,
        latencyMs: 80,
        error: null,
      });
    }
  })();
  const st = (id: string, status: "up" | "slow" | "down", since: number) =>
    setState(sqlite, {
      monitorId: id,
      status,
      consecutiveFails: status === "down" ? 40 : 0,
      consecutiveSlow: status === "slow" ? 90 : 0,
      since,
    });
  st("m1", "up", now - 3 * DAY + 25 * MIN);
  st("m2", "slow", now - 88 * MIN);
  st("m3", "down", now - 39 * MIN);
  setRegionStates(
    sqlite,
    "m3",
    new Map(
      regions.map((r) => [
        r.region,
        {
          status: "down" as const,
          consecutiveFails: 40,
          since: now - 39 * MIN,
        },
      ]),
    ),
  );
  st("m4", "up", now - 40 * DAY);
  st("m5", "up", now - 2 * DAY);
  st("m6", "up", now - 2 * DAY);
  st("m7", "up", now - 2 * DAY);
  st("c0", "up", now - 40 * DAY);
  // The component's history: a two-hour outage five days ago.
  recordComponentState(db, "c0", "up", now - 40 * DAY);
  recordComponentState(db, "c0", "down", now - 5 * DAY);
  recordComponentState(db, "c0", "up", now - 5 * DAY + 2 * H);
  st("q1", "up", now - 2 * DAY);

  const inc = (
    id: string,
    v: Partial<typeof incident.$inferInsert> & {
      title: string;
      status: string;
      startedAt: number;
    },
    mids: Array<string | [string, "none" | "degraded" | "partial" | "major"]>,
    ups: Array<[string, string, number]>,
  ) => {
    db.insert(incident)
      .values({ id, pageId: "p1", kind: "incident", impact: "partial", ...v })
      .run();
    for (const mid of mids)
      db.insert(incidentMonitor)
        .values(
          typeof mid === "string"
            ? { incidentId: id, monitorId: mid }
            : { incidentId: id, monitorId: mid[0], impact: mid[1] },
        )
        .run();
    ups.forEach(([status, body, at], n) =>
      db
        .insert(incidentUpdate)
        .values({
          id: `${id}u${n}`,
          incidentId: id,
          status,
          body,
          createdAt: at,
        })
        .run(),
    );
  };
  inc(
    "i1",
    {
      title: "Checkout is down",
      status: "identified",
      impact: "major",
      startedAt: now - 39 * MIN,
      auto: false,
      notifiedAt: now - 30 * MIN,
    },
    // Checkout's checks fail too; the app is only stated.
    [
      ["m3", "major"],
      ["c0", "partial"],
    ],
    [
      [
        "investigating",
        "Checkout is not responding. We are looking into it.",
        now - 38 * MIN,
      ],
      [
        "identified",
        "The payment provider's API is rejecting our requests after a certificate rotation. We are rolling the new certificate out.",
        now - 20 * MIN,
      ],
    ],
  );
  inc(
    "i2",
    {
      title: "API timeouts",
      status: "resolved",
      impact: "partial",
      startedAt: now - 3 * DAY,
      resolvedAt: now - 3 * DAY + 25 * MIN,
      auto: true,
      postmortem:
        "Summary\n\nThe API timed out for 25 minutes after a connection pool was exhausted.\n\nWhat we are changing\n\nThe pool size is now alerted on.",
    },
    ["m1"],
    [
      ["investigating", "API is not responding: timeout.", now - 3 * DAY],
      ["resolved", "API is responding again.", now - 3 * DAY + 25 * MIN],
    ],
  );
  // Older than the page lists, so only the history and its own page show it.
  inc(
    "i3",
    {
      title: "Dashboard sign-in errors",
      status: "resolved",
      impact: "degraded",
      startedAt: now - 20 * DAY,
      resolvedAt: now - 20 * DAY + 50 * MIN,
      auto: false,
    },
    ["m2"],
    [
      [
        "investigating",
        "Some sign-ins fail with an error.",
        now - 20 * DAY + 5 * MIN,
      ],
      [
        "resolved",
        "A bad session cache node was replaced.",
        now - 20 * DAY + 50 * MIN,
      ],
    ],
  );
  db.insert(incident)
    .values({
      id: "w1",
      pageId: "p1",
      kind: "maintenance",
      title: "Database upgrade",
      status: "scheduled",
      impact: "none",
      startedAt: now + 2 * DAY,
      endsAt: now + 2 * DAY + 2 * H,
    })
    .run();
  db.insert(incidentMonitor)
    .values({ incidentId: "w1", monitorId: "m5" })
    .run();
  // In progress now, on one monitor: its row says Under maintenance.
  db.insert(incident)
    .values({
      id: "w2",
      pageId: "p1",
      kind: "maintenance",
      title: "Certificate rotation",
      status: "scheduled",
      impact: "none",
      startedAt: now - 30 * MIN,
      endsAt: now + 90 * MIN,
    })
    .run();
  db.insert(incidentMonitor)
    .values({ incidentId: "w2", monitorId: "m7" })
    .run();
  db.insert(incidentUpdate)
    .values({
      id: "w1u0",
      incidentId: "w1",
      status: "scheduled",
      body: "Postgres moves to a new major version. Expect a few minutes of read-only mode.",
      createdAt: now - DAY,
    })
    .run();
  db.insert(incidentTemplate)
    .values({
      id: "t1",
      pageId: "p1",
      name: "Payment provider trouble",
      kind: "incident",
      title: "Payments are failing",
      status: "investigating",
      impact: "major",
      body: "Card payments are failing. We are working with our payment provider.",
      monitorIds: JSON.stringify(["m3"]),
    })
    .run();
  [
    ["v1.8.0", 30 * H],
    ["v1.8.1", 7 * H],
    ["v1.8.2", 45 * MIN],
  ].forEach(([v, ago], n) =>
    db
      .insert(deploy)
      .values({
        id: `d${n}`,
        pageId: "p1",
        version: v as string,
        ts: now - (ago as number),
        url: "https://github.com/northwind/api/releases",
      })
      .run(),
  );
  // An address that has its confirmation email, for the journey that opens its link.
  db.insert(subscriber)
    .values({
      id: "s-confirm",
      pageId: "p1",
      email: "new-reader@example.com",
      token: "tok-confirm",
      confirmedAt: null,
      createdAt: new Date(now - H),
    })
    .run();
  for (let i = 0; i < 6; i++)
    db.insert(subscriber)
      .values({
        id: `s${i}`,
        pageId: "p1",
        email:
          i === 3
            ? "a-very-long-address-that-will-need-to-truncate-somewhere@subdomain.of.a.long.company-name.example"
            : `person${i}@example.com`,
        token: `tok${i}`,
        confirmedAt: i === 4 ? null : now - i * DAY,
        monitorIds: i === 2 ? JSON.stringify(["m1", "m3"]) : null,
        createdAt: new Date(now - i * DAY),
      })
      .run();
  db.insert(subscriber)
    .values({
      id: "sw",
      pageId: "p1",
      kind: "webhook",
      email: "https://hooks.northwind.example/statoss",
      token: "tokw",
      secret: "whsec_example_secret_value",
      confirmedAt: now - DAY,
    })
    .run();

  // Alert destinations on the account: a Slack channel the locked page
  // uses, and an address still waiting for its link. Northwind itself
  // alerts only the account's address, so a test alert stays local.
  db.insert(alertDestination)
    .values([
      {
        id: "d1",
        userId: "u1",
        kind: "slack",
        target: "https://hooks.slack.com/services/T0/B0/example",
        label: "#ops in Northwind",
        externalId: "T0:C0",
        confirmedAt: new Date(now - 5 * DAY),
        createdAt: new Date(now - 5 * DAY),
      },
      {
        id: "d2",
        userId: "u1",
        kind: "email",
        target: "oncall@northwind.example",
        token: "tok-oncall",
        createdAt: new Date(now - DAY),
      },
    ])
    .run();
  db.insert(pageAlertDestination)
    .values({ pageId: "p2", destinationId: "d1" })
    .run();
  // Errors: an app on the first page with issues, as the sync from
  // ClickHouse leaves them. The journeys' ClickHouse does not answer, so the
  // lists show no counts and the issue page no event.
  const errorsApp = createApp(
    db,
    "u1",
    { name: "Checkout API", platform: "node", pageId: "p1" },
    now - 3 * 24 * H,
  );
  if ("error" in errorsApp) throw new Error(errorsApp.error);
  const group = (hash: string, title: string, level: string, ago: number) => ({
    app_num: errorsApp.app.num,
    hash,
    first: now - ago,
    last: now - ago / 4,
    received: now - ago / 4,
    count: 3,
    title,
    culprit: "POST /checkout",
    level,
    type: "error",
    platform: "node",
    environments: ["production"],
    release: "",
    firstRelease: "",
  });
  applyGroups(
    db,
    [
      group(
        "101",
        "TypeError: Cannot read properties of undefined (reading 'price')",
        "error",
        2 * H,
      ),
      group("102", "Payment provider timed out", "warning", 5 * H),
      // A bundler's culprit, one word wider than the list: the row cuts it
      // short and the counts beside it stay on the screen.
      {
        ...group("103", "RangeError: Invalid time value", "error", 20 * H),
        culprit:
          "beginWork (turbopack:///[project]/node_modules/.pnpm/next@16.4.5_@babel+core@7.29.7_@opentelemetry+api@1.10.0_@playwright+test@1.65.0_@types_1c0b6c1aa45fe3cc268e84d3b82b8889/node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.production.js)",
      },
      // One set per project, since the desktop and phone runs share the file.
      ...["desktop", "phone"].flatMap((p, i) => [
        group(`2${i}1`, `Resolve me ${p}`, "error", 3 * H),
        group(`2${i}2`, `Review me ${p}`, "info", 4 * H),
        group(`2${i}3`, `Review me too ${p}`, "info", 4 * H),
      ]),
    ],
    now,
  );
  // Values the checkout's events named and nobody kept yet: a level of its
  // own, a category and a misspelling of it (a pair per project), a tag.
  recordSeen(
    db,
    [
      { kind: "level" as const, key: "payment-failed", like: "error" },
      ...["desktop", "phone"].flatMap((p) => [
        { kind: "category" as const, key: `billing-${p}`, like: "" },
        { kind: "category" as const, key: `biling-${p}`, like: "" },
      ]),
      { kind: "field" as const, key: "route", like: "" },
    ].map((v) => ({ ...v, appNum: errorsApp.app.num })),
    now - H,
  );
  // Issue alerts: an app on the internal page, kept off p1 where the
  // on-call journeys count alerts, whose usual rule opened an alert for
  // each project's "Alert me" issue, as the sync leaves it.
  const worker = createApp(
    db,
    "u1",
    { name: "Billing worker", platform: "node", pageId: "p2" },
    now - 2 * 24 * H,
  );
  if ("error" in worker) throw new Error(worker.error);
  const applied = applyGroups(
    db,
    ["desktop", "phone"].flatMap((p, i) =>
      [`Alert me ${p}`, `Incident me ${p}`, `Release me ${p}`].map(
        (title, j) => ({
          ...group(`3${i}${j}`, title, "error", H),
          app_num: worker.app.num,
        }),
      ),
    ),
    now,
  );
  const rule = createRule(db, worker.app, defaultRuleInput("p2"), now);
  if ("error" in rule) throw new Error(rule.error);
  for (const [i, p] of ["desktop", "phone"].entries()) {
    const touched = applied.touched.find((t) => t.hash === `3${i}0`);
    if (!touched) throw new Error(`no issue for ${p}`);
    triggerAlert(db, {
      pageId: "p2",
      sourceId: rule.view.source.id,
      scope: rule.view.source.id,
      dedupKey: touched.issueId,
      summary: `${shortId(
        worker.app.slug,
        db.select().from(issue).where(eq(issue.id, touched.issueId)).get()!.num,
      )}: Alert me ${p}`,
      severity: "error",
      // A bundler's culprit, one word as wide as two phones: the alert's
      // header line has to wrap it.
      affected:
        "throwOnHydrationMismatch (turbopack:///[project]/node_modules/.pnpm/next@16.4.2_@babel+core@7.29.7_@opentelemetry+api@1.10.0_@playwright+test@1.64.1/node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.production.js)",
      via: "issue",
      by: `${rule.view.source.name} (issue alert rule)`,
      now,
    });
  }
  // An app with a name as long as one may be (80 characters) and no page,
  // with one old issue: the rows and pages that name it have to cut it.
  const long = createApp(
    db,
    "u1",
    {
      name: "Warehouse label printing and parcel hand-over service of the northern depots hub",
      platform: "python",
    },
    now - 5 * 24 * H,
  );
  if ("error" in long) throw new Error(long.error);
  applyGroups(
    db,
    [
      {
        ...group("401", "Printer queue stalled", "warning", 3 * 24 * H),
        app_num: long.app.num,
        count: 1,
      },
    ],
    now,
  );
  // Releases: the worker's issues came with web@1.4.0, which a deploy
  // marker on the internal page names.
  db.insert(appRelease)
    .values({
      id: "rel-140",
      appId: worker.app.id,
      version: "worker@1.4.0",
      firstSeen: now - 2 * H,
      lastSeen: now - H,
      events: 12,
      createdAt: now - 2 * H,
    })
    .run();
  db.update(issue)
    .set({ firstRelease: "worker@1.4.0", lastRelease: "worker@1.4.0" })
    .where(eq(issue.appId, worker.app.id))
    .run();
  db.insert(deploy)
    .values({ id: "dep-140", pageId: "p2", version: "1.4.0", ts: now - 2 * H })
    .run();
  // The same deploy brought the Checkout API's release: one deploy of the
  // project, two apps.
  db.insert(appRelease)
    .values({
      id: "rel-231",
      appId: errorsApp.app.id,
      version: "api@2.3.1",
      firstSeen: now - 2 * H + 3 * MIN,
      lastSeen: now - H,
      events: 4,
      createdAt: now - 2 * H + 3 * MIN,
    })
    .run();
  // Projects. Northwind is one product with three status pages (public,
  // internal, partners) and two apps; the pages made above each got a
  // project of their own, as an account from before projects does.
  ensureProjects(db, now);
  const northwind = db
    .select({ projectId: statusPage.projectId })
    .from(statusPage)
    .where(eq(statusPage.id, "p1"))
    .get()!.projectId!;
  // A page moved out of a project that then holds nothing takes that
  // project with it.
  for (const pageId of ["p2", "p4"]) {
    const moved = movePage(db, "u1", pageId, northwind);
    if ("error" in moved) throw new Error(moved.error);
  }
  // Someone with a team of their own and one page of two monitors, one per
  // project.
  for (const project of ["desktop", "phone"]) {
    const id = `plain-${project}`;
    db.insert(user)
      .values({
        id,
        name: `Pat ${project}`,
        email: `${id}@example.com`,
        emailVerified: true,
      })
      .run();
    db.insert(account)
      .values({
        id: `a-${id}`,
        accountId: id,
        providerId: "credential",
        userId: id,
        password: await hashPassword(TEAMMATE_PASSWORD),
      })
      .run();
    db.insert(statusPage)
      .values({
        id: `pp-${project}`,
        userId: id,
        name: `Plainfield ${project}`,
        slug: `plainfield-${project}`,
        createdAt: new Date(now - 10 * DAY),
        setupDoneAt: new Date(now - 10 * DAY),
      })
      .run();
    for (const [i, name] of ["Website", "API"].entries()) {
      const monitorId = `pm-${project}-${i}`;
      db.insert(monitor)
        .values({
          id: monitorId,
          pageId: `pp-${project}`,
          name,
          url: `https://plainfield.example/${i}`,
          position: i,
          createdAt: new Date(now - 10 * DAY),
        })
        .run();
      for (let t = now - DAY; t < now; t += 10 * MIN)
        insertCheck(sqlite, {
          monitorId,
          ts: t,
          ok: 1,
          statusCode: 200,
          latencyMs: 110,
          error: null,
          location: "helsinki",
        });
      setState(sqlite, {
        monitorId,
        status: "up",
        consecutiveFails: 0,
        consecutiveSlow: 0,
        since: now - DAY,
      });
    }
  }
  sqlite.close();
  console.log(`[e2e] seeded ${path}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
