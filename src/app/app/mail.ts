import type { MailState } from "@/components/app/MailOff";
import { isAdmin } from "@/lib/admin";
import { env } from "@/lib/env";

/** Whether this server sends mail, as the forms with email choices take it. */
export function mailState(person: { email: string }): MailState {
  return { on: env.smtp !== undefined, admin: isAdmin(person) };
}
