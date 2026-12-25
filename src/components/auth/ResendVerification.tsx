"use client";

import { useState } from "react";
import { CheckWait, HumanCheck } from "@/components/HumanCheck";
import { authClient } from "@/lib/auth-client";
import { oauthParam } from "@/lib/oauth-return";

export function ResendVerification({
  email,
  humanCheck = null,
  oauth = null,
}: {
  email: string;
  /** The Turnstile frame, when the server checks for a person. */
  humanCheck?: string | null;
  /** An app's consent page (src/lib/oauth-return.ts) the new link lands on. */
  oauth?: string | null;
}) {
  const [state, setState] = useState<"idle" | "busy" | "sent" | "failed">(
    "idle",
  );
  const [token, setToken] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [round, setRound] = useState(0);
  return (
    <div className="mt-8 flex flex-wrap items-center gap-4">
      <button
        type="button"
        disabled={
          state === "busy" ||
          state === "sent" ||
          (humanCheck !== null && !token)
        }
        className="btn-secondary"
        onClick={async () => {
          setState("busy");
          const { error } = await authClient.sendVerificationEmail({
            email,
            callbackURL: `/login?notice=verified${oauth ? `&${oauthParam(oauth)}` : ""}`,
            fetchOptions: token
              ? { headers: { "x-captcha-response": token } }
              : undefined,
          });
          setToken(null);
          setRound((r) => r + 1);
          setAsked(false);
          setState(error ? "failed" : "sent");
        }}
      >
        Send the link again
      </button>
      {state === "sent" && (
        <p role="status" className="text-[14px]">
          Sent.
        </p>
      )}
      {state !== "sent" && (
        <HumanCheck
          key={round}
          frame={humanCheck}
          onToken={setToken}
          onShown={setAsked}
        />
      )}
      {(state === "idle" || state === "failed") &&
        humanCheck !== null &&
        !token && <CheckWait shown={asked} />}
      {state === "failed" && (
        <p role="alert" className="text-fail text-[14px]">
          Sending failed. Wait a minute before asking again.
        </p>
      )}
    </div>
  );
}
