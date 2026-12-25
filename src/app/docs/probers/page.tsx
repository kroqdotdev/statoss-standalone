import type { Metadata } from "next";
import Link from "next/link";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";
import { env } from "@/lib/env";

export const metadata: Metadata = {
  title: "Probers: checking from other places",
  description:
    "Running StatOSS probers in Docker, on Fly.io or on any box with Node, so checks come from more than one network, and how regions and the second look work.",
  alternates: { canonical: "/docs/probers" },
};

export default function ProbersDoc() {
  const base = docsBase();
  const image = env.proberImage;
  return (
    <Doc
      title="Probers"
      lede="This server checks every monitor itself. A prober is a small program somewhere else that runs checks too, so a page shows what visitors in other places see."
      toc={[
        { id: "how", label: "How probers work" },
        { id: "secret", label: "The secret" },
        { id: "docker", label: "In Docker" },
        { id: "fly", label: "On Fly.io" },
        { id: "node", label: "On any box" },
        { id: "regions", label: "Regions and turns" },
        { id: "private", label: "Private networks" },
      ]}
    >
      <section>
        <h2 id="how">How probers work</h2>
        <p>
          A prober asks this server for checks to run, runs them and posts what
          it saw. Nothing listens on the prober, so it works behind NAT and a
          firewall that lets nothing in; it needs outbound HTTPS to{" "}
          <code>{base}</code> and to whatever it checks. It keeps no data of its
          own and can be stopped, moved or replaced at any time.
        </p>
        <p>
          The first time a prober asks for work, it appears under Probers in the
          dashboard, where the server&apos;s admins see when each one was last
          heard from, set the region it counts for and the name visitors see for
          it. Every prober that asks for work takes its turn.
        </p>
      </section>

      <section>
        <h2 id="secret">The secret</h2>
        <p>
          A prober shows the server&apos;s prober secret with every request. It
          is <code>PROBER_SECRET</code> when that is set in the environment, and
          otherwise the one the server made on its first start, kept in{" "}
          <code>secrets.json</code> next to the database. The Probers screen
          shows it, with the commands below filled in.
        </p>
        <p>Every prober is told three things:</p>
        <ul>
          <li>
            <code>STATOSS_URL</code>: this server&apos;s address,{" "}
            <code>{base}</code>.
          </li>
          <li>
            <code>PROBER_SECRET</code>: the secret.
          </li>
          <li>
            <code>PROBER_NAME</code>: what the server files its checks under,
            such as <code>frankfurt</code>. On Fly.io it defaults to the
            machine&apos;s region code. Two probers may share a name; they then
            count as one place.
          </li>
        </ul>
        <p>And may be told more:</p>
        <ul>
          <li>
            <code>PROBER_REGION</code>: the region it counts for, such as{" "}
            <code>Europe</code>, <code>North America</code> or a name of your
            own such as <code>Office</code>. Unset, the server&apos;s region.
          </li>
          <li>
            <code>PROBER_LABEL</code>: what visitors see it called, such as{" "}
            <code>Frankfurt, Germany</code>. Unset, its name, or on Fly.io the
            region&apos;s city.
          </li>
          <li>
            <code>PROBER_CONCURRENCY</code>: how many checks run at once, 16
            unless set.
          </li>
          <li>
            <code>ALLOW_PRIVATE_TARGETS</code> and{" "}
            <code>ALLOW_METADATA_TARGETS</code>: see{" "}
            <a href="#private">private networks</a>.
          </li>
        </ul>
        <p>
          The region and the label can be changed later on the Probers screen.
          The server&apos;s <code>LOCATION_LABELS</code> and{" "}
          <code>LOCATION_REGIONS</code> win over both.
        </p>
      </section>

      <section>
        <h2 id="docker">In Docker</h2>
        <p>
          On any machine with Docker, in the place you want checks to come from:
        </p>
        <pre>
          <code>{`docker run -d --name statoss-prober --restart unless-stopped \\
  -e STATOSS_URL=${base} \\
  -e PROBER_SECRET=<the secret> \\
  -e PROBER_NAME=frankfurt \\
  ${image}`}</code>
        </pre>
      </section>

      <section>
        <h2 id="fly">On Fly.io</h2>
        <p>
          Fly.io runs small machines in many cities, which makes it a quick way
          to check from several continents. A prober needs the smallest machine,
          shared-cpu-1x with 256 MB.
        </p>
        <p>
          With <code>FLY_API_TOKEN</code> set on this server to a token made
          with <code>fly tokens create org</code>, the Probers screen starts a
          prober in a Fly.io region when you click, and stops it again. The
          machines run in the app <code>FLY_PROBER_APP</code> of the
          organization <code>FLY_ORG</code> (<code>personal</code> unless set),
          which the server makes when it is missing; unset, its name is made
          from the prober secret. The server only touches machines it started
          itself.
        </p>
        <p>By hand, with the Fly.io command line:</p>
        <pre>
          <code>{`fly apps create my-statoss-probers
fly machine run ${image} \\
  --app my-statoss-probers --region fra \\
  --vm-size shared-cpu-1x --vm-memory 256 --restart always \\
  --env STATOSS_URL=${base} \\
  --env PROBER_SECRET=<the secret>`}</code>
        </pre>
        <p>
          Run it again with another <code>--region</code>, such as{" "}
          <code>iad</code>, for each place to check from. Each machine files its
          checks under its region code, unless it is given a{" "}
          <code>PROBER_NAME</code>.
        </p>
      </section>

      <section>
        <h2 id="node">On any box</h2>
        <p>
          The prober is a few files under <code>prober/</code> in the
          repository, with Node 22 and nothing else to install. Ping checks use
          the system&apos;s <code>ping</code>.
        </p>
        <pre>
          <code>{`git clone https://github.com/kroqdotdev/statoss-standalone
cd statoss-standalone/prober
STATOSS_URL=${base} PROBER_SECRET=<the secret> PROBER_NAME=office node prober.mjs`}</code>
        </pre>
        <p>
          <code>prober/statoss-prober.service</code> is a systemd unit that
          keeps it running and starts it with the machine.
        </p>
      </section>

      <section>
        <h2 id="regions">Regions and turns</h2>
        <p>
          Every prober counts for a region, such as Europe or North America;
          this server counts for <code>HOME_REGION</code>, Europe unless set.
          Each region checks every monitor, and the probers in a region take
          turns, so two probers in Europe each run about half of its checks. A
          page chooses which regions count toward its response times and uptime,
          under its Settings.
        </p>
        <p>
          Before a failure counts, it is checked again: from another prober in
          the same region when there is one, so one network&apos;s trouble is
          not taken for an outage (the{" "}
          <Link href="/docs/settings#checks" className="link">
            Recheck failures
          </Link>{" "}
          setting). A place alone in its region fetches the{" "}
          <Link href="/docs/settings#checks" className="link">
            control addresses
          </Link>{" "}
          instead, and a failure it cannot confirm is not recorded.
        </p>
        <p>
          Probers named in <code>PROBER_SPARES</code> only stand in: they take
          work when their region has no other prober that answers.
        </p>
        <p>
          When a prober stops asking for work, its region goes on with the
          others, and a region left with none is shown as quiet on the pages
          that count it.
        </p>
      </section>

      <section>
        <h2 id="private">Private networks</h2>
        <p>
          Whether this server&apos;s checks may reach loopback, private and
          link-local addresses follows <code>ALLOW_PRIVATE_TARGETS</code>. Set
          to <code>1</code>, they are always allowed; set to <code>0</code>,
          always refused. Left unset, they are allowed while sign-up is by
          invitation only and refused while anyone can sign up, so strangers
          cannot point checks at your network.
        </p>
        <p>
          A prober with its own <code>ALLOW_PRIVATE_TARGETS</code> set to{" "}
          <code>1</code> or <code>0</code> does that. Unset, it does what this
          server does, and refuses them until the server has answered it once. A
          cloud&apos;s metadata address (169.254.169.254) is refused unless{" "}
          <code>ALLOW_METADATA_TARGETS=1</code>. A prober inside an office or a
          data center watches what is not on the internet at all.
        </p>
      </section>
    </Doc>
  );
}
