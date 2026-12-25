import type { Metadata } from "next";
import Link from "next/link";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "Alerts: email, Slack, PagerDuty and seven more",
  description:
    "Where StatOSS alerts go: email, Slack, Discord, Microsoft Teams, Telegram, PagerDuty, Opsgenie, Pushover, ntfy and a signed webhook of your own.",
  alternates: { canonical: "/docs/alerts" },
};

export default function AlertsDoc() {
  const base = docsBase();
  return (
    <Doc
      title="Alerts"
      lede="One alert per change of state: down, slow, back. Where it goes is set per page."
      toc={[
        { id: "when", label: "When an alert goes out" },
        { id: "where", label: "Destinations" },
        { id: "teams", label: "Microsoft Teams" },
        { id: "telegram", label: "Telegram" },
        { id: "pushover", label: "Pushover" },
        { id: "record", label: "The delivery record" },
        { id: "webhook", label: "The webhook" },
      ]}
    >
      <section>
        <h2 id="when">When an alert goes out</h2>
        <p>
          Each change of state sends one alert: when a monitor goes down, when
          it turns slow, and when it is back, with the time, the reason, and how
          long it was out. A single failed check sends nothing: it takes two in
          a row, each checked again in its region. An alert says which regions
          it is down from, &quot;API is down from North America&quot;, and
          another goes out when the outage spreads to other regions or leaves
          some. A monitor down from one region while the others get through
          waits 5 minutes before the alert and the incident; the regions&apos;
          lanes show it at once. Change the wait under Notifications, Down from
          one region; empty is at once. A monitor that goes down again within 30
          minutes of coming back gets one more down alert, and its next recovery
          alert waits until it has stayed up for 10 minutes. A repeat interval
          on the settings page sends a &quot;still down&quot; notice every so
          many minutes while an outage lasts; by email at most every 30 minutes
          and 24 times in one outage. Nothing is sent during a maintenance
          window. A down alert says since when and from which locations the
          failure was seen, and the email&apos;s button opens the page in the
          dashboard. An incident you opened, or have posted to, that goes an
          hour without an update sends a reminder to post one by email, Slack,
          Discord, Microsoft Teams, Telegram, Pushover and ntfy, and another
          each hour it stays quiet, for a day at most.
        </p>
        <p>
          A component that follows a vendor&apos;s status page sends an alert by
          email, Slack, Discord, Microsoft Teams, Telegram, Pushover and ntfy
          when the vendor reports an outage or trouble, and when it reports
          things working again, with the vendor&apos;s open incidents. Pointing
          a component at a vendor sends nothing; only later changes do.
        </p>
        <p>
          A monitor going down also opens an alert to acknowledge, and alerts
          from other tools come in through sources.{" "}
          <Link href="/docs/on-call" className="link">
            On-call
          </Link>{" "}
          has the rest.
        </p>
      </section>

      <section>
        <h2 id="where">Destinations</h2>
        <p>
          An account keeps one list of alert destinations, under Settings,
          Destinations, and each page ticks the ones its alerts go to under its
          own Settings, Notifications, where a new one can also be added. The
          account&apos;s own address is ticked on every new page. Each other
          person on the team has a box too, off until ticked, and needs no link.
          Another address gets a link first, and alerts go there once it is
          opened. Emails come from the address in <code>MAIL_FROM</code>,
          through the server&apos;s own SMTP account; see{" "}
          <Link href="/docs/settings#environment" className="link">
            Configuration
          </Link>
          . Without SMTP, alerts go everywhere but email. A page can also post
          to Slack (Connect Slack picks a channel in Slack; a webhook URL works
          too), Discord, a Microsoft Teams channel (a workflow URL) and Telegram
          (your own bot), page through PagerDuty (an Events API v2 integration
          key; a monitor going down triggers an incident that its recovery
          resolves) or Opsgenie (an API integration key, with an EU switch; the
          same open and close), push to a phone through Pushover (an application
          token and a user key) or ntfy (a topic URL and an optional token), and
          post to a webhook of your own. Tokens and keys are stored encrypted,
          and the dashboard names a destination by its chat, the last four of
          its key, or its host. Alerts can be turned off per page, and
          &quot;Send a test alert&quot; tries every destination the page ticked
          and says which ones took it; each destination on the account&apos;s
          list has a test of its own. A page sends at most five test emails an
          hour.
        </p>
      </section>

      <section>
        <h2 id="teams">Microsoft Teams</h2>
        <p>Each alert is a card in the channel with a link to the page.</p>
        <ol>
          <li>
            In Teams, open Workflows and create one from the template &quot;Post
            to a channel when a webhook request is received&quot;.
          </li>
          <li>Pick the team and channel, and copy the URL it shows.</li>
          <li>
            In StatOSS, under Settings, Destinations, choose Microsoft Teams,
            paste the URL, tick the pages, and add it.
          </li>
          <li>Press &quot;Send a test&quot;.</li>
        </ol>
        <p>
          A workflow that was deleted or turned off answers with a refusal,
          which the delivery record shows; make a new one and change the URL.
        </p>
      </section>

      <section>
        <h2 id="telegram">Telegram</h2>
        <p>
          Alerts come from a bot of your own, to a person, a group, or a
          channel. Each one has the alert in bold and a link to the page.
        </p>
        <ol>
          <li>
            In Telegram, message @BotFather, send <code>/newbot</code>, and copy
            the token it gives.
          </li>
          <li>
            Add the bot to the group or channel; in a channel it needs to be an
            admin that can post. For alerts to yourself, send the bot a message
            first.
          </li>
          <li>
            Find the chat ID: send a message in the chat, then open{" "}
            <code>https://api.telegram.org/bot&lt;token&gt;/getUpdates</code>{" "}
            and read <code>chat.id</code>. A group or channel ID starts with a
            minus sign. A public channel can use its <code>@name</code> instead.
          </li>
          <li>
            In StatOSS, under Settings, Destinations, choose Telegram, paste the
            token and the chat ID, and add it. Press &quot;Send a test&quot;.
          </li>
        </ol>
        <p>
          When Telegram refuses an alert, the test and the delivery record say
          why: the chat was not found, the bot was blocked or removed, or the
          token is not valid.
        </p>
      </section>

      <section>
        <h2 id="pushover">Pushover</h2>
        <p>
          Down alerts go at high priority, which sounds through quiet hours.
          Recovery, slow and the rest go at normal priority. With &quot;Repeat
          until acknowledged&quot;, the alert that a monitor went down goes at
          emergency priority: Pushover repeats it every minute for up to three
          hours until someone acknowledges it, and the recovery stops the
          repeats. Still-down notices stay at high priority.
        </p>
        <ol>
          <li>
            At pushover.net/apps/build, create an application and copy its API
            token.
          </li>
          <li>
            Copy your user key from the top of pushover.net, or a group key to
            reach several people.
          </li>
          <li>
            In StatOSS, under Settings, Destinations, choose Pushover, paste the
            token and the key, tick &quot;Repeat until acknowledged&quot; if you
            want it, and add it. Press &quot;Send a test&quot;.
          </li>
        </ol>
      </section>

      <section>
        <h2 id="record">The delivery record</h2>
        <p>
          Every send is on the record under a page&apos;s Settings,
          Notifications: when, what, to which destination, and whether it got
          through. A send the other side refused (a 4xx from a webhook, a
          mailbox that does not exist) is marked failed with the answer, and the
          destination it concerns says so until the next send gets through. A
          send that did not get through at all (a timeout, a 5xx, a mail server
          that was down) is tried again after one minute, five and fifteen, and
          marked failed after that. An email then says what the receiving mail
          server did with it: delivered, delayed, bounced with the server&apos;s
          answer, or marked as spam. A subscriber whose address bounced for
          good, or who marked the mail as spam, is removed. Subscriber messages
          are on the same record, on the Subscribers tab. Rows are kept for 30
          days.
        </p>
      </section>

      <section>
        <h2 id="webhook">The webhook</h2>
        <p>
          Every alert is one JSON POST with the fields <code>event</code>{" "}
          (went-down, down-changed, still-down, recovered, went-slow or
          back-to-normal), <code>page</code>, <code>monitor</code>,{" "}
          <code>url</code>, <code>pageUrl</code>, <code>error</code>,{" "}
          <code>downSince</code>, <code>latencyMs</code>,{" "}
          <code>thresholdMs</code>, <code>regions</code> (while down, the
          regions it is down from), <code>everywhere</code> (whether that is
          every region) and <code>at</code> (milliseconds since the epoch).
          down-changed says the outage spread to other regions or left some. The
          body is signed with HMAC-SHA256 using the secret shown on the settings
          page, sent as <code>X-StatOSS-Signature: sha256=&lt;hex&gt;</code>,
          and the event name is repeated in <code>X-StatOSS-Event</code>. Answer
          with any 2xx. The monitor&apos;s name also goes out as{" "}
          <code>checkpoint</code>, the field&apos;s name before 14 September
          2026.
        </p>
        <pre>
          <code>{`{
  "event": "went-down",
  "page": "Northwind",
  "monitor": "API",
  "url": "https://api.northwind.example/health",
  "pageUrl": "${base}/s/northwind",
  "error": "timeout",
  "downSince": null,
  "latencyMs": 10000,
  "thresholdMs": null,
  "regions": ["North America"],
  "everywhere": false,
  "at": 1789456789000
}`}</code>
        </pre>
      </section>
    </Doc>
  );
}
