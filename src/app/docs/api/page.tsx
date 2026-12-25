import type { Metadata } from "next";
import Link from "next/link";
import { ApiReference, apiSections } from "@/components/docs/ApiReference";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "REST API for status pages, monitors and incidents",
  description:
    "StatOSS's REST API: keys and scopes, every endpoint with its fields and examples, errors and limits. OpenAPI 3.1 at /api/v1/openapi.json.",
  alternates: { canonical: "/docs/api" },
};

export default function ApiDoc() {
  const base = docsBase();
  return (
    <Doc
      title="API"
      lede="Everything the dashboard does, over HTTPS with a key. JSON in, JSON out, stable ids, ISO times."
      toc={[
        { id: "keys-and-scopes", label: "Keys and scopes" },
        { id: "calling", label: "Calling it" },
        { id: "errors", label: "Errors and limits" },
        { id: "monitor-order", label: "Monitor order and groups" },
        { id: "archive", label: "Archiving a monitor" },
        { id: "older-names", label: "Older names" },
        { id: "setting-up", label: "Setting up a team" },
        // One per section of the reference below.
        ...apiSections(),
        { id: "resources", label: "Resources" },
      ]}
    >
      <section>
        <h2 id="keys-and-scopes">Keys and scopes</h2>
        <p>
          Keys are made under Settings, API keys. Each is shown once and stored
          as a hash. A key has two scopes: what it may do, read or read and
          write; and what it reaches, every page of the team or one named page.
          A CI job that posts deploy markers gets a write key for one page; a
          dashboard that reads everything gets a read key for every page.
          Revoking is one click, and the list shows when each key was last used.
          A key works while the person who made it can open the team in the
          dashboard, and is refused with a 403 when they cannot.
        </p>
        <p>
          A key for every page can make pages, within the server&apos;s limits;
          a key for one page gets a 403. Deleting a page needs a write key made
          by the team&apos;s owner or an admin, and the page&apos;s address as{" "}
          <code>confirm</code>. The logo, own domain and access of a page follow
          the same rules as in the dashboard.
        </p>
        <p>
          An MCP client can sign a person in with OAuth instead of a key, as{" "}
          <Link href="/docs/agents#sign-in" className="link">
            Signing in
          </Link>{" "}
          shows.
        </p>
      </section>

      <section>
        <h2 id="calling">Calling it</h2>
        <p>
          The base is <code>{base}/api/v1</code>. Send the key as{" "}
          <code>Authorization: Bearer sk_...</code> on every request, and JSON
          bodies with <code>Content-Type: application/json</code>. The document
          at{" "}
          <a href="/api/v1/openapi.json" className="link">
            /api/v1/openapi.json
          </a>{" "}
          describes all of it in OpenAPI 3.1 for generators, and this page is
          rendered from the same document. Agents can use the{" "}
          <Link href="/docs/agents" className="link">
            MCP endpoint
          </Link>{" "}
          instead, with the same key.
        </p>
        <pre>
          <code>{`curl ${base}/api/v1/pages \\
  -H "Authorization: Bearer sk_..."`}</code>
        </pre>
      </section>

      <section>
        <h2 id="errors">Errors and limits</h2>
        <p>
          Every error is <code>{`{ "error": { "code", "message" } }`}</code>{" "}
          with an HTTP status: 401 for no key or a bad one, 403 for a read key
          on a write route, 404 for anything the key does not reach, 400 for a
          body that did not pass, 422 when a limit of the server is reached, 429
          past 120 requests a minute per key, with a <code>Retry-After</code> in
          seconds, 500 when the server is at fault. A path under{" "}
          <code>/api/v1</code> that is no route answers 404 with the code{" "}
          <code>not_found</code> in the same shape. Read keys and write keys
          count against the same limit, and an MCP batch counts as one request
          per message (at most 20 per POST). The public <code>/mcp</code> next
          to a page has the same budget, per page.
        </p>
      </section>

      <section>
        <h2 id="monitor-order">Monitor order and groups</h2>
        <p>
          A page lists its monitors by <code>position</code>, from 0, and shows
          a group where its first monitor stands, so the order of the groups
          follows from the monitors&apos;. A monitor&apos;s group is{" "}
          <code>group</code> in answers; a body may send it as{" "}
          <code>group</code> or <code>groupName</code>, the form&apos;s name for
          it.
        </p>
        <p>
          <code>PUT /pages/{"{pageId}"}/monitors/order</code> sets the order
          with <code>monitorIds</code>, every monitor on the page once, or with{" "}
          <code>groups</code>, group names in the new order and{" "}
          <code>null</code> for the monitors in no group: each group&apos;s
          monitors keep their order, and the groups left out follow. To move one
          monitor, send <code>position</code> when adding or changing it. Over
          MCP the same is <code>reorder_monitors</code>, and{" "}
          <code>position</code> on <code>create_monitor</code> and{" "}
          <code>update_monitor</code>.
        </p>
        <pre>
          <code>{`curl -X PUT ${base}/api/v1/pages/$PAGE/monitors/order \
  -H "Authorization: Bearer sk_..." \
  -H "Content-Type: application/json" \
  -d '{"groups": ["Website", "API", "Third parties"]}'`}</code>
        </pre>
      </section>

      <section>
        <h2 id="archive">Archiving a monitor</h2>
        <p>
          <code>PATCH</code> a monitor with <code>archived: true</code> to take
          it off the page and its feeds and stop its checks. It no longer counts
          toward the server&apos;s limits, an automatic incident or alert it
          left open is resolved, and its history is kept as long as any.{" "}
          <code>archived: false</code> brings it back last on the page, if the
          limits leave room; otherwise a 422. <code>archivedAt</code> says when
          it was archived. The list leaves archived monitors out;{" "}
          <code>?archived=true</code> lists them instead. A deleted monitor
          loses its history; an archived one does not. Over MCP,{" "}
          <code>update_monitor</code> takes <code>archived</code> and{" "}
          <code>list_monitors</code> takes <code>archived: true</code>.
        </p>
      </section>

      <section>
        <h2 id="older-names">Older names</h2>
        <p>
          Monitors were once called checkpoints, and scripts written then keep
          working. A body may still send <code>checkpointIds</code>, and answers
          carry <code>checkpoint</code>, <code>checkpoints</code> and{" "}
          <code>checkpointIds</code> next to the new names, with the same
          values. Over MCP, <code>list_checkpoints</code> and{" "}
          <code>create_checkpoint</code> still answer.
        </p>
        <p>
          The old names are deprecated: read <code>monitor</code>,{" "}
          <code>monitors</code> and <code>monitorIds</code>. Calls added since
          answer with the new names only, and the old ones will be removed in a
          later version, announced in the release notes before it ships.
        </p>
      </section>

      <section>
        <h2 id="setting-up">Setting up a team</h2>
        <p>
          A key that writes can finish setting up a team: add alert destinations
          and pick which ones a page sends to, change a page&apos;s alert
          settings and send a test alert, add and remove subscribers, invite
          people to the team and set their roles, and make and revoke API keys.
          The same calls are MCP tools, listed under{" "}
          <Link href="/docs/agents#setup" className="link">
            MCP
          </Link>
          .
        </p>
        <p>
          A key acts as the person who made it, and a token as the person who
          signed in. The team and the API keys are for the owner and admins; a
          key made by someone who is now a member, or who cannot enter the team
          (it needs two-factor sign-in they lack), is refused. A key held to one
          page changes that page&apos;s alert settings and subscribers, and
          makes and revokes keys held to that page; the team&apos;s destinations
          and team are out of its reach. A key makes keys no broader than
          itself: not more access, and from a key held to one page only for that
          page. The new key is in the answer once. A key made through a
          connected app is deleted when the app is disconnected or its access
          revoked.
        </p>
        <p>
          An email destination gets no alerts until the link mailed to it is
          opened. An email subscriber added by the API gets the same
          confirmation mail as the subscribe form and is not subscribed until it
          opens the link; the server&apos;s subscriber limits and the mail
          limits apply. Importing subscribers in bulk is in the dashboard.
        </p>
        <p>
          Passwords, two-factor sign-in, single sign-on, Server settings and
          deleting the account are in the dashboard only.
        </p>
      </section>

      <ApiReference />
    </Doc>
  );
}
