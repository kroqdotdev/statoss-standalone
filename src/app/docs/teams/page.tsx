import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { setting } from "@/lib/settings";
import { INVITATION_DAYS } from "@/lib/teams";

export const metadata: Metadata = {
  title: "Teams, roles and the audit log",
  description:
    "Inviting people to a StatOSS team, their roles, who may sign up, the audit log, two-factor sign-in, and switching between teams.",
  alternates: { canonical: "/docs/teams" },
};

export default function TeamsDoc() {
  return (
    <Doc
      title="Teams"
      lede="More than one person on the same pages, monitors and incidents."
      toc={[
        { id: "team", label: "Your team" },
        { id: "inviting", label: "Inviting" },
        { id: "roles", label: "Roles" },
        { id: "sign-up", label: "Who may sign up" },
        { id: "switching", label: "Several teams" },
        { id: "two-factor", label: "Two-factor sign-in" },
        { id: "leaving", label: "Leaving and removing" },
      ]}
    >
      <section>
        <h2 id="team">Your team</h2>
        <p>
          Every account is a team with the account as its owner. Its status
          pages, alert destinations and API keys belong to the team, and others
          can join it. Settings, Members lists who is on it.
        </p>
      </section>

      <section>
        <h2 id="inviting">Inviting</h2>
        <p>
          The owner and admins invite by email address, as an admin or a member.
          The invitation works for {INVITATION_DAYS} days. The person opens the
          link, logs in or creates an account with that address, and joins. A
          team holds up to {setting("maxTeam").toLocaleString("en-US")} people
          on this server. Without mail set up, the dashboard shows the
          invitation&apos;s link to copy and send yourself.
        </p>
        <p>
          The API and the MCP server do the same: invite, cancel an invitation,
          change a role and remove a person, with a key made by the owner or an
          admin. See{" "}
          <Link href="/docs/api#setting-up" className="link">
            Setting up a team
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="roles">Roles</h2>
        <ul>
          <li>
            The owner is the account: naming the team and deleting it with the
            account.
          </li>
          <li>
            Admins also invite and remove people, make API keys and delete
            status pages. They and the owner read the team&apos;s audit log
            under Settings, Audit log: who changed what, when and from which
            address, kept {setting("recordDays")} days on this server.
          </li>
          <li>
            Members run pages, monitors, incidents and alerts. An update a
            person posts in the dashboard shows their name there; the public
            page does not name anyone.
          </li>
        </ul>
        <p>
          Each person is a box on a page&apos;s Settings, Notifications, off
          until someone ticks it. See{" "}
          <Link href="/docs/alerts" className="link">
            Alerts
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="sign-up">Who may sign up</h2>
        <p>
          The first account made on a server always works, and its owner runs
          the server: they see Server settings and Probers in the dashboard,
          unless <code>ADMIN_EMAILS</code> names others. After that, the{" "}
          <Link href="/docs/settings#general" className="link">
            Sign-up
          </Link>{" "}
          setting decides: <code>invite</code>, the default, lets in only
          addresses a team has invited, and <code>open</code> lets anyone who
          can reach the server make an account and a team of their own. An
          invited person signs up from the invitation&apos;s link, not from the
          sign-up form alone.
        </p>
        <p>
          With mail set up, a new account confirms its address by email first.
          Without it, nothing is mailed and the address is taken as given, so an
          address in <code>ADMIN_EMAILS</code> cannot sign up in the browser,
          invited or not: only <code>admin create</code> on the server makes its
          account.
        </p>
        <p>
          The server&apos;s only admin cannot delete their account. Make another
          account an admin first, with <code>ADMIN_EMAILS</code> or{" "}
          <code>admin make-admin</code>.
        </p>
      </section>

      <section>
        <h2 id="switching">Several teams</h2>
        <p>
          Someone on more than one team picks the one to work in with Switch
          team, beside the team&apos;s name at the top of the sidebar. Their own
          team is always there.
        </p>
      </section>

      <section>
        <h2 id="two-factor">Two-factor sign-in</h2>
        <p>
          Anyone can set up an authenticator app under Settings, Security. The
          code is then asked for after the password and after Google or GitHub,
          unless the browser was trusted in the last 30 days. Owners and admins
          can require it for the team: people without it work only in their own
          team until they set it up. API keys are not affected.
        </p>
      </section>

      <section>
        <h2 id="leaving">Leaving and removing</h2>
        <p>
          A member leaves from Settings, Members; the owner and admins remove
          people there. Either way the person&apos;s boxes on the team&apos;s
          alerts go, and the API keys they made for the team stop working.
        </p>
      </section>
    </Doc>
  );
}
