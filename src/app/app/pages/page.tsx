import { redirect } from "next/navigation";

/** The list of status pages is now the list of projects, which hold them. */
export default function PagesIndex() {
  redirect("/app/projects");
}
