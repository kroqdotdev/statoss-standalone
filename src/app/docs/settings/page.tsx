import type { Metadata } from "next";
import Link from "next/link";
import { docsBase } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";
import {
  SETTING_GROUPS,
  SETTINGS,
  type SettingGroup,
  type SettingKey,
} from "@/lib/settings";

/** The repository, where the example files are. */
const REPO = "https://github.com/kroqdotdev/statoss-standalone";

export const metadata: Metadata = {
  title: "Configuration and settings",
  description:
    "How a StatOSS server is set up: environment variables, config.yaml and Server settings, every setting with its default, and where a value comes from.",
  alternates: { canonical: "/docs/settings" },
};

/** A setting's default as it would be written. */
function shownDefault(key: SettingKey): string {
  const value: unknown = SETTINGS[key].default;
  if (Array.isArray(value)) return value.length ? value.join(", ") : "empty";
  if (typeof value === "number") return value.toLocaleString("en-US");
  if (value === "") return "empty";
  return String(value);
}

/** What a setting takes, when it is not plain from the default. */
function shownRange(key: SettingKey): string | null {
  const def = SETTINGS[key];
  if (def.type === "int")
    return `${def.min.toLocaleString("en-US")} to ${def.max.toLocaleString("en-US")}`;
  if (def.type === "choice") return def.choices.join(" or ");
  if (def.type === "bool") return "true or false";
  if (def.type === "list") return "a list";
  return null;
}

/** An anchor for a group: "Alerts and incidents" is #alerts-and-incidents. */
function groupId(group: SettingGroup): string {
  return group.toLowerCase().replace(/[^a-z]+/g, "-");
}

