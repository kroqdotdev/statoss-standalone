import type { Metadata } from "next";
import Link from "next/link";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";
import { setting } from "@/lib/settings";

export const metadata: Metadata = {
  title: "Deploy markers on the response-time chart",
  description:
    "Marking releases on a StatOSS page's response-time chart from CI with one API call, in GitHub Actions or any pipeline.",
  alternates: { canonical: "/docs/deploys" },
};

export default function DeploysDoc() {
  const base = docsBase();
  return (
    <Doc
      title="Deploy markers"
      lede="A dashed line on the strips at the moment of a release, posted from CI."
      toc={[
        { id: "what", label: "What a marker is" },
        { id: "posting", label: "Posting one from CI" },
        { id: "public", label: "On the public page" },
      ]}
    >
      <section>
        <h2 id="what">What a marker is</h2>
        <p>
          A version and a moment, drawn as a dashed line with the version on
          every strip in the dashboard. Hovering a bucket that holds one names
          it. A marker can carry a link (a release, a commit) and a note, and
          can be limited to some monitors. Markers are kept{" "}
          {setting("recordDays")} days on this server.
        </p>
      </section>

      <section>
        <h2 id="posting">Posting one from CI</h2>
        <p>
          Make a key under Settings, API keys, with write access and, if you
          like, reaching only the page in question. Then, after a release:
        </p>
        <pre>
          <code>{`curl -X POST ${base}/api/v1/pages/PAGE_ID/deploys \\
  -H "Authorization: Bearer sk_..." \\
  -H "Content-Type: application/json" \\
  -d '{"version": "v2.14.0", "url": "https://github.com/example/api/releases/tag/v2.14.0"}'`}</code>
        </pre>
        <p>
          The page id comes from <code>GET /api/v1/pages</code>, or from the
          address bar in the dashboard. In GitHub Actions, put the key in a
          repository secret and post with <code>github.sha</code> or the tag as
          the version. The{" "}
          <Link href="/docs/api#deploys" className="link">
            API reference
          </Link>{" "}
          has every field.
        </p>
        <p>
          The page at the root of the server (the{" "}
          <Link href="/docs/domains#front-page" className="link">
            front page
          </Link>
          ) also takes a marker at <code>POST {base}/deploys</code> with the
          same key and body, as a StatOSS configured by a YAML file did; there
          the bearer may also be the <code>DEPLOY_TOKEN</code> from that time,
          while the variable is still set. <code>GET {base}/deploys</code> lists
          the page&apos;s latest markers.
        </p>
      </section>

      <section>
        <h2 id="public">On the public page</h2>
        <p>
          Markers always show in the dashboard. Under the page&apos;s Settings,
          Appearance, &quot;Show deploy markers to visitors&quot; shows them to
          visitors too, versions included.
        </p>
        <p>
          Deploys close together are drawn as one line: within about 45 minutes
          on the 24-hour view, five hours on 7 days, three days on 90 days and
          eleven on the year. The line is the biggest release among them, a
          major version before a minor one before a patch, and the latest among
          equals. Pointing at a bar names every deploy in it.
        </p>
      </section>
    </Doc>
  );
}
