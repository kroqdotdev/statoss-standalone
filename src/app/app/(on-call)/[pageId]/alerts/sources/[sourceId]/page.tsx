import { InProject } from "@/components/app/shell/InProject";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { getDrizzle } from "@/db";
import { CopyButton } from "@/components/app/CopyButton";
import { LocalTime } from "@/components/LocalTime";
import { PageHeader } from "@/components/app/PageHeader";
import { SettingsSection } from "@/components/app/SettingsSection";
import {
  RemoveSourceForm,
  RotateKeyForm,
  SourceSettingsForm,
} from "@/components/app/SourceForms";
import {
  accountDestinations,
  destinationName,
  KIND_NAMES,
} from "@/lib/alert-destinations";
import { ownedPage } from "@/lib/dashboard-data";
import { onCallOn, sourceOnPage, sourceTicks } from "@/lib/on-call";
import { heartbeatNames, intakeUrls, keyForms } from "@/lib/on-call-views";
import { placeOf, placeTitle } from "@/lib/on-call-place";
import { canManage, teamMembers } from "@/lib/teams";
import { teamPolicies } from "@/lib/escalation";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Source" };

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="bg-bg-sunken rounded px-1.5 py-0.5 font-mono text-[13px] break-all">
      {children}
    </code>
  );
}

function Snippet({ text }: { text: string }) {
  return (
    <div className="mt-2">
      <pre className="bg-bg-sunken overflow-x-auto rounded-md p-3 font-mono text-[13px] leading-relaxed">
        {text}
      </pre>
      <div className="mt-2">
        <CopyButton text={text} />
      </div>
    </div>
  );
}

function KeyLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="py-2">
      <p className="text-muted text-[13.5px]">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <Code>{value}</Code>
        <CopyButton text={value} />
      </div>
    </div>
  );
}

/** One tool's settings, folded: most people need one. A row of a list on a sheet. */
function Tool({ name, children }: { name: string; children: ReactNode }) {
  return (
    <details className="group px-4 py-2.5 lg:px-5">
      <summary className="cursor-pointer text-[14.5px] font-medium">
        {name}
      </summary>
      <div className="mt-2 space-y-1">{children}</div>
    </details>
  );
}

