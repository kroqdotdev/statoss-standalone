import type { Metadata } from "next";
import Link from "next/link";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";
import { setting } from "@/lib/settings";

export const metadata: Metadata = {
  title: "Subscribers by email, Slack, Discord and webhook",
  description:
    "Email subscribers on a StatOSS page, choosing monitors, Slack, Discord and Microsoft Teams channels, and webhook subscribers that get every update signed.",
  alternates: { canonical: "/docs/subscribers" },
};

export default function SubscribersDoc() {
  const base = docsBase();
  return (
    <Doc
      title="Subscribers"
      lede="People and systems that want to hear about incidents without watching the page."
      toc={[
        { id: "email", label: "Email" },
        { id: "choosing", label: "Choosing monitors" },
        { id: "import", label: "Import and export" },
        { id: "slack", label: "Slack" },
        { id: "discord", label: "Discord" },
        { id: "teams", label: "Microsoft Teams" },
        { id: "webhooks", label: "Webhook subscribers" },
      ]}
    >
      <section>
        <h2 id="email">Email</h2>
        <p>
          Email needs a mail server:{" "}
          <Link href="/docs/settings#environment" className="link">
            <code>SMTP_HOST</code>
          </Link>{" "}
          and the rest. Without one the box below is left out, the API refuses
          email subscribers, and the feeds and chat channels remain.
        </p>
        <p>
          The public page ends with a box where visitors leave an email address,
          and a Get updates link under the headline leads to it. They get a
          confirmation link, which opens a page with a Confirm button (a mail
          scanner opening the link subscribes nobody), and from then on one
          email when a monitor has been down longer than the page&apos;s
          threshold (five minutes unless changed), one when it is back, and one
          for every incident or maintenance update you post. The emails come
          from the page by name (&quot;Northwind status&quot;), show its name or
          logo at the top, and link to the incident&apos;s own page. Every email
          has an unsubscribe link and the List-Unsubscribe header; the link
          keeps working after the page changes its address. An address that is
          not confirmed within seven days is dropped. With{" "}
          <code>TURNSTILE_SITE_KEY</code> and <code>TURNSTILE_SECRET_KEY</code>{" "}
          set, the box runs Cloudflare Turnstile, a browser check that is
          invisible unless Cloudflare wants a click. It takes five sign-ups from
          one visitor in ten minutes and ten an hour across all pages; a page
          takes as many visitors as come. One address gets at most three
          confirmation emails an hour. A page holds as many confirmed
          subscribers as the{" "}
          <Link href="/docs/settings#limits" className="link">
            Subscribers per page
          </Link>{" "}
          setting allows ({setting("maxSubscribers").toLocaleString("en")} now).
          The Subscribers tab lists the addresses and can remove any of them.
        </p>
      </section>

      <section>
        <h2 id="choosing">Choosing monitors</h2>
        <p>
          A page with more than one monitor lets the visitor tick the ones they
          care about. They then hear about incidents that name any of those, and
          about incidents on the whole page, and nothing else. Every email, and
          every Discord and Teams message, has a Change what you get link to a
          page where the ticks can be changed later, or the updates stopped.
        </p>
      </section>

      <section>
        <h2 id="import">Import and export</h2>
        <p>
          The Subscribers tab downloads the page&apos;s subscribers as CSV: the
          address, the kind, the monitors followed and when each joined. A
          Slack, Discord or Teams channel is listed by its name, since its
          webhook is the channel&apos;s secret. Each download is in the audit
          log.
        </p>
        <p>
          The owner or an admin can import addresses from another tool: a CSV
          with an email column, as Statuspage, Instatus and Better Stack export
          it, or one address per line, pasted or picked as a file. Read shows
          how many are new, already on the list, not addresses, or past the
          limit; importing asks you to tick that the people asked for this
          page&apos;s updates. They are added confirmed, follow the whole page,
          and are not emailed. An import stops at the limit; a private page
          takes only addresses that may see it. Up to 20,000 addresses at a
          time.
        </p>
      </section>

      <section>
        <h2 id="slack">Slack</h2>
        <p>
          Next to the email field is an Add to Slack button. Slack asks the
          visitor which channel to post in, and that channel then gets every
          incident and maintenance update the visitor&apos;s ticks cover. The
          app asks Slack for one permission, posting to that channel, and cannot
          read anything. A channel counts as one subscriber. It stops when
          someone removes the app from the channel, follows the link in the
          first message, or the owner removes it on the Subscribers tab.
        </p>
      </section>

      <section>
        <h2 id="discord">Discord</h2>
        <p>
          Add to Discord, next to the email field, sends the visitor to Discord
          to pick a server and a channel; it takes the Manage Webhooks
          permission there. The app asks Discord for one thing, a webhook into
          that channel, and cannot read anything. The channel gets a message
          saying it is on, then every update the visitor&apos;s ticks cover, as
          embeds that mention nobody.
        </p>
        <p>
          A channel&apos;s webhook can also be pasted under Discord or Teams: in
          Discord, open the channel&apos;s settings, then Integrations,
          Webhooks, New Webhook, and Copy Webhook URL. The channel then gets a
          message with a Confirm link, and updates start once someone opens it,
          as with an email address. A channel counts as one subscriber once it
          is on. It stops when the webhook is deleted, someone follows Stop
          these updates in a message, or the owner removes it on the Subscribers
          tab.
        </p>
      </section>

      <section>
        <h2 id="teams">Microsoft Teams</h2>
        <p>
          Teams posts from a workflow. In the channel, open More options, then
          Workflows, pick &quot;Post to a channel when a webhook request is
          received&quot;, choose the team and channel, and copy the URL it
          shows. Paste it under Discord or Teams on the page, as for Discord:
          the channel gets a card with a Confirm button first. Updates arrive as
          Adaptive Cards with a button to the status page. Deleting the workflow
          ends it.
        </p>
        <p>
          The owner can also add a Discord or Teams channel on the Subscribers
          tab, in the field for webhooks; it is on at once, and the channel gets
          a message saying so. A private page posts to no channel, since a
          channel&apos;s members are not the page&apos;s viewers.
        </p>
      </section>

      <section>
        <h2 id="webhooks">Webhook subscribers</h2>
        <p>
          The Subscribers tab can also add a URL that receives every incident
          and maintenance update as JSON. Webhooks are added by the owner only,
          so the public form cannot be pointed at someone else&apos;s server.
          They can be limited to some monitors like an email subscriber. The
          body is signed with HMAC-SHA256 using the secret shown next to the
          URL, sent as <code>X-StatOSS-Signature: sha256=&lt;hex&gt;</code>,
          with <code>X-StatOSS-Event: incident-update</code>. Answer with any
          2xx. Three refusals in a row (a 4xx from the webhook, a 5xx from the
          mail server) remove the subscriber; a timeout or an outage on our side
          is not counted.
        </p>
        <pre>
          <code>{`{
  "event": "incident-update",
  "page": "Northwind",
  "pageUrl": "${base}/s/northwind",
  "subject": "Northwind: Elevated API error rate (identified)",
  "heading": "Elevated API error rate",
  "paragraphs": [
    "A bad deploy. Rolling back.",
    "Status: Identified. Posted 15 Sep 09:20 UTC."
  ],
  "url": "${base}/s/northwind/incidents/0f3c9a2e",
  "at": 1789456789000
}`}</code>
        </pre>
      </section>
    </Doc>
  );
}
