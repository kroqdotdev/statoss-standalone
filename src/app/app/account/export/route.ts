import { getSession } from "@/lib/session";
import { accountExport } from "@/lib/account-export";

export const dynamic = "force-dynamic";

/** The signed-in person's account as one JSON file (src/lib/account-export.ts). */
export async function GET(): Promise<Response> {
  const session = await getSession();
  if (!session) return new Response("Sign in first", { status: 401 });
  return accountExport(session.user);
}
