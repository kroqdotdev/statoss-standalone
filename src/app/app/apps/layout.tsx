import { requireTeam } from "@/lib/session";

export default async function AppsLayout({
  children,
}: LayoutProps<"/app/apps">) {
  await requireTeam();
  return <>{children}</>;
}
