import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { docsBase } from "@/components/docs/base";
import { env } from "@/lib/env";

export const metadata: Metadata = {
  title: "On-call: sources, escalation, schedules",
  description:
    "Alerts from PagerDuty, Opsgenie and Sentry senders and from issue rules, repeated until acknowledged, with escalation policies, schedules and an import.",
  alternates: { canonical: "/docs/on-call" },
};

/**
 * Where senders send: api.<root domain> at PagerDuty's and Opsgenie's own
 * paths, as src/proxy.ts maps them, or this server's /api/intake routes
 * without a root domain.
 */
function intake(): {
  pd: string;
  og: string;
  sentry: string;
  host: string | null;
} {
  const root = env.rootDomain;
  if (root) {
    const api = `https://api.${root}`;
    return { pd: api, og: api, sentry: `${api}/sentry`, host: `api.${root}` };
  }
  const base = `${docsBase()}/api/intake`;
  return {
    pd: `${base}/pagerduty`,
    og: `${base}/opsgenie`,
    sentry: `${base}/sentry`,
    host: null,
  };
}

/** An address in code that may break anywhere, so a phone screen holds it. */
function Url({ children }: { children: React.ReactNode }) {
  return <code className="[overflow-wrap:anywhere]">{children}</code>;
}

function alertmanager(pd: string): string {
  return `receivers:
  - name: statoss
    pagerduty_configs:
      - routing_key: <the source's key>
        url: ${pd}/v2/enqueue`;
}

