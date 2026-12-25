import type { Metadata } from "next";
import Link from "next/link";
import { docsBase, docsHost } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "Addresses and custom domains",
  description:
    "Where a StatOSS page lives: under this server's address, at the root of it, under a domain of subdomains, and on your own domain with Caddy.",
  alternates: { canonical: "/docs/domains" },
};

export default function DomainsDoc() {
  const base = docsBase();
  const host = docsHost();
  return (
    <Doc
      title="Addresses and domains"
      lede="Every page has an address on this server from the start, and can have a domain of its own."
      toc={[
        { id: "addresses", label: "Addresses" },
        { id: "front-page", label: "The front page" },
        { id: "subdomains", label: "A subdomain for every page" },
        { id: "domain", label: "Your own domain" },
        { id: "caddy", label: "Caddy" },
      ]}
    >
      <section>
        <h2 id="addresses">Addresses</h2>
        <p>
          This server&apos;s own address is <code>{base}</code>. It comes from{" "}
          <code>APP_URL</code> when that is set, and otherwise from the{" "}
          <Link href="/docs/settings#general" className="link">
            Address
          </Link>{" "}
          setting, which is learned from the first sign-up, or from the next
          sign-in of the server&apos;s owner (the first account) in a browser,
          and can be changed under Server. Links in emails and alerts start with
          it. Until it is known, no password reset or verification email is
          sent, since its link would have to trust the request&apos;s Host
          header, and the log says so. While <code>APP_URL</code> is not set,
          the app answers on every host that is not one of its pages&apos;: a
          subdomain under <code>ROOT_DOMAIN</code> or a page&apos;s own domain.
        </p>
        <p>
          Every page is served at <code>{base}/s/&lt;address&gt;</code>. The
          address is chosen when the page is made: three or more lowercase
          letters, digits and hyphens. It can be changed later under the
          page&apos;s Settings; the old address stops working when it is.
        </p>
      </section>

      <section>
        <h2 id="front-page">The front page</h2>
        <p>
          One page can also answer at the root of this server, at{" "}
          <code>{base}/</code>, with its feeds and badges next to it (
          <code>{base}/status.json</code>, <code>/badge.svg</code> and the rest,
          as{" "}
          <Link href="/docs/feeds" className="link">
            Feeds and embeds
          </Link>{" "}
          lists). The{" "}
          <Link href="/docs/settings#general" className="link">
            Front page
          </Link>{" "}
          setting names it by its address. Left empty, the root shows the only
          public page when there is exactly one, and the dashboard otherwise;{" "}
          <code>dashboard</code> always opens the dashboard. The dashboard stays
          at <code>{base}/app</code> either way.
        </p>
      </section>

      <section>
        <h2 id="subdomains">A subdomain for every page</h2>
        <p>
          With <code>ROOT_DOMAIN</code> set, say to{" "}
          <code>status.example.com</code>, every page is also served at{" "}
          <code>&lt;address&gt;.status.example.com</code>. Point a wildcard
          record, <code>*.status.example.com</code>, at this server. Caddy, as
          the compose file&apos;s <code>proxy</code> profile runs it and as
          below, gets each name&apos;s certificate on its first visit, and
          refuses a name no page uses. Only a proxy that cannot get certificates
          on demand needs a wildcard certificate, which takes a DNS challenge.
        </p>
      </section>

      <section>
        <h2 id="domain">Your own domain</h2>
        <ol>
          <li>
            Under the page&apos;s Settings, Domain, enter the hostname, for
            example <code>status.example.com</code>, and save. The page answers
            on it from then on.
          </li>
          <li>
            Point the hostname at this server: a CNAME to{" "}
            <code>{host.split(":")[0]}</code>, or A and AAAA records with its
            addresses. A bare domain cannot carry a CNAME; use the addresses, or
            your DNS provider&apos;s ALIAS or CNAME flattening.
          </li>
          <li>
            The proxy in front of StatOSS needs a certificate for the hostname.
            Caddy gets one by itself on the first visit, as below.
          </li>
        </ol>
        <p>
          Nothing checks DNS or asks for proof that the domain is yours: anyone
          who can save a page on this server can name a domain on it. On a
          server where people you do not know can sign up, keep that in mind.
          The address under <code>/s/</code> keeps working alongside the domain,
          and search engines are told the domain is the real one.
        </p>
      </section>

      <section>
        <h2 id="caddy">Caddy</h2>
        <p>
          Caddy can issue a certificate for each domain the moment it is first
          visited, and asks StatOSS first whether the hostname belongs to a
          page, so nobody can make it request certificates for domains of their
          own. A Caddyfile for StatOSS on port 3000 of the same machine:
        </p>
        <pre>
          <code>{`{
	on_demand_tls {
		ask http://127.0.0.1:3000/api/domains/ask
	}
}

${host.split(":")[0]} {
	reverse_proxy 127.0.0.1:3000
}

https:// {
	tls {
		on_demand
	}
	reverse_proxy 127.0.0.1:3000
}`}</code>
        </pre>
        <p>
          The first block answers for the app itself. The second takes every
          other hostname: Caddy calls <code>/api/domains/ask?domain=…</code>,
          which answers 200 for the app&apos;s own host, for{" "}
          <code>&lt;slug&gt;.ROOT_DOMAIN</code> of a page that exists and for a
          domain saved on a page, and 404 otherwise. StatOSS picks the page by
          the <code>Host</code> header, which Caddy passes on as it came. When
          StatOSS runs in Docker Compose beside Caddy, use the service name
          instead of <code>127.0.0.1</code>.
        </p>
        <p>
          The ask endpoint only answers requests that did not pass through the
          proxy, so a visitor cannot use it to list the domains on the server.
        </p>
      </section>
    </Doc>
  );
}
