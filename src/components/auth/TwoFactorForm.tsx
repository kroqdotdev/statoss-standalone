"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { twoFactor } from "@/lib/auth-client";

const ERRORS: Record<string, string> = {
  INVALID_CODE: "That code is not right.",
  INVALID_BACKUP_CODE: "That backup code is not right, or was used.",
  INVALID_TWO_FACTOR_COOKIE: "This sign-in has expired. Log in again.",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "Too many tries. Log in again.",
  ACCOUNT_TEMPORARILY_LOCKED: "Too many wrong codes. Try again in 15 minutes.",
};

/** The code from the authenticator app, or a backup code, after the sign-in. */
export function TwoFactorForm({ next }: { next: string }) {
  const router = useRouter();
  const [backup, setBackup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const code = String(form.get("code") ?? "").trim();
    const trustDevice = form.get("trust") === "on";
    setBusy(true);
    setError(null);
    const { error } = backup
      ? await twoFactor.verifyBackupCode({ code, trustDevice })
      : await twoFactor.verifyTotp({ code, trustDevice });
    if (!error) {
      router.push(next);
      router.refresh();
      return;
    }
    const known = error.code ? ERRORS[error.code] : undefined;
    setExpired(
      error.code === "INVALID_TWO_FACTOR_COOKIE" ||
        error.code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
    );
    setError(known ?? "That did not work. Try again.");
    setBusy(false);
  };

  return (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <label className="block">
        <span className="label">
          {backup ? "Backup code" : "Code from the authenticator app"}
        </span>
        <input
          key={backup ? "backup" : "app"}
          name="code"
          required
          autoFocus
          autoComplete="one-time-code"
          {...(backup
            ? { maxLength: 20 }
            : {
                inputMode: "numeric" as const,
                pattern: "[0-9]{6}",
                maxLength: 6,
              })}
          className="field font-mono tracking-widest"
        />
      </label>
      <label className="flex items-center gap-3 text-[14px]">
        <input type="checkbox" name="trust" />
        Trust this browser for 30 days
      </label>
      {error && (
        <p role="alert" className="text-fail text-[14px]">
          {error}{" "}
          {expired && (
            <Link href="/login" className="link">
              Log in
            </Link>
          )}
        </p>
      )}
      <button
        type="submit"
        disabled={busy}
        className="btn-primary btn-lg w-full"
      >
        Continue
      </button>
      <button
        type="button"
        onClick={() => {
          setBackup(!backup);
          setError(null);
        }}
        className="link text-[14px]"
      >
        {backup ? "Use the app instead" : "Use a backup code"}
      </button>
    </form>
  );
}
