import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import {
  DOCS_BLURBS,
  DOCS_GROUPS,
  type DocsPart,
} from "@/components/docs/sections";
import { PROJECT_URL } from "@/components/site/SiteFrame";

export const metadata: Metadata = {
  title: "Docs",
  description:
    "How StatOSS works and how to run it: status pages, checks, probers, alerts, on-call, errors, logs, the API and MCP.",
  alternates: { canonical: "/docs" },
};

/** A step's text and links. */
function Step({ parts }: { parts: DocsPart[] }) {
  return parts.map((part, i) =>
    typeof part === "string" ? (
      part
    ) : (
      <Link key={i} href={part.href} className="link">
        {part.label}
      </Link>
    ),
  );
}

export default function DocsIndex() {
  const groups = DOCS_GROUPS;
  return (
    <Doc
      title="Docs"
      lede="What each part of StatOSS does, how to set it up, and how to run the server."
      wide
    >
      <section className="max-w-[42rem]">
        <h2 id="what">What StatOSS is</h2>
        <p>
          StatOSS runs status pages and the checks behind them on a server of
          your own. It requests each monitor every minute unless set otherwise,
          from this server and from any{" "}
          <Link href="/docs/probers" className="link">
            probers
          </Link>{" "}
          you run in other places, and shows every failed check on the page with
          its time and reason. When a monitor goes down you are alerted, an
          incident opens on the page, and subscribers hear about it.
        </p>
        <p>
          Beside the pages it takes on-call alerts from anything that sends to
          PagerDuty or Opsgenie, errors from Sentry SDKs, and logs. The{" "}
          <Link href="/docs/api" className="link">
            API
          </Link>{" "}
          and the{" "}
          <Link href="/docs/agents" className="link">
            MCP server
          </Link>{" "}
          do what the dashboard does. Nothing is held back: every part is on for
          every team, within the limits set under{" "}
          <Link href="/docs/settings" className="link">
            Server settings
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="start">First steps</h2>
        <div className="mt-4 space-y-8">
          {groups
            .filter((group) => group.start)
            .map((group) => (
              <div key={group.title}>
                <h3 className="mt-0!">{group.start!.title}</h3>
                <ol className="mt-3! grid list-none! gap-x-8 gap-y-5 pl-0! md:grid-cols-3">
                  {group.start!.steps.map((parts, i) => (
                    <li
                      key={i}
                      className="border-rule text-ink! border-t pt-3 text-[15px] leading-snug"
                    >
                      <span className="display-sm text-muted mb-1 block text-[1.5rem]">
                        {i + 1}
                      </span>
                      <Step parts={parts} />
                    </li>
                  ))}
                </ol>
              </div>
            ))}
        </div>
      </section>

      <section>
        <h2 id="pages">All pages</h2>
        <div className="mt-5 gap-x-12 md:columns-2">
          {groups.map((group) => (
            <div key={group.title} className="mb-8 break-inside-avoid">
              <h3 className="mt-0!">{group.title}</h3>
              <dl className="mt-2">
                {group.sections
                  .filter((s) => s.href !== "/docs")
                  .map((s) => (
                    <div key={s.href} className="py-2">
                      <dt>
                        <Link
                          href={s.href}
                          className="link text-[15.5px] font-medium"
                        >
                          {s.label}
                        </Link>
                      </dt>
                      <dd className="text-muted mt-0.5 text-[14.5px] leading-snug">
                        {DOCS_BLURBS[s.href]}
                      </dd>
                    </div>
                  ))}
              </dl>
            </div>
          ))}
        </div>
      </section>

      <section className="max-w-[42rem]">
        <h2 id="help">Help</h2>
        <p>
          StatOSS is open source under the MIT license. Questions, bugs and
          changes go to the project on{" "}
          <a href={PROJECT_URL} className="link">
            GitHub
          </a>
          , where the release notes say what changed in each version.
        </p>
      </section>
    </Doc>
  );
}
