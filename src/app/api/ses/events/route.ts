import { getDrizzle } from "@/db";
import { env } from "@/lib/env";
import { handleSnsPost } from "@/lib/ses-events";

/** SNS posts one notice at a time; anything this large is not one. */
const MAX_BODY = 256 * 1024;

/**
 * Amazon SES's reports on sent mail, posted by Amazon SNS: delivered,
 * delayed, bounced, marked as spam. See src/lib/ses-events.ts.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await request.text();
  if (body.length > MAX_BODY) return new Response(null, { status: 413 });
  const { status, note } = await handleSnsPost(body, {
    db: getDrizzle(),
    fetch,
    now: Date.now(),
    topics: env.sesEventTopics,
  });
  if (status === 200) console.log(`[ses] ${note}`);
  else console.warn(`[ses] ${status}: ${note}`);
  return new Response(null, { status });
}