export default function OnCallDoc() {
  const { pd, og, sentry, host } = intake();
  return (
    <Doc
      title="On-call"
      lede="Alerts from the tools that page you now, sent to whoever is on call and repeated until someone acknowledges them."
      toc={[
        { id: "sources", label: "Sources" },
        { id: "tools", label: "By tool" },
        { id: "where", label: "Where alerts go" },
        { id: "acknowledging", label: "Acknowledging and resolving" },
        { id: "grouping", label: "Grouping" },
        { id: "maintenance", label: "Maintenance" },
        { id: "escalation", label: "Escalation policies" },
        { id: "schedules", label: "Schedules" },
        { id: "load", label: "Load" },
        { id: "people", label: "Your notifications" },
        { id: "floods", label: "Floods" },
        { id: "incidents", label: "Incidents" },
        { id: "import", label: "Importing" },
        { id: "api", label: "API and MCP" },
      ]}
    >
      <section>
        <h2 id="sources">Sources</h2>
        <p>
          A source is one integration key on a status page, or on a
          project&apos;s on-call where the project has no status page, under
          On-call, Sources. Its alerts show there. Anything that sends to
          PagerDuty&apos;s Events API, Opsgenie&apos;s Alert API or
          Sentry&apos;s webhooks sends to a source by changing the URL. The key
          comes in two forms: 32 characters for PagerDuty senders, and the same
          characters as a UUID for Opsgenie senders. Owners and admins see it,
          and a new key stops the old one at once. A source takes 120 events a
          minute. Removing it resolves its open alerts; the alerts stay on the
          page.
        </p>
        <div className="overflow-x-auto">
          <table>
            <tbody>
              <tr>
                <td>PagerDuty Events API v2</td>
                <td>
                  <Url>{pd}/v2/enqueue</Url>, the key as{" "}
                  <code>routing_key</code>
                </td>
              </tr>
              <tr>
                <td>PagerDuty change events</td>
                <td>
                  <Url>{pd}/v2/change/enqueue</Url>. Each one is a deploy marker
                  on the page.
                </td>
              </tr>
              <tr>
                <td>PagerDuty Events API v1</td>
                <td>
                  <Url>{pd}/generic/2010-04-15/create_event.json</Url>, the key
                  as <code>service_key</code>
                </td>
              </tr>
              <tr>
                <td>Opsgenie Alert API</td>
                <td>
                  Base URL <Url>{og}</Url>, or <Url>{og}/v2/alerts</Url> where a
                  tool asks for the alerts address, the key as{" "}
                  <Url>Authorization: GenieKey &lt;key&gt;</Url>. Create,
                  acknowledge, close and notes, by id, tiny id or alias, and the
                  request status.
                </td>
              </tr>
              <tr>
                <td>Opsgenie heartbeats</td>
                <td>
                  <Url>{og}/v2/heartbeats/&lt;name&gt;/ping</Url> counts as a
                  ping for the page&apos;s heartbeat monitor of that name.
                </td>
              </tr>
              <tr>
                <td>Sentry</td>
                <td>
                  <Url>{sentry}/&lt;key&gt;</Url> as the webhook URL of an
                  internal integration with the alert rule action and issue
                  webhooks on, or of the WebHooks plugin.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          {host ? (
            <>
              A tool or SDK that asks for a host takes <code>{host}</code>.{" "}
            </>
          ) : (
            <>
              A tool or SDK that asks for a host rather than a URL needs{" "}
              <code>ROOT_DOMAIN</code> set on the server, which serves these
              paths at <code>api.&lt;ROOT_DOMAIN&gt;</code>.{" "}
            </>
          )}
          Each source&apos;s page in the dashboard shows these with its own key
          filled in.
        </p>
        <p>
          An app&apos;s{" "}
          <Link href="/docs/errors#alerts" className="link">
            issue alert rules
          </Link>{" "}
          and{" "}
          <Link href="/docs/logs#alerts" className="link">
            log alerts
          </Link>{" "}
          open alerts too, each on a page of the team&apos;s or its
          project&apos;s on-call, with no key. They do not count toward the
          server&apos;s limit on sources.
        </p>
      </section>

      <section>
        <h2 id="tools">By tool</h2>
        <ul>
          <li>
            Prometheus Alertmanager: a <code>pagerduty_configs</code> receiver
            with the key as <code>routing_key</code> and{" "}
            <Url>{pd}/v2/enqueue</Url> as <code>url</code>, as above.
          </li>
          <li>
            Grafana 11.1 or later: a PagerDuty contact point with the key as
            Integration Key and <Url>{pd}/v2/enqueue</Url> as URL, or an
            Opsgenie contact point with the Opsgenie form of the key and{" "}
            <Url>{og}/v2/alerts</Url> as Alert API URL.
          </li>
          <li>
            Uptime Kuma: a PagerDuty notification with{" "}
            <Url>{pd}/v2/enqueue</Url> as Integration URL and the key as
            Integration Key.
          </li>
          <li>
            Zabbix: the Opsgenie media type with <Url>{og}/v2/alerts</Url> as{" "}
            <code>opsgenie_api</code> and the Opsgenie form of the key as its
            token.
          </li>
          <li>
            Kibana: a PagerDuty connector with <Url>{pd}/v2/enqueue</Url> as API
            URL, or an Opsgenie connector with <Url>{og}</Url> as URL.
          </li>
          <li>
            PagerDuty&apos;s SDKs: <code>base_url</code> <Url>{pd}</Url> in
            Python, <Url>WithV2EventsAPIEndpoint(&quot;{pd}&quot;)</Url> in Go
            {host ? (
              <>
                , <code>server: &quot;{host}&quot;</code> in JavaScript
              </>
            ) : null}
            . Opsgenie&apos;s SDKs: <code>configuration.host</code>{" "}
            <Url>{og}</Url> in Python
            {host ? (
              <>
                , <code>OpsGenieAPIURL</code> <code>{host}</code> in Go
              </>
            ) : null}
            .
          </li>
        </ul>
        <pre>
          <code>{alertmanager(pd)}</code>
        </pre>
        <pre>
          <code>{`curl -X POST ${pd}/v2/enqueue \\
  -H 'content-type: application/json' \\
  -d '{"routing_key":"<key>","event_action":"trigger","payload":{"summary":"Test from curl","source":"curl","severity":"warning"}}'`}</code>
        </pre>
      </section>

      <section>
        <h2 id="where">Where alerts go</h2>
        <p>
          An alert is open from its first trigger until it is resolved; later
          triggers with the same key count onto it. A source&apos;s alerts go
          where the page&apos;s alerts go, the destinations ticked under its
          Settings, Notifications, or to the destinations and people ticked on
          the source itself. A monitor on the page going down opens a critical
          alert too, and its recovery resolves it.{" "}
          <Link href="/docs/alerts" className="link">
            Alerts
          </Link>{" "}
          has the destinations: email, Slack, Discord, Microsoft Teams,
          Telegram, PagerDuty, Opsgenie, Pushover, ntfy and a webhook. With
          on-call, the account&apos;s list of them is under Settings,
          Destinations.
        </p>
        <p>
          Until someone acknowledges it, an alert from a source is sent again
          every 5 minutes by default; a source can repeat every 1, 2, 5, 10, 15
          or 30 minutes, every hour, or never. Email repeats at most every 30
          minutes and 24 times an alert. A monitor&apos;s alert stops its
          &quot;still down&quot; notices once acknowledged.
        </p>
      </section>

      <section>
        <h2 id="acknowledging">Acknowledging and resolving</h2>
        <p>
          Acknowledging stops the repeats and the escalation; resolving ends the
          alert. Either works from:
        </p>
        <ul>
          <li>
            The dashboard: On-call, for every page or one. Each alert has its
            timeline, and a note can go on it.
          </li>
          <li>
            The alert email: Acknowledge and Resolve, signed links that work for
            7 days and ask before they act.
          </li>
          <li>
            Pushover: acknowledging an emergency-priority notification
            acknowledges the alert.
          </li>
          <li>
            Slack: alerts in a channel added with Connect Slack carry
            Acknowledge and Resolve buttons. A channel added by webhook URL gets
            the message without them.
          </li>
          <li>The API and the MCP endpoint, below.</li>
          <li>
            The sender: PagerDuty&apos;s acknowledge and resolve events,
            Opsgenie&apos;s acknowledge and close, and Sentry resolving the
            issue.
          </li>
        </ul>
        <p>
          An acknowledged alert can be unacknowledged: it is triggered again,
          and its policy pages from the first level.
        </p>
        <p>
          An acknowledgement lasts 4 hours. If the alert is still open then, it
          is triggered again: it goes to its destinations at once and its policy
          pages from the first level. A page sets this under Settings,
          Notifications, Acknowledgements, and a project with no status page
          under On-call, On-call for the project: 30 minutes to 24 hours, or
          until resolved.
        </p>
        <p>
          Snoozing is for an alert nobody is taking yet: on the alert&apos;s
          page, Snooze 1 h, 4 h or 24 h, or any number of minutes up to a week
          in the API. Nothing pages or repeats meanwhile; then it is triggered
          again if still open. The alert shows Snoozed and when it ends, and
          acknowledging takes a snooze over.
        </p>
        <p>
          In Slack, the channel where Resolve was pressed shows it on the
          message itself and gets no separate resolved message; other channels
          do.
        </p>
      </section>

      <section>
        <h2 id="grouping">Grouping</h2>
        <p>
          A source can group alerts that arrive close together: under the
          source, Group alerts that arrive within 2, 5, 10 or 30 minutes of its
          first open alert. A grouped alert pages nobody and is listed under the
          first as +1 grouped. Acknowledging or snoozing the first does the same
          to the group. Resolving the first leaves the rest open: the oldest
          leads the group from then on, and pages if nobody has acknowledged it.
          A trigger with the same key as an open alert still counts onto that
          alert, as before.
        </p>
      </section>

      <section>
        <h2 id="maintenance">Maintenance</h2>
        <p>
          While a maintenance window covers the whole page, new alerts from its
          sources are held: they are listed, and can be acknowledged or
          resolved, but page nobody. When the window ends, each one still open
          and not acknowledged pages as if it had just arrived, under the same
          bounds as a new alert: a rule&apos;s 20 an hour and the team&apos;s 60
          (see Floods), the rest going out in a summary. A window for some
          monitors only holds nothing from sources. The page&apos;s own monitors
          are not checked for alerts during maintenance, as before.
        </p>
      </section>

      <section>
        <h2 id="escalation">Escalation policies</h2>
        <p>
          A policy pages people level by level until someone acknowledges. Each
          level names people and schedules; a schedule stands for whoever is on
          call when the level is paged. Level 1 is paged at once, and each level
          waits 1 to 60 minutes before the next. After the last level a policy
          stops, or starts again from level 1 up to 9 times. A level with nobody
          on call moves on at once, and someone who has left the team is passed
          over. A page picks its policy under Settings, Alerts, Escalation, and
          its monitors&apos; outages page through it; a source follows the
          page&apos;s policy, picks another, or pages nobody. Policies are under
          On-call, Escalation.
        </p>
      </section>

      <section>
        <h2 id="schedules">Schedules</h2>
        <p>
          Under On-call, Schedules. A schedule is rotations of people taking
          turns of hours, days or weeks, from a start and to an optional end, on
          the schedule&apos;s time zone: a handoff at 09:00 stays at 09:00
          across daylight saving. A rotation can be limited to some days and
          hours. Where two rotations overlap, the later one wins where it has
          someone, so a weekend rotation can sit over a weekday one. An override
          puts someone on call for a stretch, over every rotation. The schedule
          shows the next two weeks.
        </p>
        <p>
          Under On-call, Your notifications, each person sees their own shifts
          for the next two weeks and a calendar feed of them, from a month back
          to three months ahead, to subscribe to in Google Calendar, Apple
          Calendar or Outlook.
        </p>
        <h3 id="cover">Cover</h3>
        <p>
          Anyone in the team can ask for cover on a schedule&apos;s page: a
          stretch, and a note. The people in its rotations are emailed, and the
          schedule&apos;s Slack channel is told. The first to press Take the
          shift gets an override for it, and the person who asked is emailed who
          took it. A request nobody took can be withdrawn.
        </p>
        <h3 id="slack">Slack</h3>
        <p>
          A schedule can name one of the team&apos;s Slack channels, which is
          told who is on call at each handoff and hears of cover requests.
        </p>
        <p>
          A schedule can also keep a Slack user group, such as @oncall-web, to
          whoever is on call, so mentioning the group reaches them. Connect
          Slack for user groups once (it asks to read people&apos;s email
          addresses and to change user groups), then give the group&apos;s
          handle on each schedule: a group is made with that handle. A group
          someone made in Slack is not taken over, since that would replace its
          members. People are found by the email address of their StatOSS
          account. The group changes within a minute of a handoff and is put
          again every 6 hours; with nobody on call it is left as it was. User
          groups need a paid Slack plan, and a workspace can limit who may
          change them.
        </p>
      </section>

      <section>
        <h2 id="load">Load</h2>
        <p>
          On-call, Load shows the last 7, 30 or 90 days. For each person: the
          alerts that paged them, as working hours (09:00 to 18:00 on weekdays),
          evening, or sleeping hours (23:00 to 07:00), in their own time zone,
          set under Your notifications; and their hours on call. For each
          source: the alerts it opened, the share acknowledged, and the middle
          time to the first acknowledgement or snooze and to resolving.
        </p>
      </section>

      <section>
        <h2 id="people">Your notifications</h2>
        <p>
          Each person sets how they are reached once paged, under On-call, Your
          notifications. The account&apos;s email address is always one way;
          Pushover (with emergency priority, repeated until acknowledged, if
          ticked), ntfy and Telegram can be added. The ways are theirs in every
          team they are in. Rules say which way is used and when: at once, or 1
          to 30 minutes after the page. Without rules, a page is an email to the
          account&apos;s address at once.
        </p>
      </section>

      <section>
        <h2 id="floods">Floods</h2>
        <p>
          Past 60 new alerts from sources in an hour across a team, further
          warnings and infos are held and sent as one summary per source every
          15 minutes, to where the source&apos;s alerts go and the first level
          of its policy. Critical alerts and errors from sources always page one
          by one. Nothing is dropped: held alerts are listed and can be
          acknowledged like any other, and alerts from the page&apos;s own
          monitors are never held.
        </p>
        <p>
          Alerts made by issue alert rules and log alert rules are bounded by
          the rule, whatever their severity. A rule pages 20 alerts an hour one
          by one; the rest of that hour are sent as one summary per rule every
          15 minutes, to where the rule&apos;s alerts go and the first level of
          its policy. So an app whose first pull brings 200 new issues sends 20
          alerts and a summary, not 200. They count in the team&apos;s hour like
          any other alert.
        </p>
      </section>

      <section>
        <h2 id="incidents">Incidents</h2>
        <p>
          From an alert, Open an incident or Add to an open incident. A new one
          is internal unless that box is unticked: off the page, its history,
          the feeds, status.json and the page&apos;s MCP endpoint, and nobody is
          told. Publishing it puts it on the page with its updates and tells
          subscribers, unless asked not to. Several alerts can share one
          incident, and resolving one does not resolve the other. An incident
          opened by hand can be internal too. An alert on a project&apos;s
          on-call, with no status page, opens none. The{" "}
          <Link href="/docs/incidents" className="link">
            incidents section
          </Link>{" "}
          has the rest.
        </p>
      </section>

      <section>
        <h2 id="import">Importing from PagerDuty or Opsgenie</h2>
        <p>
          Owners and admins import under On-call, Import. Pick PagerDuty or
          Opsgenie, the US or EU region, a key, and the page the sources go on.
          For PagerDuty, a read-only REST API key (Integrations, API Access
          Keys). For Opsgenie, an API key with Read and Configuration access
          (Settings, API key management). The key is used for the import and not
          kept. Preview shows what the import makes and what it leaves out or
          changes; Import makes what was previewed. Anything imported before is
          left as it is.
        </p>
        <ul>
          <li>
            People are matched to the team by email. Invite anyone missing
            first; until then their turns go to the next person in the rotation.
          </li>
          <li>
            PagerDuty: schedule layers become rotations, checked against
            PagerDuty&apos;s own schedule for the next two weeks, with overrides
            up to 90 days ahead. Escalation policies come with their levels.
            Each service&apos;s Events API v2 and v1 integrations become sources
            that keep their keys, so a sender changes only the URL; a key
            another team already uses gets a new one.
          </li>
          <li>
            Opsgenie: each rotation becomes a schedule of its own, since
            Opsgenie pages every rotation in a schedule at once. Escalations
            become policies, their rule delays turned into waits between levels.
            API, Prometheus and Grafana integrations become sources with new
            keys.
          </li>
          <li>
            Not imported: phone, SMS and push contact methods (each person adds
            their own ways), Opsgenie&apos;s routing rules (sources page through
            the page&apos;s policy), PagerDuty&apos;s maintenance windows, alert
            history, heartbeats, rotations and rules that name a team, and
            integrations that send in a format of their own, which get a source
            by hand.
          </li>
        </ul>
        <p>
          After the import, the list says what to change in each tool: the URL,
          and the key where it is new.
        </p>
      </section>

      <section>
        <h2 id="api">API and MCP</h2>
        <p>
          The{" "}
          <Link href="/docs/api#on-call" className="link">
            API
          </Link>{" "}
          lists a page&apos;s alerts (open, or the last 100 resolved), reads one
          with its timeline, and acknowledges, unacknowledges, resolves or
          snoozes it with a write key, with an optional note. It also says who
          is on call now, by schedule and by escalation level. Over{" "}
          <Link href="/docs/agents" className="link">
            MCP
          </Link>{" "}
          the same key gets <code>list_alerts</code>, <code>get_alert</code> and{" "}
          <code>get_on_call</code>, and with write access{" "}
          <code>acknowledge_alert</code>, <code>resolve_alert</code> and{" "}
          <code>snooze_alert</code>. <code>open_incident</code> takes{" "}
          <code>internal</code>. When the server&apos;s{" "}
          <Link href="/docs/settings#limits">Alert sources per team</Link>{" "}
          setting is 0, on-call is off: these paths answer 404 and the tools are
          not listed.
        </p>
      </section>
    </Doc>
  );
}
