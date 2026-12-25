"use client";

import { useState, type FormEvent } from "react";
import { CheckWait, HumanCheck } from "@/components/HumanCheck";
import { authClient } from "@/lib/auth-client";

export function ForgotPasswordForm({
  humanCheck = null,
}: {
  /** The Turnstile frame, when the server checks for a person. */
  humanCheck?: string | null;
}) {
  const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [round, setRound] = useState(0);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email"));
    setState("busy");
    setError(null);
    const { error } = await authClient.requestPasswordReset({
      email,
      redirectTo: "/reset-password",
      fetchOptions: token
        ? { headers: { "x-captcha-response": token } }
        : undefined,
    });
    if (error) {
      setToken(null);
      setRound((r) => r + 1);
      setAsked(false);
      setError(
        error.message ??
          "The reset email was not sent. Check the address for typos.",
      );
      setState("idle");
      return;
    }
    setState("sent");
  };

  if (state === "sent") {
    return (
      <p role="status" className="text-muted mt-6 text-[15px] leading-relaxed">
        If there is an account with that email, a reset link is on its way. The
        link works for one hour.
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <label className="block">
        <span className="label">Email</span>
        <input
          name="email"
          type="email"
          required
          autoComplete="email"
          className="field"
        />
      </label>
      <HumanCheck
        key={round}
        frame={humanCheck}
        onToken={setToken}
        onShown={setAsked}
      />
      {error && (
        <p role="alert" className="text-fail text-[14px]">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={state === "busy" || (humanCheck !== null && !token)}
        className="btn-primary btn-lg w-full"
      >
        Send reset link
      </button>
      {humanCheck !== null && !token && <CheckWait shown={asked} />}
    </form>
  );
}
