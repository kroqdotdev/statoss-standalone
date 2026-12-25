import type { Metadata } from "next";
import { ExploreScreen } from "./screen";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Events" };

/** Events of every project. */
export default async function ExplorePage(props: PageProps<"/app/explore">) {
  return <ExploreScreen params={await props.searchParams} />;
}
