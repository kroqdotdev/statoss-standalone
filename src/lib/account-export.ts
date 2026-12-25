import { accountDestinations, pagesByDestination } from "./alert-destinations";
import { and, asc, eq } from "drizzle-orm";
import { getDrizzle, getSqlite } from "@/db";
import {
  apiKey,
  deploy,
  incident,
  incidentMonitor,
  incidentTemplate,
  incidentUpdate,
  maintenanceSeries,
  monitor,
  pageViewer,
  statusPage,
  subscriber,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { projectOnCallPage } from "./on-call-page";
import { teamProjects } from "./projects";

/**
 * Everything the account owns, as one JSON file: the account, each page with
 * its settings, monitors, incidents, templates, subscribers and deploy
 * markers, every stored check, and the hourly and daily rollups behind the
 * longer views. Secrets stay out: alert destinations, webhook secrets, heartbeat
 * tokens, key hashes and the page password. A team can hold millions
 * of check rows, so the document is streamed row by row instead of built
 * in memory.
 */
export function accountExport(person: {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
}): Response {
  // The person's own team: the account page offers it.
  const userId = person.id;
  const db = getDrizzle();
  const sqlite = getSqlite();
  // Status pages only: a project's on-call page is on-call's, not a page.
  const pages = db
    .select()
    .from(statusPage)
    .where(and(eq(statusPage.userId, userId), visiblePage))
    .orderBy(asc(statusPage.createdAt))
    .all();
  // Email addresses alerts go to, and the pages that send to each; the
  // other destinations are URLs and keys, which are secrets.
  const ticks = pagesByDestination(db, userId);
  const alertAddresses = accountDestinations(db, userId)
    .filter((d) => d.kind === "email")
    .map((d) => ({
      address: d.target,
      confirmed: d.confirmedAt !== null,
      pageIds: ticks.get(d.id) ?? [],
    }));
  const keys = db
    .select({
      name: apiKey.name,
      access: apiKey.access,
      pageId: apiKey.pageId,
      createdAt: apiKey.createdAt,
      lastUsedAt: apiKey.lastUsedAt,
    })
    .from(apiKey)
    .where(eq(apiKey.userId, userId))
    .all();
  const checkRows = sqlite.prepare(
    `SELECT ts, ok, status_code AS statusCode, latency_ms AS latencyMs, error,
            maintenance, remote_ok AS remoteOk, remote_latency_ms AS remoteLatencyMs,
            NULLIF(location, '') AS location, remote_location AS remoteLocation,
            latency_counted AS latencyCounted
       FROM check_result WHERE monitor_num = (SELECT num FROM monitor WHERE id = ?)
       ORDER BY ts, check_result.location`,
  );
  const hourRows = sqlite.prepare(
    `SELECT ts, total, up, timeouts, slow, maintenance,
            latency_sum AS latencySum, latency_max AS latencyMax,
            latency_n AS latencyN
       FROM check_hour WHERE monitor_id = ? ORDER BY ts`,
  );
  const dayRows = sqlite.prepare(
    `SELECT ts, total, up, timeouts, slow, maintenance,
            latency_sum AS latencySum, latency_max AS latencyMax,
            latency_n AS latencyN, hours
       FROM check_day WHERE monitor_id = ? ORDER BY ts`,
  );

  /** One JSON array, streamed, from a list or an iterator of rows. */
  function* list(rows: Iterable<unknown>): Generator<string> {
    yield "[";
    let first = true;
    for (const row of rows) {
      yield (first ? "" : ",") + JSON.stringify(row);
      first = false;
    }
    yield "]";
  }

  function* body(): Generator<string> {
    yield `{"exportedAt":${JSON.stringify(new Date().toISOString())},`;
    yield `"account":${JSON.stringify({
      name: person.name,
      email: person.email,
      createdAt: person.createdAt,
      apiKeys: keys,
      alertAddresses,
    })},`;
    // The projects the pages (and apps) are in, each with its on-call
    // page's settings when it has one: an alert address may name its id.
    yield `"projects":${JSON.stringify(
      teamProjects(db, userId).map((p) => {
        const onCall = projectOnCallPage(db, p.id);
        return {
          id: p.id,
          name: p.name,
          slug: p.slug,
          createdAt: new Date(p.createdAt),
          onCall: onCall
            ? {
                pageId: onCall.id,
                alertsEnabled: onCall.alertsEnabled,
                alertOwnerEmail: onCall.alertOwnerEmail,
                ackTimeoutMinutes: onCall.ackTimeoutMinutes,
              }
            : null,
        };
      }),
    )},`;
    yield `"pages":[`;
    for (const [i, page] of pages.entries()) {
      if (i > 0) yield ",";
      const fields = {
        id: page.id,
        projectId: page.projectId,
        name: page.name,
        slug: page.slug,
        customDomain: page.customDomain,
        description: page.description,
        supportUrl: page.supportUrl,
        accent: page.accent,
        theme: page.theme,
        timezone: page.timezone,
        noindex: page.noindex,
        uptimeTarget: page.uptimeTarget,
        showDeploys: page.showDeploys,
        showLocations: page.showLocations,
        latencyLocations: page.latencyLocations,
        homePlaces: page.homePlaces,
        alertsEnabled: page.alertsEnabled,
        alertOwnerEmail: page.alertOwnerEmail,
        repeatAlertMinutes: page.repeatAlertMinutes,
        regionHoldMinutes: page.regionHoldMinutes,
        subscriberOutageMinutes: page.subscriberOutageMinutes,
        monthlyReport: page.monthlyReport,
        passwordProtected: page.passwordHash !== null,
        private: page.isPrivate,
        viewerDomains: page.viewerDomains,
        viewerNetworks: page.viewerNetworks,
        viewers: db
          .select({ email: pageViewer.email, addedAt: pageViewer.createdAt })
          .from(pageViewer)
          .where(eq(pageViewer.pageId, page.id))
          .orderBy(asc(pageViewer.email))
          .all(),
        createdAt: page.createdAt,
      };
      yield `{${JSON.stringify(fields).slice(1, -1)},"monitors":[`;
      const monitors = db
        .select()
        .from(monitor)
        .where(eq(monitor.pageId, page.id))
        .orderBy(asc(monitor.position), asc(monitor.createdAt))
        .all();
      for (const [j, m] of monitors.entries()) {
        if (j > 0) yield ",";
        const entry = {
          id: m.id,
          name: m.name,
          type: m.type,
          url: m.url,
          port: m.port,
          dnsType: m.dnsType,
          dnsExpect: m.dnsExpect,
          warnDays: m.warnDays,
          heartbeatPeriodSeconds: m.heartbeatPeriodSeconds,
          heartbeatGraceSeconds: m.heartbeatGraceSeconds,
          heartbeatLastAt: m.heartbeatLastAt,
          method: m.method,
          headers: m.headers,
          body: m.body,
          expectStatus: m.expectStatus,
          keyword: m.keyword,
          keywordMode: m.keywordMode,
          slowThresholdMs: m.slowThresholdMs,
          slowThresholds: m.slowThresholds,
          latencyLocations: m.latencyLocations,
          homePlaces: m.homePlaces,
          groupName: m.groupName,
          position: m.position,
          createdAt: m.createdAt,
        };
        yield `{${JSON.stringify(entry).slice(1, -1)},"checks":`;
        yield* list(checkRows.iterate(m.id));
        yield `,"hours":`;
        yield* list(hourRows.iterate(m.id));
        yield `,"days":`;
        yield* list(dayRows.iterate(m.id));
        yield "}";
      }
      yield `],"incidents":`;
      const incidents = db
        .select()
        .from(incident)
        .where(eq(incident.pageId, page.id))
        .orderBy(asc(incident.startedAt))
        .all()
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          status: row.status,
          impact: row.impact,
          startedAt: row.startedAt,
          endsAt: row.endsAt,
          resolvedAt: row.resolvedAt,
          auto: row.auto,
          ...(row.internal ? { internal: true } : {}),
          postmortem: row.postmortem,
          seriesId: row.seriesId,
          monitorIds: db
            .select({ id: incidentMonitor.monitorId })
            .from(incidentMonitor)
            .where(eq(incidentMonitor.incidentId, row.id))
            .all()
            .map((l) => l.id),
          updates: db
            .select({
              status: incidentUpdate.status,
              body: incidentUpdate.body,
              createdAt: incidentUpdate.createdAt,
            })
            .from(incidentUpdate)
            .where(eq(incidentUpdate.incidentId, row.id))
            .orderBy(asc(incidentUpdate.createdAt))
            .all(),
        }));
      yield* list(incidents);
      yield `,"repeatingMaintenance":`;
      yield* list(
        db
          .select({
            id: maintenanceSeries.id,
            cadence: maintenanceSeries.cadence,
            timezone: maintenanceSeries.zone,
            firstStartsAt: maintenanceSeries.firstStartsAt,
            durationMs: maintenanceSeries.durationMs,
            title: maintenanceSeries.title,
            body: maintenanceSeries.body,
            monitorIds: maintenanceSeries.monitorIds,
            stoppedAt: maintenanceSeries.stoppedAt,
            createdAt: maintenanceSeries.createdAt,
          })
          .from(maintenanceSeries)
          .where(eq(maintenanceSeries.pageId, page.id))
          .all(),
      );
      yield `,"templates":`;
      yield* list(
        db
          .select({
            name: incidentTemplate.name,
            kind: incidentTemplate.kind,
            title: incidentTemplate.title,
            status: incidentTemplate.status,
            impact: incidentTemplate.impact,
            body: incidentTemplate.body,
            monitorIds: incidentTemplate.monitorIds,
            createdAt: incidentTemplate.createdAt,
          })
          .from(incidentTemplate)
          .where(eq(incidentTemplate.pageId, page.id))
          .all(),
      );
      yield `,"subscribers":`;
      yield* list(
        db
          .select({
            kind: subscriber.kind,
            email: subscriber.email,
            label: subscriber.label,
            monitorIds: subscriber.monitorIds,
            confirmedAt: subscriber.confirmedAt,
            createdAt: subscriber.createdAt,
          })
          .from(subscriber)
          .where(eq(subscriber.pageId, page.id))
          .all()
          // A channel's address is its webhook, which is the channel's
          // secret, not the owner's: the label stands in.
          .map(({ email, label, ...row }) => ({
            kind: row.kind,
            address:
              row.kind === "email" || row.kind === "webhook"
                ? email
                : (label ?? `${row.kind} channel`),
            monitorIds: row.monitorIds,
            confirmedAt: row.confirmedAt,
            createdAt: row.createdAt,
          })),
      );
      yield `,"deploys":`;
      yield* list(
        db
          .select({
            version: deploy.version,
            url: deploy.url,
            note: deploy.note,
            monitorIds: deploy.monitorIds,
            ts: deploy.ts,
          })
          .from(deploy)
          .where(eq(deploy.pageId, page.id))
          .orderBy(asc(deploy.ts))
          .all(),
      );
      yield "}";
    }
    yield "]}\n";
  }

  const encoder = new TextEncoder();
  const iterator = body();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const { value, done } = iterator.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
    cancel() {
      iterator.return(undefined);
    },
  });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(stream, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="statoss-export-${day}.json"`,
      "cache-control": "no-store",
    },
  });
}