export default async function SourceDetail(
  props: PageProps<"/app/[pageId]/alerts/sources/[sourceId]">,
) {
  const { pageId, sourceId } = await props.params;
  const { team, page } = await ownedPage(pageId, true);
  const db = getDrizzle();
  if (!onCallOn()) notFound();
  const source = sourceOnPage(db, page.id, sourceId);
  if (!source) notFound();
  // The key is a credential: owners and admins see it, as with API keys.
  const manager = canManage(team);
  const keys = manager
    ? keyForms(source.key)
    : { pagerduty: "<key>", opsgenie: "<key>" };
  const urls = intakeUrls();
  const ticks = sourceTicks(db, source.id);
  const ticked = new Set(ticks.destinationIds);
  const people = new Set(ticks.memberIds);
  const heartbeats = heartbeatNames(db, page.id);
  const policies = teamPolicies(db, team.id);
  const curl = `curl -X POST ${urls.pagerduty} \\
  -H 'content-type: application/json' \\
  -d '{"routing_key":"${keys.pagerduty}","event_action":"trigger","payload":{"summary":"Test from curl","source":"curl","severity":"warning"}}'`;
  const alertmanager = `receivers:
  - name: statoss
    pagerduty_configs:
      - routing_key: ${keys.pagerduty}
        url: ${urls.pagerduty}`;

  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // A project's on-call page reads as "On-call for Shop".
  const place = placeOf(db, page);
  const here = place.internal ? "in this project's on-call" : "on this page";
  return (
    <div className="max-w-[48rem]">
      {/* The sidebar shows the source's project, whatever was open before. */}
      <InProject id={page.projectId} />
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: "/app/on-call/sources", label: "Sources" },
        ]}
        title={source.name}
        sub={
          <>
            Key {place.internal ? "in" : "on"}{" "}
            <Link href={`/app/${page.id}/alerts/sources`} className="link">
              {placeTitle(place)}
            </Link>
            .{" "}
            {source.lastEventAt === null ? (
              "Nothing received yet."
            ) : (
              <>
                Last event{" "}
                <LocalTime ts={source.lastEventAt} style="when" now={now} />.
              </>
            )}
          </>
        }
      />

      <SettingsSection
        title="Key"
        description={`One key in two forms. Anyone with it can open alerts ${here}.`}
      >
        {manager ? (
          <>
            <KeyLine label="PagerDuty integration key" value={keys.pagerduty} />
            <KeyLine label="Opsgenie API key" value={keys.opsgenie} />
            <RotateKeyForm pageId={page.id} sourceId={source.id} />
          </>
        ) : (
          <p className="text-muted text-[14.5px]">
            The team&apos;s owner and admins see the key.
          </p>
        )}
      </SettingsSection>

      {manager && (
        <SettingsSection
          title="Settings"
          description="Where its alerts go, and who is paged."
        >
          <SourceSettingsForm
            pageId={page.id}
            internal={place.internal}
            source={{
              id: source.id,
              name: source.name,
              ownRouting: source.ownRouting,
              repeatMinutes: source.repeatMinutes,
              groupMinutes: source.groupMinutes,
            }}
            pageAlertsOn={page.alertsEnabled}
            destinations={accountDestinations(db, team.id).map((d) => ({
              id: d.id,
              name: destinationName(d),
              kind: KIND_NAMES[d.kind],
              ticked: ticked.has(d.id),
              note:
                d.confirmedAt === null
                  ? "Waiting for its link to be followed."
                  : null,
            }))}
            people={teamMembers(db, team.id).map((m) => ({
              userId: m.userId,
              name: m.name,
              email: m.email,
              ticked: people.has(m.userId),
            }))}
            paging={
              onCallOn()
                ? {
                    value:
                      source.paging === "own"
                        ? (source.escalationPolicyId ?? "none")
                        : source.paging,
                    policies: policies.map((p) => ({
                      id: p.id,
                      name: p.name,
                    })),
                    pagePolicy:
                      policies.find((p) => p.id === page.escalationPolicyId)
                        ?.name ?? null,
                  }
                : undefined
            }
          />
        </SettingsSection>
      )}

      <SettingsSection
        title="Where to send"
        description="Point your tool here instead of PagerDuty or Opsgenie, with the key above."
      >
        <div className="sheet sheet-list text-[14.5px]">
          <Tool name="PagerDuty Events API v2">
            <div>
              <Code>{urls.pagerduty}</Code> with the key as{" "}
              <Code>routing_key</Code>. A tool or SDK that asks for the host
              takes <Code>{urls.host}</Code>.
            </div>
          </Tool>
          <Tool name="PagerDuty change events">
            <div>
              <Code>{urls.pagerdutyChange}</Code>. Each one becomes a deploy
              marker {here}.
            </div>
          </Tool>
          <Tool name="PagerDuty Events API v1">
            <div>
              <Code>{urls.pagerdutyV1}</Code> with the key as{" "}
              <Code>service_key</Code>.
            </div>
          </Tool>
          <Tool name="Opsgenie Alert API">
            <div>
              Base URL <Code>{urls.opsgenieBase}</Code>, or{" "}
              <Code>{urls.opsgenieAlerts}</Code> where the tool asks for the
              alerts address. The key goes in{" "}
              <Code>Authorization: GenieKey {keys.opsgenie}</Code>.
            </div>
          </Tool>
          <Tool name="Opsgenie heartbeats">
            <div>
              <Code>{urls.heartbeat}</Code> counts as a ping for this
              page&apos;s heartbeat monitor of that name
              {heartbeats.length > 0
                ? ` (${heartbeats.join(", ")})`
                : "; the page has none yet"}
              .
            </div>
          </Tool>
          <Tool name="Sentry">
            <div>
              <Code>{urls.sentry(keys.pagerduty)}</Code> as the webhook URL of
              an internal integration with the alert rule action and issue
              webhooks on, or of the WebHooks plugin.
            </div>
          </Tool>
        </div>
      </SettingsSection>

      <SettingsSection
        title="By tool"
        description="The settings in each, as they name them."
      >
        <div className="sheet sheet-list text-[14.5px]">
          <Tool name="Prometheus Alertmanager">
            <div>
              <Snippet text={alertmanager} />
            </div>
          </Tool>
          <Tool name="Grafana 11.1 or later">
            <div>
              A PagerDuty contact point with the PagerDuty key as Integration
              Key and <Code>{urls.pagerduty}</Code> as URL. Or an Opsgenie
              contact point with the Opsgenie key and{" "}
              <Code>{urls.opsgenieAlerts}</Code> as Alert API URL.
            </div>
          </Tool>
          <Tool name="Uptime Kuma">
            <div>
              A PagerDuty notification with <Code>{urls.pagerduty}</Code> as
              Integration URL and the PagerDuty key as Integration Key.
            </div>
          </Tool>
          <Tool name="Zabbix">
            <div>
              The Opsgenie media type with <Code>{urls.opsgenieAlerts}</Code> as{" "}
              <Code>opsgenie_api</Code> and the Opsgenie key as its token.
            </div>
          </Tool>
          <Tool name="Kibana">
            <div>
              A PagerDuty connector with <Code>{urls.pagerduty}</Code> as API
              URL, or an Opsgenie connector with{" "}
              <Code>{urls.opsgenieBase}</Code> as URL.
            </div>
          </Tool>
          <Tool name="PagerDuty and Opsgenie SDKs">
            <div>
              <p>
                Python:{" "}
                <Code>
                  EventsApiV2Client(key, base_url=&quot;{urls.pagerdutyBase}
                  &quot;)
                </Code>
              </p>
              <p>
                JavaScript:{" "}
                <Code>
                  event({"{"} server: &quot;{urls.host}&quot;, data {"}"})
                </Code>
              </p>
              <p>
                Go:{" "}
                <Code>
                  WithV2EventsAPIEndpoint(&quot;{urls.pagerdutyBase}&quot;)
                </Code>
              </p>
              <p>
                Opsgenie for Go:{" "}
                <Code>OpsGenieAPIURL: &quot;{urls.host}&quot;</Code>
              </p>
              <p>
                Opsgenie for Python:{" "}
                <Code>
                  configuration.host = &quot;{urls.opsgenieBase}&quot;
                </Code>
              </p>
            </div>
          </Tool>
          <Tool name="A test from the command line">
            <div>
              <Snippet text={curl} />
            </div>
          </Tool>
        </div>
      </SettingsSection>

      {manager && (
        <>
          <SettingsSection
            title="Remove"
            description="Its key stops working, and its open alerts are resolved."
            danger
          >
            <RemoveSourceForm pageId={page.id} sourceId={source.id} />
          </SettingsSection>
        </>
      )}
    </div>
  );
}