function SettingsTable({ group }: { group: SettingGroup }) {
  const keys = (Object.keys(SETTINGS) as SettingKey[]).filter(
    (key) => SETTINGS[key].group === group,
  );
  return (
    <div className="overflow-x-auto">
      <table className="min-w-[34rem]">
        <thead>
          <tr>
            <th>Setting</th>
            <th>Default</th>
            <th>What it does</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const def = SETTINGS[key];
            const range = shownRange(key);
            return (
              <tr key={key} id={`setting-${key}`}>
                <td>
                  {def.label}
                  <br />
                  <code>{key}</code>
                  <br />
                  <code>{def.env}</code>
                </td>
                <td className="wrap-anywhere">{shownDefault(key)}</td>
                <td>
                  {def.help}
                  {range && <> Takes {range}.</>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * What only the environment sets: the server's address, its secrets and
 * the services it talks to. Kept to what env.ts and boot-secrets.ts read.
 */
const ENVIRONMENT: Array<{ name: string; what: string }> = [
  {
    name: "APP_URL",
    what: "Optional. The address people reach this server at, such as https://status.example.com. Set, it fixes the Address setting. Unset, the address is learned from the first sign-up, or from the next sign-in of the server's owner (the first account) in a browser, and can be changed under Server; until then no password reset or verification email is sent, since its link would have to trust the request's Host header, and the log says so. While it is unset the app answers on every host that is not one of its pages'. NEXT_PUBLIC_APP_URL and BETTER_AUTH_URL are still read.",
  },
  {
    name: "DB_PATH",
    what: "Where the SQLite database is kept. The image uses /data/statoss.db.",
  },
  {
    name: "CONFIG_PATH",
    what: "Where config.yaml is read from. Default ./config.yaml; the image uses /data/config.yaml.",
  },
  {
    name: "BETTER_AUTH_SECRET, SECRETS_KEY, PROBER_SECRET",
    what: "The server's secrets: sessions, the key that seals what teams store (monitor headers, alert destinations), and what probers show. Each one not set is made on the first start and kept in secrets.json next to the database.",
  },
  {
    name: "SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS",
    what: "Outgoing mail. Port 465 uses TLS from the start, others STARTTLS; SMTP_TLS=0 for a mail server on the same network without TLS. Without SMTP_HOST nothing is mailed: sign-ups are not confirmed by email and invitations show a link to copy.",
  },
  {
    name: "MAIL_FROM",
    what: "The address mail is sent from. Set it to one your mail server may send as.",
  },
  {
    name: "SUBSCRIBER_SMTP_HOST and the rest",
    what: "A second mail account for subscribers, so a large incident cannot hold up the team's own alerts. Unset, SMTP_HOST carries both.",
  },
  {
    name: "ADMIN_EMAILS",
    what: "Comma-separated addresses of the people who run the server: they see Server settings and Probers. Unset, it is whoever made the first account. Without a mail server, such an address gets its account only with admin create on the server.",
  },
  {
    name: "ROOT_DOMAIN",
    what: "When set, every page is also served at <address>.<ROOT_DOMAIN>.",
  },
  {
    name: "HOME_REGION, HOME_LABEL",
    what: "The region this server checks from, Europe unless set, and what visitors see it called among the check locations.",
  },
  {
    name: "CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD",
    what: "Where error events and logs are kept. Unset, the Errors and Logs screens say how to turn them on.",
  },
  {
    name: "INTAKE_URL",
    what: "Where apps send errors and logs, when that is not this server's own address.",
  },
  {
    name: "GOOGLE_CLIENT_ID, GITHUB_CLIENT_ID and their secrets",
    what: "Sign-in with Google or GitHub. Leave a pair empty to hide that button.",
  },
  {
    name: "SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET",
    what: "The Slack app behind Add to Slack, and the Acknowledge and Resolve buttons in alerts.",
  },
  {
    name: "DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET",
    what: "The Discord app behind Add to Discord. Pasted webhooks work without it.",
  },
  {
    name: "TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY",
    what: "Cloudflare Turnstile on the forms that send mail to an address someone types. Unset, no check.",
  },
  {
    name: "OPENROUTER_API_KEY, DRAFT_MODEL",
    what: "Drafted incident updates and post-mortems. Unset, the button is hidden.",
  },
  {
    name: "ALLOW_PRIVATE_TARGETS",
    what: "Whether checks and webhooks may reach loopback and private addresses. 1 always allows them and 0 always refuses them. Unset, they are allowed while sign-up is by invitation only and refused while anyone can sign up. A prober has its own; see Probers.",
  },
  {
    name: "TRUSTED_PROXIES",
    what: "Proxies further out than the one in front of StatOSS, as addresses or ranges, so visitors' addresses are read correctly.",
  },
  {
    name: "TRUST_PROXY",
    what: "1 believes the visitor's address a proxy in front writes in X-Forwarded-For, 0 does not. Unset, it is believed when the server's address starts with https://, since something in front then ends TLS. Pages limited to a network and the addresses in the audit log depend on it. A port open to the network beside the proxy lets visitors write the header themselves.",
  },
  {
    name: "READ_ONLY",
    what: "1 for a copy that only shows status pages: no checks, no sign-in, no dashboard, no writes.",
  },
  {
    name: "ALLOW_METADATA_TARGETS",
    what: "1 lets checks reach the address where a cloud serves a machine's own credentials (169.254.169.254). Refused unless set.",
  },
  {
    name: "LOCATION_LABELS, LOCATION_REGIONS",
    what: "Names and regions of probers by their PROBER_NAME, as name=value pairs separated by commas. They win over what a prober and the Probers screen say.",
  },
  {
    name: "PROBER_PRIORITY, PROBER_SPARES",
    what: "Probers asked first, and probers that only stand in when a region is short of one, by name.",
  },
  {
    name: "PROBER_NAME, CHECKS_VIA_PROBER",
    what: "A prober on this same box, by name. It is never asked for a second look. With CHECKS_VIA_PROBER=1 it runs this server's own checks.",
  },
  {
    name: "FLY_API_TOKEN, FLY_ORG, FLY_PROBER_APP, PROBER_IMAGE",
    what: "Starting probers on Fly.io from the dashboard. See Probers.",
  },
];

export default function SettingsDoc() {
  const base = docsBase();
  return (
    <Doc
      title="Configuration"
      lede="A StatOSS server is set in three places: the environment, config.yaml, and Server settings in the dashboard."
      toc={[
        { id: "where", label: "Where a value comes from" },
        { id: "environment", label: "The environment" },
        { id: "file", label: "config.yaml" },
        ...SETTING_GROUPS.map((group) => ({
          id: groupId(group),
          label: group,
        })),
      ]}
    >
      <section>
        <h2 id="where">Where a value comes from</h2>
        <p>
          The server&apos;s address, its secrets and the services it talks to
          are read from the environment alone. Everything else is a setting, and
          a setting takes its value from the first of these that has one:
        </p>
        <ol>
          <li>the environment variable named in the tables below;</li>
          <li>
            <code>settings:</code> in config.yaml;
          </li>
          <li>
            Server settings in the dashboard, at{" "}
            <Link href="/app/server" className="link">
              {base}/app/server
            </Link>
            , which the server&apos;s admins see;
          </li>
          <li>the default.</li>
        </ol>
        <p>
          Server settings shows each setting with where its value comes from,
          and changes those that neither the environment nor the file decides. A
          value that does not fit is passed over with a warning in the log, and
          the next place is used.
        </p>
      </section>

      <section>
        <h2 id="environment">The environment</h2>
        <p>
          Pass these to the container, in Docker Compose&apos;s{" "}
          <code>environment</code> list or an <code>.env</code> file. A change
          takes effect when the container starts again: with Compose,{" "}
          <code>docker compose up -d</code>.
        </p>
        <div className="overflow-x-auto">
          <table className="min-w-[34rem]">
            <thead>
              <tr>
                <th>Variable</th>
                <th>What it does</th>
              </tr>
            </thead>
            <tbody>
              {ENVIRONMENT.map((row) => (
                <tr key={row.name}>
                  <td>
                    <code>{row.name}</code>
                  </td>
                  <td>{row.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 id="file">config.yaml</h2>
        <p>
          The file is optional. Its <code>settings:</code> section takes the
          names in the tables below, and is read again when the file changes:
        </p>
        <pre>
          <code>{`settings:
  appName: Northwind status
  homePage: northwind
  signup: invite
  checkIntervalSeconds: 30
  retentionDays: 60`}</code>
        </pre>
        <p>
          A name the server does not know is warned about at start, so a typo is
          not silent. The same file can also describe the admin account, pages,
          monitors, alert destinations and maintenance, and a file from a
          StatOSS configured by YAML alone (0.5 and older) is read as it was.{" "}
          <a href={`${REPO}/blob/main/config.example.yaml`} className="link">
            config.example.yaml
          </a>{" "}
          in the repository has every key with a comment. Incidents can be files
          too, in a folder called <code>incidents</code> next to config.yaml;{" "}
          <a href={`${REPO}/tree/main/incidents.example`} className="link">
            incidents.example
          </a>{" "}
          has examples.
        </p>
      </section>

      {SETTING_GROUPS.map((group) => (
        <section key={group}>
          <h2 id={groupId(group)}>{group}</h2>
          <SettingsTable group={group} />
        </section>
      ))}
    </Doc>
  );
}
