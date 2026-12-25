import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { docsBase } from "@/components/docs/base";

export const metadata: Metadata = {
  title: "Feeds and embeds: status.json, badge, RSS, MCP",
  description:
    "What sits next to every StatOSS page: status.json, the badge, RSS and Atom, the widget, llms.txt and the MCP endpoint.",
  alternates: { canonical: "/docs/feeds" },
};

export default function FeedsDoc() {
  const base = docsBase();
  return (
    <Doc
      title="Feeds and embeds"
      lede={`Every page has a few machine-readable neighbours at its own address and under ${base}/s/<address>/. Share, in a page's Settings, has each one ready to copy.`}
      toc={[
        { id: "list", label: "What is there" },
        { id: "locked", label: "On a locked page" },
      ]}
    >
      <section>
        <h2 id="list">What is there</h2>
        <ul>
          <li>
            <code>/status.json</code>: the page&apos;s state, every monitor with
            its type, state, when it was last checked and whether that is late,
            24-hour uptime and median response time (as the strip shows it, each
            region levelled to its fastest place), for a component the vendor
            whose status page it follows, and the open incidents and
            maintenance. <code>page.stale</code> is true when a monitor&apos;s
            checks have stopped arriving, and <code>page.lastCheckedAt</code>{" "}
            says how old the state is. Sent with CORS headers, so a browser can
            read it from anywhere. The monitors are also listed under{" "}
            <code>checkpoints</code>, their name in earlier versions.
          </li>
          <li>
            <code>/badge.svg</code>: a flat badge saying up, slow, partly down
            or down; grey with &quot;checked 14 min ago&quot; added once the
            checks are late. Add <code>?label=api</code> to change the left
            half. <code>/badge.json</code> is the same in the shields.io
            endpoint format, for READMEs that want shields to draw it.
          </li>
          <li>
            <code>/feed.xml</code> and <code>/feed.atom</code>: the incidents
            and maintenance of the last 30 days as RSS and as Atom, with every
            update and its status word, a planned window&apos;s times, and the
            post-mortem. Each entry links to the incident&apos;s own page. The
            page offers both under Get updates.
          </li>
          <li>
            <code>/maintenance.ics</code>: the maintenance windows of the last
            30 days, those planned, and those a repeating window will plan in
            the next 90 days, as an iCalendar feed a calendar app subscribes to.
            A window keeps its ID from planned to done, so a calendar updates it
            in place.
          </li>
          <li>
            <code>/widget.js</code>: put{" "}
            <code>
              &lt;script src=&quot;{base}
              /s/&lt;address&gt;/widget.js&quot;&gt;&lt;/script&gt;
            </code>{" "}
            in your footer and a dot with a few words and a link to the page
            appears where the tag is. It refreshes every minute.
          </li>
          <li>
            <code>/llms.txt</code>: a short text file that tells a language
            model what the page is and where the machine-readable parts are.
          </li>
          <li>
            <code>/mcp</code>: a read-only{" "}
            <Link href="/docs/agents" className="link">
              MCP endpoint
            </Link>{" "}
            with three tools, no key needed.
          </li>
          <li>
            <code>/logo</code> and <code>/favicon</code>: the images from the
            page&apos;s Settings, Appearance.
          </li>
        </ul>
        <p>
          The page at the root of the server, when there is one, has the same
          neighbours at the root: <code>{base}/status.json</code>,{" "}
          <code>{base}/badge.svg</code> and so on, as a StatOSS configured by a
          YAML file served them. See{" "}
          <Link href="/docs/domains#front-page" className="link">
            The front page
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="locked">On a locked page</h2>
        <p>
          When a page has a password or is private, status.json, the badge, the
          feeds, llms.txt and the MCP endpoint answer 403 without the
          page&apos;s cookie or its key; the widget script, the logo and the
          favicon are served regardless. The page&apos;s Settings, Access shows
          the key; append it as <code>?key=&lt;key&gt;</code> to the badge, the
          feed or the widget tag and it gets through. The widget passes the key
          on to status.json by itself. Anyone who sees the key sees the status.
          The key stops working when the password changes, or when a private
          page signs everyone out.
        </p>
      </section>
    </Doc>
  );
}
