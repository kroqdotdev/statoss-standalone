import { notFound } from "next/navigation";
import { onCallOn } from "@/lib/on-call";
import { requireTeam } from "@/lib/session";

/** Each page draws its own header: the lists share one (header.tsx), details have a trail. */
export default async function OnCallLayout({
  children,
}: LayoutProps<"/app/on-call">) {
  await requireTeam();
  if (!onCallOn()) notFound();
  return <>{children}</>;
}
