import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "The status page: strips, branding, private pages",
  description:
    "Reading a StatOSS page: the strips, the headline, the error budget. Logo, colours, time zone, search engines, password protection and private pages.",
  alternates: { canonical: "/docs/page" },
};

export default function PageDoc() {
  return (
    <Doc
      title="The status page"
      lede="What visitors see, how to read it, and how to make it look like yours."
      toc={[
        { id: "reading", label: "Reading the strips" },
        { id: "headline", label: "The headline" },
        { id: "budget", label: "Uptime target and error budget" },
        { id: "branding", label: "Logo, colours and time zone" },
        { id: "custom", label: "Your own CSS and links" },
        { id: "password", label: "Password protection" },
        { id: "private", label: "Private pages" },
      ]}
    >
      <section>
        <h2 id="reading">Reading the strips</h2>
        <p>
          The page shows one strip per monitor over the chosen range: the one
          the owner picked under the page&apos;s Settings, Appearance (the last
          24 hours unless they chose another), or 7 days, 30 days, 90 days or a
          year, as far back as the server keeps its totals. Each bar is a bucket
          of checks and its height is the median response time, so a slowdown
          shows as a bump before anything fails while one slow check does not.
          Above it are the median over the range and the figure 95% of checks
          came in under. A heartbeat has no response time, so its bars are flat.
        </p>
        <ul>
          <li>Amber marks a timeout. Red marks any other failure.</li>
          <li>
            Consecutive failed checks are grouped into one entry under the
            strip, with the start time, the duration and the reason.
          </li>
          <li>
            A component has no checks, so its strip shows the state it was in: a
            short green bar for operational, indigo for degraded, red for down.
          </li>
          <li>
            Bars for the time before the page had history are shaded. Grey stubs
            are checks that ran during maintenance and were not counted.
          </li>
          <li>
            A dashed vertical line with a version label is a{" "}
            <Link href="/docs/deploys" className="link">
              deploy marker
            </Link>
            , when the owner shows them.
          </li>
          <li>
            Times are shown in the visitor&apos;s own time zone, and the footer
            says which. The page reloads by itself as new checks land.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="headline">The headline</h2>
        <p>
          The headline says whether everything is up, and for how long. A
          monitor down makes it &quot;part of X is down&quot;, every monitor
          down makes it &quot;X is down&quot;, and a monitor slow with nothing
          down makes it &quot;part of X is slow&quot;. An incident the owner
          opened with an impact outranks the checks while it is open, so the
          page can say something is wrong before a check notices. Open incidents
          are listed in the same order, worst first, with the ones somebody has
          written on before the ones a check opened; those are folded into one
          card while something else is open. A page with no monitors says it is
          not checked yet, in grey.
        </p>
        <p>
          A state is shown with its age once its checks stop arriving: when a
          monitor&apos;s last check is older than three of its intervals (five
          minutes at the least; certificates and domains by their own rhythm),
          the monitor, the headline, the badge and status.json say &quot;last
          checked 14 min ago&quot; in grey. The service is not called down for
          it; the page says how old what it shows is.
        </p>
      </section>

      <section>
        <h2 id="budget">Uptime target and error budget</h2>
        <p>
          A page can carry an uptime target, say 99.9%. The page then says, in
          its footer, how the past 30 days went against it: the share of checks
          that passed, and the minutes of downtime spent out of the budget. The
          budget is what the target allows over 30 days (99.9% is 43 minutes).
          The window is today and the 29 UTC days before it, so it does not
          reset on the 1st and an outage counts for 29 to 30 days. Downtime is
          the share of failed checks applied to the time the checks cover, so a
          monitor added 10 days ago that failed 1 in 1,000 checks has spent
          about 14 minutes. Slow time is shown the same way but does not spend
          budget. Maintenance windows and components never count.
        </p>
        <p>
          The first of each month brings an email report on the month before:
          uptime, downtime and slow time per monitor, the worst day, the
          incidents and how long each lasted, and the month against the target.
          It goes to the addresses the page&apos;s alerts go to and can be
          turned off under the page&apos;s Settings, Notifications.
        </p>
      </section>

      <section>
        <h2 id="branding">Logo, colours and time zone</h2>
        <p>
          Under the page&apos;s Settings, Appearance: a logo shown above the
          headline, a favicon for the tab (the logo is used without one), an
          accent colour for the buttons and links, and whether the page follows
          the visitor&apos;s light or dark setting or is fixed to one. Buttons
          take the colour as given; links take a shade of it that reads on the
          page in each theme, and the screen says when the colour is close to
          one the page uses for a state. The same screen sets the range the page
          opens on and can fold a group of monitors to one line while everything
          in it is up. A page with 4 monitors or more lists them under the
          headline, by name and in their groups, each with its state and a link
          to its details; the screen turns the list off or leaves monitors out
          of it, and a monitor left out is listed anyway while it is down, slow
          or in an open incident. It can take &quot;Powered by StatOSS&quot; off
          the page, and the server&apos;s{" "}
          <Link href="/docs/settings#general" className="link">
            Credit in the footer
          </Link>{" "}
          setting takes it off every page. Images are up to 512 KB. A
          description and a support link under the headline live under the
          page&apos;s Settings, General.
        </p>
        <p>
          Times on the page and in the dashboard are shown in each
          visitor&apos;s own time zone, and the footer says which. The zone you
          pick here shows until the page has loaded, and to browsers that do not
          run scripts. Alerts and emails are in UTC. The same screen can ask
          search engines to leave the page out, which adds a noindex tag and
          keeps the page off the sitemap; anyone with the link can still open
          it.
        </p>
        <p>
          The screen also has the switch for the per-location lines and the
          check locations whose readings count toward response times; see{" "}
          <Link href="/docs/checks#locations" className="link">
            Regions
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="custom">Your own CSS and links</h2>
        <p>
          Under the page&apos;s Settings, Appearance, a page can carry CSS of
          its own, put on the public page after StatOSS&apos;s, so a rule there
          wins over ours: a font, a background, a wider column, a hidden part.
          It cannot contain <code>&lt;</code> (inside a string, write{" "}
          <code>\3c</code>), so it cannot end its style element, and it runs no
          script. The page, its history and each incident&apos;s page all take
          it. The page&apos;s parts carry class names such as{" "}
          <code>public-page</code>; the browser&apos;s inspector shows the rest.
        </p>
        <pre>
          <code>{`.public-page { --bg: #0f1720; }
.public-page h1 { letter-spacing: 0.02em; }`}</code>
        </pre>
        <p>
          The same screen takes up to five links for the footer, each a label
          and an https, http or mailto address, shown in order before
          &quot;Powered by StatOSS&quot;: a privacy notice, a company page, an
          address for support.
        </p>
      </section>

      <section>
        <h2 id="password">Password protection</h2>
        <p>
          Under the page&apos;s Settings, Access, a page can take one shared
          password. Visitors are asked for it once and it is remembered on their
          browser for a month. status.json, the badge, the feeds, the MCP
          endpoint and llms.txt are locked too (the widget script loads but
          shows &quot;Status unknown&quot; without the key); the same screen
          shows a key that lets an embed through as <code>?key=</code>. Changing
          or removing the password ends every earlier unlock and key. A locked
          page carries a noindex tag and stays off the sitemap. The{" "}
          <Link href="/docs/api" className="link">
            API
          </Link>{" "}
          reads a locked page&apos;s status with a key of its own, whatever the
          password.
        </p>
      </section>

      <section>
        <h2 id="private">Private pages</h2>
        <p>
          Under the page&apos;s Settings, Access, a page can be private: only
          the people on its list, anyone with an address at its email domains,
          and your team can see it. A visitor enters their address and gets a
          link by email that works once, for 15 minutes; it signs them in on
          that browser for 30 days. Someone added to the list gets an email with
          the page&apos;s address. Removing someone, or a domain, locks them out
          at their next visit; Sign everyone out does it for all at once and
          changes the page&apos;s key. Everything a password locks, a private
          page locks the same way, with the same kind of key. Subscribers
          subscribe with an address the page allows, while signed in, and a page
          that turns private stops sending to any other.
        </p>
        <p>
          A private page can also open to networks, by address or range, such as{" "}
          <code>203.0.113.0/24</code>: a visitor from one sees it without
          signing in, for 12 hours at a time. The visitor&apos;s address is the
          one the proxy in front of StatOSS writes in{" "}
          <code>X-Forwarded-For</code>, which is believed only when{" "}
          <code>TRUST_PROXY=1</code>, or when it is unset and the server&apos;s
          address starts with <code>https://</code>. On a server without such a
          proxy, the networks open nothing, and the page stays closed to them. A
          port open to the network beside the proxy lets visitors go around it
          and write the header themselves.
        </p>
      </section>
    </Doc>
  );
}
