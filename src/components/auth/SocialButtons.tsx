"use client";

import { useState } from "react";
import { signIn } from "@/lib/auth-client";
import { oauthParam } from "@/lib/oauth-return";

export interface Providers {
  google: boolean;
  github: boolean;
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.57c2.08-1.92 3.27-4.74 3.27-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.76c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.11A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.11V7.05H2.18A11 11 0 0 0 1 12c0 1.77.43 3.45 1.18 4.95l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.05l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38Z"
      />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg viewBox="0 0 16 16" className="size-4 fill-current" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/** Google and GitHub buttons, or nothing when neither is configured. */
export function SocialButtons({
  providers,
  verb,
  next = null,
  oauth = null,
}: {
  providers: Providers;
  verb: "Log in" | "Sign up";
  /** Where to land instead, such as an invitation. */
  next?: string | null;
  /** An app's consent page (src/lib/oauth-return.ts): where to land, and where a refused sign-in comes back to. */
  oauth?: string | null;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!providers.google && !providers.github) return null;

  const start = async (provider: "google" | "github") => {
    setBusy(provider);
    setError(null);
    const landing = next ?? oauth ?? "/app";
    const { error } = await signIn.social({
      provider,
      callbackURL: landing,
      // A refused or abandoned sign-in comes back with a message, not to the front page in silence.
      errorCallbackURL: oauth
        ? `/login?error=social&${oauthParam(oauth)}`
        : "/login?error=social",
    });
    if (error) {
      setError(
        `${provider === "google" ? "Google" : "GitHub"} did not respond. Give it a moment and click again.`,
      );
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2">
      {providers.google && (
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => start("google")}
          className="btn-secondary w-full"
        >
          <GoogleMark />
          {verb} with Google
        </button>
      )}
      {providers.github && (
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => start("github")}
          className="btn-secondary w-full"
        >
          <GitHubMark />
          {verb} with GitHub
        </button>
      )}
      {error && (
        <p role="alert" className="text-fail text-[14px]">
          {error}
        </p>
      )}
      <div className="text-muted flex items-center gap-3 py-2 text-[13px]">
        <span className="bg-rule h-px flex-1" />
        or with email
        <span className="bg-rule h-px flex-1" />
      </div>
    </div>
  );
}
