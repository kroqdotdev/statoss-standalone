import type { Metadata } from "next";
import { IssuesScreen } from "./screen";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Issues" };

/** Issues of every project. */
export default async function IssuesPage(props: PageProps<"/app/issues">) {
  return <IssuesScreen params={await props.searchParams} />;
}
