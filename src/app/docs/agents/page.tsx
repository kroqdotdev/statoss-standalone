import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { docsBase } from "@/components/docs/base";
import { ACCESS_MS, REFRESH_MS } from "@/lib/oauth";

export const metadata: Metadata = {
  title: "MCP server for status pages, monitors and incidents",
  description:
    "StatOSS's MCP endpoints: a read-only one next to every status page, and keyed ones over the team for pages, monitors, incidents, on-call, errors and logs, with OAuth sign-in.",
  alternates: { canonical: "/docs/agents" },
};

const DAY_MS = 24 * 60 * 60_000;

export default function AgentsDoc() {
  const base = docsBase();
  return (
    <Doc
      title="MCP"
      lede="Model Context Protocol endpoints: a read-only one next to every page and keyed ones over the team."
      toc={[
        { id: "public", label: "Next to every page" },
        { id: "account", label: "Over the team" },
        { id: "setup", label: "Setting up a team" },
        { id: "connecting", label: "Connecting a client" },
        { id: "sign-in", label: "Signing in" },
        { id: "connected-apps", label: "Connected apps" },
        { id: "llms", label: "llms.txt" },
      ]}
    >
      <section>
        <h2 id="public">Next to every page</h2>
        <p>
          <code>{base}/s/&lt;address&gt;/mcp</code> (and <code>/mcp</code> on a
          page&apos;s own domain) is a read-only MCP server with no key:{" "}
          <code>get_status</code>, <code>list_incidents</code> and{" "}
          <code>get_error_budget</code>. On a password-protected or private page
          it takes the page&apos;s key as <code>?key=</code>.
        </p>
      </section>

      <section>
        <h2 id="account">Over the team</h2>
        <p>
          <code>{base}/api/v1/mcp</code> with an{" "}
          <Link href="/docs/api#keys-and-scopes" className="link">
            API key
          </Link>{" "}
          as a bearer token. Read keys get <code>list_pages</code>,{" "}
          <code>get_status</code>, <code>list_monitors</code>,{" "}
          <code>list_incidents</code> and <code>get_page_access</code>; write
          keys add:
        </p>
        <ul>
          <li>
            Pages: <code>create_page</code>, <code>update_page</code> (name,
            address, words, how it looks) and <code>delete_page</code>.
          </li>
          <li>
            Own domain: <code>set_custom_domain</code>,{" "}
            <code>check_custom_domain</code> and{" "}
            <code>remove_custom_domain</code>. A saved domain is served at once;
            see{" "}
            <Link href="/docs/domains#domain" className="link">
              Your own domain
            </Link>
            .
          </li>
          <li>
            Who can open a page: <code>update_page_access</code>.
          </li>
          <li>
            Monitors: <code>create_monitor</code>, <code>update_monitor</code>,{" "}
            <code>delete_monitor</code>, <code>check_monitor</code> and{" "}
            <code>reorder_monitors</code> (the page&apos;s order, by monitor or
            by group). <code>update_monitor</code> with <code>archived</code>{" "}
            archives a monitor or restores it.
          </li>
          <li>
            Incidents: <code>open_incident</code>,{" "}
            <code>schedule_maintenance</code>, <code>post_update</code> (status{" "}
            <code>completed</code> ends a maintenance window),{" "}
            <code>update_incident</code> and <code>delete_incident</code>.
          </li>
          <li>
            Deploys: <code>record_deploy</code>.
          </li>
        </ul>
        <p>
          The incident tools take what the REST API takes: a state per monitor,
          a start in the past, an incident that is already over, a window&apos;s
          reminders and repeat, and <code>notify: false</code> to leave
          subscribers out. Every tool answers with the same resources the REST
          API sends, and a key that reaches one page only sees that page and has
          no <code>create_page</code>. <code>delete_page</code> is for keys made
          by the team&apos;s owner or an admin, and deletes only when{" "}
          <code>confirm</code> is the page&apos;s address; without it the answer
          says what would go. A logo or favicon is an image, and MCP carries
          JSON, so those two are set over REST only. With{" "}
          <Link href="/docs/on-call" className="link">
            on-call
          </Link>
          , read keys also get <code>list_alerts</code>, <code>get_alert</code>{" "}
          and <code>get_on_call</code>, write keys{" "}
          <code>acknowledge_alert</code>, <code>resolve_alert</code> and{" "}
          <code>snooze_alert</code>, and <code>open_incident</code> takes{" "}
          <code>internal</code>.
        </p>
        <p>
          <code>{base}/api/v1/mcp/read</code> takes any key and lists only the
          tools that read. With{" "}
          <Link href="/docs/clickhouse" className="link">
            errors and logs
          </Link>{" "}
          turned on, both addresses also have their tools, such as{" "}
          <code>list_issues</code> and <code>search_logs</code>.{" "}
          <code>{base}/api/v1/mcp/apps/&lt;app&gt;</code> lists one app&apos;s
          tools, the app by id or slug.
        </p>
        <p>Each address takes an API key or a person&apos;s sign-in, below.</p>
      </section>

      <section>
        <h2 id="setup">Setting up a team</h2>
        <p>
          Write keys also finish a team&apos;s setup, with the calls described
          under{" "}
          <Link href="/docs/api#setting-up" className="link">
            Setting up a team
          </Link>
          . Read keys get the first tool of each pair that only reads.
        </p>
        <ul>
          <li>
            Alert destinations: <code>list_alert_destinations</code>,{" "}
            <code>add_alert_destination</code>,{" "}
            <code>update_alert_destination</code>,{" "}
            <code>remove_alert_destination</code>,{" "}
            <code>resend_destination_link</code> and{" "}
            <code>test_alert_destination</code>. An email address is not used
            until it is confirmed.
          </li>
          <li>
            A page&apos;s alerts: <code>get_alert_settings</code>,{" "}
            <code>update_alert_settings</code> and <code>test_page_alerts</code>
            .
          </li>
          <li>
            Subscribers: <code>list_subscribers</code>,{" "}
            <code>add_subscriber</code> and <code>remove_subscriber</code>. An
            email address gets the confirmation mail and is not subscribed until
            it opens the link.
          </li>
          <li>
            The team: <code>get_team</code>, <code>invite_member</code>,{" "}
            <code>cancel_invitation</code>, <code>change_member_role</code> and{" "}
            <code>remove_member</code>. For the owner&apos;s and admins&apos;
            keys; the owner is never changed or removed.
          </li>
          <li>
            API keys: <code>list_api_keys</code>, <code>create_api_key</code>{" "}
            and <code>revoke_api_key</code>. A key makes keys no broader than
            itself, and the new key is in the answer once. A key made through a
            connected app is deleted when the app is disconnected or its access
            revoked.
          </li>
        </ul>
        <p>
          Passwords, two-factor sign-in, single sign-on, Server settings and
          deleting the account stay in the dashboard.
        </p>
      </section>

      <section>
        <h2 id="connecting">Connecting a client</h2>
        <p>
          The endpoints speak the Streamable HTTP transport, stateless: JSON-RPC
          by POST, JSON back, no session and no event stream. Claude Code,
          Cursor, Claude Desktop and most other clients take a remote server as
          a URL plus headers.
        </p>
        <pre>
          <code>{`claude mcp add statoss ${base}/api/v1/mcp \\
  --transport http \\
  --header "Authorization: Bearer sk_..."`}</code>
        </pre>
        <p>Or, as a JSON entry for a client that reads one:</p>
        <pre>
          <code>{`{
  "mcpServers": {
    "statoss": {
      "url": "${base}/api/v1/mcp",
      "headers": { "Authorization": "Bearer sk_..." }
    }
  }
}`}</code>
        </pre>
      </section>

      <section>
        <h2 id="sign-in">Signing in</h2>
        <p>
          A client added without a key signs its person in with OAuth 2.1. The
          first call is answered 401 with where to sign in, and the client opens
          StatOSS in a browser.
        </p>
        <pre>
          <code>{`claude mcp add statoss ${base}/api/v1/mcp --transport http`}</code>
        </pre>
        <p>
          In Claude Code, <code>/mcp</code> then starts the sign-in. The Connect
          page names the client and where it sends the person back, and asks
          for:
        </p>
        <ul>
          <li>the team;</li>
          <li>
            Read, or Read and write when the client asks to write, which is for
            owners and admins;
          </li>
          <li>every app, or only one.</li>
        </ul>
        <p>
          After Allow, the client acts as that person with what they chose. A
          read grant lists only the tools that read, and a grant held to one app
          sees that app alone. The client renews its access every{" "}
          {ACCESS_MS === 60 * 60_000 ? "hour" : `${ACCESS_MS / 60_000} minutes`}
          ; one unused for {REFRESH_MS / DAY_MS} days signs in again.
        </p>
        <p>
          Clients that register themselves and clients with a client ID metadata
          document both work. The metadata is at{" "}
          <code>/.well-known/oauth-authorization-server</code>, with PKCE (S256)
          and the scopes <code>read</code> and <code>write</code>.
        </p>
      </section>

      <section>
        <h2 id="connected-apps">Connected apps</h2>
        <p>
          Settings, Connected apps lists each client the person allowed, with
          its address, the team, read only or read and write, every app or one,
          and when it was last used. Revoke stops it at once, with all its
          tokens.
        </p>
      </section>

      <section>
        <h2 id="llms">llms.txt</h2>
        <p>
          <code>{base}/s/&lt;address&gt;/llms.txt</code> is a short text file
          that says what the page is, lists its monitors, and points at
          status.json, the feeds and the MCP endpoint, with a note on how to
          read status.json. It is what a language model should be handed instead
          of the HTML. This server&apos;s own <code>{base}/llms.txt</code> lists
          these docs, unless a status page is its front page.
        </p>
      </section>
    </Doc>
  );
}
