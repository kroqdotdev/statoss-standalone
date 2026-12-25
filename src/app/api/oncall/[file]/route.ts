import { getDrizzle } from "@/db";
import { feedFor } from "@/lib/oncall-calendar";

export const dynamic = "force-dynamic";

/** A person's on-call shifts for their calendar app; the address is the secret. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/oncall/[file]">,
) {
  const { file } = await ctx.params;
  const body = feedFor(getDrizzle(), file, Date.now());
  if (body === undefined)
    return new Response("Not found", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  return new Response(body, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "cache-control": "private, max-age=900",
    },
  });
}
