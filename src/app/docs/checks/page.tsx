import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { setting } from "@/lib/settings";

export const metadata: Metadata = {
  title: "Checks: HTTP, TCP, DNS, ping, SSL, heartbeat",
  description:
    "How StatOSS checks a monitor: HTTP, TCP, DNS, ping, certificate, domain, heartbeat and components, from every region with a prober, the second opinion, the slow state.",
  alternates: { canonical: "/docs/checks" },
};

function every(seconds: number): string {
  if (seconds === 60) return "every minute";
  return seconds % 60 === 0
    ? `every ${seconds / 60} minutes`
    : `every ${seconds} seconds`;
}

export default function ChecksDoc() {
  const interval = setting("checkIntervalSeconds");
  const timeout = setting("checkTimeoutSeconds");
  const downAfter = setting("downAfter");
  const slowAfter = setting("slowAfter");
  /** "two failed checks in a row" as this server counts them. */
  const inARow = (n: number, what: string) =>
    n === 1 ? `one ${what}` : `${n} ${what}s in a row`;
  return (
    <Doc
      title="Checks"
      lede="A monitor is one thing StatOSS checks: a URL, a port, a DNS name, a host, a certificate, a domain, a job that pings back, or a component with no check."
      toc={[
        { id: "http", label: "HTTP" },
        { id: "types", label: "Other types" },
        { id: "rules", label: "Down, up and slow" },
        { id: "second", label: "The second opinion" },
        { id: "drawer", label: "The checks behind a bar" },
        { id: "locations", label: "Regions" },
        { id: "vendors", label: "Vendor components" },
        { id: "groups", label: "Groups" },
        { id: "history", label: "What is kept" },
      ]}
    >
      <section>
        <h2 id="http">HTTP</h2>
        <p>
          StatOSS requests the URL {every(interval)} on this server, with a{" "}
          {timeout}-second timeout, from the server itself and from every{" "}
          <Link href="/docs/probers" className="link">
            prober
          </Link>{" "}
          in turn. A monitor can be given a longer interval of its own on its
          form; the{" "}
          <Link href="/docs/settings#checks" className="link">
            Check interval
          </Link>{" "}
          setting is the shortest. A check passes when the response arrives in
          time with a 2xx status. If a monitor has an expected status, the
          response must match it exactly; that is how a URL that is meant to
          answer 401 can be checked. Anything else fails: a timeout, a
          connection or TLS error, or an unexpected status. Loopback, private
          and link-local addresses, on every redirect hop, follow{" "}
          <Link href="/docs/probers#private">
            <code>ALLOW_PRIVATE_TARGETS</code>
          </Link>
          .
        </p>
        <p id="localhost">
          Checks run inside the StatOSS container, so localhost and 127.0.0.1 in
          a monitor of any type are the container itself, not the machine. A
          service on the same machine is at <code>host.docker.internal</code>{" "}
          when StatOSS runs with the Compose file, which maps that name to the
          machine. The one-command <code>docker run</code> has the name only on
          Docker Desktop; elsewhere, add{" "}
          <code>--add-host=host.docker.internal:host-gateway</code> to it. The
          service has to listen on more than 127.0.0.1 for this, such as
          0.0.0.0, and since the name leads to a private address, it follows{" "}
          <code>ALLOW_PRIVATE_TARGETS</code> as well.
        </p>
        <p id="redirects">
          Redirects (301, 302, 303, 307 and 308) are followed, up to five hops,
          and the last answer is the one judged: a URL that redirects to a page
          answering 200 passes, and its status code reads 200. With an expected
          status from 300 to 399 nothing is followed, and the first answer must
          have that status: expect 308 to check that a URL still redirects.
          Credentials in the headers go only to hops on the first host.
        </p>
        <p>
          Under Request options a monitor can use another method (HEAD, POST,
          PUT, PATCH or DELETE), send headers such as an Authorization token,
          send a body, and require a keyword: the response must contain the
          text, or must not. A missing or unwanted keyword fails the check like
          a bad status would. Bodies are read up to one megabyte, and a keyword
          past that counts as missing.
        </p>
        <p>
          The response time runs from looking the host up to the first byte of
          the response: the lookup, the connection, the TLS handshake and the
          wait for the server, each shown on its own in the checks behind a bar.
          The body is read after the clock stops. A host with several addresses
          is tried the way a browser does: the next one starts after 250 ms
          without dropping the first, and the first to connect is used.
          Redirects count, and a hop to the same host goes over the same
          connection, as in a browser. The request sends no cache headers, so a
          cache in front of the site answers it as it answers a visitor; a
          monitor that should reach the server behind it can send Cache-Control:
          no-cache under Request options.
        </p>
      </section>

      <section>
        <h2 id="types">Other types</h2>
        <p>
          The type is picked when a monitor is added and cannot change
          afterwards, because the history would not mean the same thing. All
          types share the rules below, the second opinion, the alerts and the
          incidents.
        </p>
        <p>
          A monitor that is no longer needed can be archived from its menu
          instead of removed: it leaves the page and its feeds, is no longer
          checked, no longer counts toward the server&apos;s limits and keeps
          its history. Archived monitors are listed at the foot of the Monitors
          tab, where each can be restored or removed.
        </p>
        <ul>
          <li>
            <strong>TCP port</strong>: opens a connection to a host and port and
            closes it again. The response time is the lookup and the time to
            connect. With text set under Greeting must contain, the server must
            also say it first, within the timeout: 220 for a mail server,
            SSH-2.0 for SSH. The response time then runs to the greeting.
          </li>
          <li>
            <strong>DNS</strong>: asks for one record type (A, AAAA, CNAME, MX,
            TXT or NS) and passes when at least one answer comes back. Set text
            the answer must contain to catch a record that changed.
          </li>
          <li>
            <strong>Ping</strong>: one ICMP echo. The response time is the round
            trip, without the lookup.
          </li>
          <li>
            <strong>Certificate</strong>: a TLS handshake with the host, then a
            look at the certificate. On ports 25, 587 and 2525 the check speaks
            SMTP first and asks for STARTTLS, so a mail server&apos;s
            certificate can be watched too; port 465 is TLS from the start. It
            fails when the certificate is invalid for the name, expired, or
            expires within the number of days you set (14 unless changed).
            Checked once an hour. The monitor shows the date the certificate is
            valid until, and the API has it as <code>expiresAt</code>.
          </li>
          <li>
            <strong>Domain expiry</strong>: asks the registry through RDAP when
            the domain expires and fails inside your warning window (30 days
            unless changed). Asked every six hours. Give it the name you
            registered, example.com and not www.example.com: for a name under it
            the registry answers that the domain is not registered. The monitor
            shows the date the registration runs until, and the API has it as{" "}
            <code>expiresAt</code>. Some endings give no date, because their
            registry publishes none or because they have no RDAP server at all,
            as .de and .eu. The check then passes and the monitor shows no date,
            so such a domain is not watched, and its renewal rests on your
            registrar&apos;s reminders.
          </li>
          <li>
            <strong>Heartbeat</strong>: the direction is reversed. The card
            shows a URL; your cron job or backup script requests it at the end
            of every run, with curl, wget or anything else, any method. Set how
            often a ping is expected and a grace period; once period plus grace
            pass without one, the next two checks in a row find it missing and
            the monitor goes down, the same two-in-a-row rule as everything
            else. The next ping brings it back at once. Before the first ping
            the clock runs from when the monitor was made.
          </li>
          <li>
            <strong>Component</strong>: no check at all. A part of the product
            we cannot reach, such as a mobile app or an office network. Its
            state is set by hand on the monitors tab, and an incident that names
            it marks it too. Components have no strip and no uptime figure, and
            they never count toward the server&apos;s limit on monitors.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="rules">Down, up and slow</h2>
        <p>
          A monitor counts as down after {inARow(downAfter, "failed check")} and
          as back after one success. Each change sends one alert and opens or
          resolves an incident on the page. A failed check that does not change
          the state still shows on the strip with its reason.
        </p>
        <p>
          A monitor with a response time (HTTP, TCP, DNS, ping) can have a
          threshold in milliseconds, from 1 to 9999: a check that takes longer
          than the {timeout}-second timeout is a failure, not a slow success. A
          monitor turns slow after {inARow(slowAfter, "successful response")}{" "}
          over it, one under it clears that, and both changes are alerted like
          an outage. The page draws the threshold as a dashed line and colours a
          bar indigo when it reaches over the line or half its checks were slow.
          A change to the threshold applies to checks from then on. Slowness
          never counts against uptime.
        </p>
        <p>
          A monitor can have a threshold of its own in some regions, under Slow
          above, by region: a site in Europe can be slow above 300 ms there and
          above 800 ms from North America. A check from that region is judged
          against its number, every other check against the one above. When the
          regions that count toward response time have different thresholds, the
          strip draws no line, and a bar is indigo when half its checks were
          slow.
        </p>
        <p>
          Saved monitors have a Check now button in the dashboard that runs one
          check straight away and records it like any other.
        </p>
      </section>

      <section>
        <h2 id="second">The second opinion</h2>
        <p>
          Before a failed check counts, it is checked again in the same region:
          from another place there, the region&apos;s home place first when the
          check ran elsewhere, or from the same place a few seconds later when
          it is the only one there. If that gets through, the check is recorded
          as passed. Only a failure both see counts toward the two-in-a-row
          rule. A slow response is checked again the same way, by a place whose
          speed counts, and is slow only when both were; the reading taken on
          turn is the one kept. If no answer comes within 20 seconds, the check
          counts as it was seen. Heartbeats and components need no second
          opinion; nothing is requested for them.
        </p>
        <p>
          A place alone in its region that fails on its second look too asks two
          sites that are always up, Cloudflare&apos;s and Google&apos;s. When it
          cannot reach those either, the fault is its own network: the check is
          not counted, and neither is that region&apos;s verdict in the run. An
          outage is dated from its first failed check, not the second.
        </p>
      </section>

      <section>
        <h2 id="drawer">The checks behind a bar</h2>
        <p>
          Every bar on a strip opens. Click it, or move to it with the arrow
          keys and press Enter, and a drawer on the right lists the checks
          behind it: the time of each, the status and response time, and what
          the second opinion said when it was asked. On pages that show regions
          it also says where each check ran, what the other regions saw when
          they were asked, and gives each region&apos;s checks and median. Above
          the list are the totals for the bar, the median, the fastest and
          slowest response, and any deploy markers inside it. Each check says
          where its time went (the lookup, the connection, the TLS handshake,
          the first byte), a failed one how far it got, and when a second place
          got through after the first failed, what the first saw. In the
          dashboard it also gives the address each check reached. These are the
          readings as taken, before any place is levelled to its region&apos;s
          fastest. A bar that holds more than 300 checks, a day on the 90-day
          range, lists the ones that did not pass cleanly. Bars older than the
          raw checks ({setting("retentionDays")} days here) show their totals
          only, and a bar that straddles that age says so. Visitors see a
          failure in the page&apos;s words, such as Timed out; the stored error,
          which can name a host or a port, is shown in the dashboard only. The
          drawer sits behind the page&apos;s password when there is one.
        </p>
      </section>

      <section>
        <h2 id="locations">Regions</h2>
        <p>
          Every check location belongs to a region: Europe, North America, South
          America, Africa, Asia or Oceania. The regions take turns, one check a
          run. When a check fails, it is checked again in its region and every
          other region checks at the same moment. While any region has failed
          lately, every region checks every run.
        </p>
        <p>
          In a region with more than one place, one of them is the home place.
          It runs five checks in six there, and the others take the sixth in
          turn. It is the place that reads your site fastest: another place
          takes over when three of its readings in a row, on its turns or when
          it is asked to look again, come in 10% or more under the home
          place&apos;s median of its last eleven. While the home place is
          offline, the fastest of the others stands in, and after half an hour
          it takes over. Settings, Regions, Home place can name the place
          instead, and a monitor&apos;s form can name its own: it then runs
          every check in its region, and the others look again at failures and
          slow readings and stand in while it is offline.
        </p>
        <p>
          A region is down after {inARow(downAfter, "failed run")} there. A
          monitor is down while a region that counts is down, and says so: down
          from North America, or down everywhere. Europe cannot overrule North
          America. Its alerts and its automatic incident name the regions, and a
          new alert goes out when the outage spreads to other regions or leaves
          some. A place that fails nearly every check at once while other places
          do not is set aside for ten minutes.
        </p>
        <p>
          A region is as many places as there are probers in it, and this server
          counts for its own. Where probers run, and how to start one, is on{" "}
          <Link href="/docs/probers" className="link">
            Probers
          </Link>
          .
        </p>
        <p>
          Under the headline the page has a line per region with its places and
          what is down from it. Each strip has a lane per region under its bars:
          green where the region&apos;s checks got through, red where the region
          was down ({inARow(downAfter, "failed check")} or more), and from green
          to amber by the share of checks that failed where it was not down.
          Response time by region folds out under it. Appearance has a switch
          that takes the regions off the public page.
        </p>
        <p>
          Appearance also picks the regions whose readings count toward the
          page&apos;s response times: the medians, the bar heights, the slow
          threshold and slow alerts. Europe counts until you pick more, since a
          site answers each region at its own speed. The others still check up
          and down. A monitor can pick its own under Response times from, for a
          site served from several regions. Readings taken before a change keep
          counting as they did. While none of the chosen regions can check,
          Europe counts. Uptime counts picks the regions whose outages count
          against uptime; all of them until you leave one out.
        </p>
        <p>
          Response times are medians. On the 24-hour range each bar is the
          median of the eleven readings around it in its region, and on the
          longer ranges the median of the hour or the day, so a single slow
          reading makes no spike and the bars hold still from one minute to the
          next. Above the strip are the median over the range and the figure 95%
          of readings came in under.
        </p>
        <p>
          A region&apos;s response times come from its home place. On the
          24-hour range they are its readings alone; a place that took over
          during the range, or stood in while it was offline, is scaled to the
          same level by how the two compared over the hours both read. The
          longer ranges are drawn from every place&apos;s hours, each scaled to
          the fastest&apos;s, so the other places&apos; turns do not raise the
          numbers. On the 24-hour and 7-day ranges the places are compared over
          the week before the range, so a route that changes during the range
          does not redraw it on another level. The headline names the place:
          &quot;from Helsinki&quot;. With more than one region counted, each
          region is its own line and the bars and the median are their mean, so
          each region weighs the same whatever its number of checks. The API,
          status.json and the dashboard give the same 24-hour median, and every
          place still counts for up and down.
        </p>
      </section>

      <section>
        <h2 id="vendors">Vendor components</h2>
        <p>
          A component can follow a vendor&apos;s public status page. On the
          monitors tab, the add card has a tab for it: pick the vendor from the
          list, or paste the address of any status page hosted on Atlassian
          Statuspage, incident.io, Instatus, Better Stack, status.io, Sorry or
          StatOSS, or Slack&apos;s or Heroku&apos;s own. The page is read there
          and then, and you tick the parts of it you depend on, each shown with
          its state right now; every tick becomes one component. A large
          vendor&apos;s whole page is rarely all green, so tick parts where you
          can.
        </p>
        <p>
          The vendor&apos;s page is read every five minutes. Operational shows
          as operational, degraded performance and partial outage as degraded,
          major outage as down. On the public page these components sit in a
          section of their own, Third-party services, unless you gave them a
          group, each with a line saying whose report it is. While the vendor
          has an incident open, its title takes that line, linked to the vendor,
          and the monitors tab offers to open an incident of your own from it. A
          vendor&apos;s trouble never moves your headline, your badge or
          <code>status.json</code>&apos;s page status: those speak for what you
          run. The headline adds one line naming the vendor instead. A vendor
          that cannot be read for 30 minutes, or that drops the part you
          followed, lets the component go back to operational, and you can set
          it by hand until the vendor answers again.
        </p>
      </section>

      <section>
        <h2 id="groups">Groups</h2>
        <p>
          Monitors with the same group name are shown together on the page under
          a heading with the group&apos;s own state: all responding, or how many
          are slow or down. The subscribe form lists monitors with their group
          in front, so a group&apos;s members are easy to tick together.
        </p>
      </section>

      <section>
        <h2 id="history">What is kept</h2>
        <p>
          Every result is stored with its time, whether it passed, the response
          time, and the status code or the error. Each check also lands in an
          hourly total for its monitor, and hours older than 14 days are added
          up into days. On this server raw results are kept for{" "}
          {setting("retentionDays")} days and the totals for{" "}
          {setting("historyDays")} days, which is what the 7-day, 90-day and
          1-year views read. The list of failed runs under a strip comes from
          the raw results, so on the longer views it covers the last{" "}
          {setting("retentionDays")} days. Both are{" "}
          <Link href="/docs/settings#history" className="link">
            settings
          </Link>
          .
        </p>
      </section>
    </Doc>
  );
}
