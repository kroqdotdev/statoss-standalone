import type { Metadata } from "next";
import { ReleasesScreen } from "./screen";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Releases" };

/** Releases of every project. */
export default async function ReleasesPage(props: PageProps<"/app/releases">) {
  return <ReleasesScreen params={await props.searchParams} />;
}
