import { getDrizzle } from "@/db";
import { acknowledgeFromPushover } from "@/lib/alert-acts";

export const dynamic = "force-dynamic";

/**
 * Pushover's callback for an emergency notice: someone acknowledged it on
 * their phone, so the alert is acknowledged here too. Pushover only needs
 * a 200; the token in the path says which alert, and only we sign them.
 */
export async function POST(
  request: Request,
  props: RouteContext<"/api/alerts/pushover/[token]">,
): Promise<Response> {
  const { token } = await props.params;
  const form = await request.formData().catch(() => null);
  acknowledgeFromPushover(
    getDrizzle(),
    token,
    { acknowledged: form ? (form.get("acknowledged") as string | null) : null },
    Date.now(),
  );
  return new Response("ok", {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
}
