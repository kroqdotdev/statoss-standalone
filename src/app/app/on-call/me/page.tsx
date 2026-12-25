import { redirect } from "next/navigation";

/** "Your notifications" is Settings, Paging now; old links still land there. */
export default function YourNotifications() {
  redirect("/app/account/paging");
}
