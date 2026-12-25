import { SettingsFrame } from "@/components/app/SettingsFrame";
import { settingsGroups } from "@/lib/app-nav";
import { requireTeam } from "@/lib/session";

export default async function AccountLayout({
  children,
}: LayoutProps<"/app/account">) {
  const { team } = await requireTeam();
  return (
    <SettingsFrame groups={settingsGroups(team)}>
      {/* A settings form's column. */}
      <div className="max-w-[40rem]">{children}</div>
    </SettingsFrame>
  );
}
