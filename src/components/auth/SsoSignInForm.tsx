"use client";

import { useState, type FormEvent } from "react";
import { signIn } from "@/lib/auth-client";

/** A work address, then off to the team's identity provider. */
export function SsoSignInForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "");
    setBusy(true);
    setError(null);
    const { error } = await signIn.sso({
      email,
      callbackURL: "/app",
      errorCallbackURL: "/login/sso",
    });
    if (error) {
      setError(
        error.status === 429
          ? "Too many requests. Wait a moment and try again."
          : "There is no single sign-on for that address.",
      );
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <label className="block">
        <span className="label">Work email</span>
        <input
          name="email"
          type="email"
          required
          autoComplete="email"
          className="field"
        />
      </label>
      {error && (
        <p role="alert" className="text-fail text-[14px]">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy}
        className="btn-primary btn-lg w-full"
      >
        Continue
      </button>
    </form>
  );
}
