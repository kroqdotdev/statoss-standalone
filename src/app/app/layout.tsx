import { cookies } from "next/headers";
import { AppShell } from "@/components/app/shell/AppShell";
import { KnownPlaces } from "@/components/app/KnownPlaces";
import { PulseBand } from "@/components/app/shell/PulseBand";
import { SCOPE_COOKIE } from "@/lib/app-areas";
import { getDrizzle } from "@/db";
import { isAdmin } from "@/lib/admin";
import { requireTeam } from "@/lib/session";
import { onCallOn } from "@/lib/on-call";
import { placesSnapshot } from "@/lib/regions";
import { setting } from "@/lib/settings";
import { shellFor } from "@/lib/shell";
import { teamsOf } from "@/lib/teams";

export default async function AppLayout({ children }: LayoutProps<"/app">) {
  const { session, team } = await requireTeam();
  const teams = teamsOf(getDrizzle(), session.user.id);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const shell = shellFor(team.id);
  const unacknowledged = shell.pulse.unacknowledged ?? 0;
  // The scope the sidebar showed last, so the first paint shows it again.
  // It picks shortcuts only: no screen reads its data by it.
  const scope = (await cookies()).get(SCOPE_COOKIE)?.value ?? null;
  return (
    <AppShell
      band={<PulseBand pulse={shell.pulse} now={now} />}
      teams={teams}
      activeTeam={team.id}
      teamName={teams.find((t) => t.id === team.id)?.name ?? "Your team"}
      userName={session.user.name || session.user.email}
      userEmail={session.user.email}
      appName={setting("appName")}
      admin={isAdmin(session.user)}
      onCall={onCallOn()}
      projects={shell.projects}
      scope={scope}
      counts={{
        now: shell.pulse.down.length + unacknowledged,
        oncall: unacknowledged,
      }}
    >
      <main id="content" tabIndex={-1} className="min-w-0 flex-1 outline-none">
        <div className="mx-auto w-full max-w-[72rem] px-4 py-8 sm:px-8 sm:py-9">
          <KnownPlaces known={placesSnapshot()}>{children}</KnownPlaces>
        </div>
      </main>
    </AppShell>
  );
}
