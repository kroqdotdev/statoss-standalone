"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

export function ResetPasswordForm({ token }: { token: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const newPassword = String(new FormData(e.currentTarget).get("password"));
    setBusy(true);
    setError(null);
    const { error } = await authClient.resetPassword({ newPassword, token });
    if (error) {
      setError(
        error.code === "INVALID_TOKEN"
          ? "This link has expired or was used already. Ask for a new one."
          : (error.message ??
              "The password was not saved. Reload the page and enter it again."),
      );
      setBusy(false);
      return;
    }
    router.push("/login?notice=reset");
  };

  return (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <label className="block">
        <span className="label">New password</span>
        <input
          name="password"
          type="password"
          required
          minLength={10}
          autoComplete="new-password"
          className="field"
        />
        <span className="text-muted mt-1.5 block text-[13px]">
          At least 10 characters.
        </span>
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
        Save new password
      </button>
    </form>
  );
}
