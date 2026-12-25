import { z } from "zod";
import { authorizeProber, submitResults } from "@/lib/prober";

export const dynamic = "force-dynamic";

const phaseMs = z.number().int().nonnegative().nullable();

const resultSchema = z.object({
  id: z.string(),
  outcome: z.object({
    ok: z.boolean(),
    statusCode: z.number().int().nullable(),
    latencyMs: z.number().int().nonnegative(),
    error: z.string().nullable(),
    // Certificate and domain checks; a prober from before it was sent leaves it out.
    expiresAt: z.number().int().nullable().optional(),
    // Where the time went, and the address reached; older probers send neither.
    timing: z
      .object({
        dnsMs: phaseMs,
        connectMs: phaseMs,
        tlsMs: phaseMs,
        firstByteMs: phaseMs,
      })
      .nullable()
      .optional(),
    address: z.string().max(64).nullable().optional(),
  }),
});

const bodySchema = z.object({ results: z.array(z.unknown()) });

/**
 * The second location posts what it saw. A result that does not read is
 * dropped on its own: the others in the same post still count, and the
 * check it was for is run on this box once its time is up.
 */
export async function POST(request: Request) {
  if (!authorizeProber(request))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return Response.json({ error: "bad body" }, { status: 400 });
  const results: Array<z.infer<typeof resultSchema>> = [];
  let dropped = 0;
  for (const raw of parsed.data.results) {
    const one = resultSchema.safeParse(raw);
    if (one.success) results.push(one.data);
    else dropped++;
  }
  const name = new URL(request.url).searchParams.get("name");
  if (dropped > 0)
    console.warn(
      `[prober] ${dropped} result${dropped === 1 ? "" : "s"} from ${name ?? "a prober"} did not read`,
    );
  return Response.json({
    accepted: submitResults(results, name),
    dropped,
  });
}
