import { env } from "./env";

/**
 * One chat completion from OpenRouter, for the incident drafts and the
 * support drafts. What went wrong comes back as a kind, so each caller
 * says it in its own words.
 */

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export type Completion =
  | { ok: true; content: string }
  | {
      ok: false;
      /** unreachable: no answer in time. busy: 429. refused: the key or its credit. failed: anything else. */
      why: "unreachable" | "busy" | "refused" | "failed";
      detail: string;
    };

export async function complete(
  apiKey: string,
  body: Record<string, unknown>,
  opts: { timeoutMs: number; fetchFn?: typeof fetch },
): Promise<Completion> {
  let res: Response;
  try {
    res = await (opts.fetchFn ?? fetch)(OPENROUTER_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "http-referer": env.appUrl,
        "x-title": "StatOSS",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    return { ok: false, why: "unreachable", detail: String(err) };
  }
  if (res.status === 429) return { ok: false, why: "busy", detail: "429" };
  if (res.status === 401 || res.status === 402 || res.status === 403)
    return { ok: false, why: "refused", detail: String(res.status) };
  const answer = (await res.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: string | null } }>;
    error?: { message?: string };
  } | null;
  if (!res.ok || answer?.error)
    return {
      ok: false,
      why: "failed",
      detail: `${res.status}: ${answer?.error?.message ?? "no body"}`,
    };
  return { ok: true, content: answer?.choices?.[0]?.message?.content ?? "" };
}
