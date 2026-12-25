import type { Metadata } from "next";
import { LogsScreen } from "./screen";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Logs" };

/** Logs of every project. */
export default async function LogsPage(props: PageProps<"/app/logs">) {
  return <LogsScreen params={await props.searchParams} />;
}
