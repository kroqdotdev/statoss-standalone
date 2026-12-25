"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { signIn } from "@/lib/auth-client";
import { invitePath } from "@/lib/invite-link";
import { oauthParam } from "@/lib/oauth-return";
import { twoFactorPath } from "@/lib/two-factor-path";
import { SocialButtons, type Providers } from "./SocialButtons";

export function LoginForm({
  providers,
  mail,
  invite = null,
  oauth = null,
}: {
  providers: Providers;
  /** Whether the server sends mail: without it no reset link can be sent. */
  mail: boolean;
  /** An invitation to land on once signed in. */
  invite?: string | null;
  /** An app's consent page (src/lib/oauth-return.ts) to land on once signed in. */
  oauth?: string | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    setBusy(true);
    setError(null);
    // The callback is where a verification link sent by this login lands,
    // and where the sign-in itself sends the browser. A good link signs the
    // visitor in and the login page sends them on (to the invitation, or
    // the app's consent page); a bad one lands there with its error, which
    // the app's own redirect would drop.
    const carried = invite
      ? `&invite=${invite}`
      : oauth
        ? `&${oauthParam(oauth)}`
        : "";
    const { data, error } = await signIn.email({
      email,
      password,
      callbackURL: `/login?notice=verified${carried}`,
    });
    const next = invite ? invitePath(invite) : (oauth ?? "/app");
    if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      router.push(twoFactorPath(next));
      return;
    }
    if (!error) {
      router.push(next);
      router.refresh();
      return;
    }
    if (error.code === "SSO_REQUIRED") {
      router.push("/login/sso?error=required");
      return;
    }
    if (error.code === "EMAIL_NOT_VERIFIED") {
      router.push(
        `/check-email?email=${encodeURIComponent(email)}${!invite && oauth ? `&${oauthParam(oauth)}` : ""}`,
      );
      return;
    }
    setError(
      error.status === 401
        ? "That email and password do not match."
        : (error.message ??
            "Login failed for a reason other than the password. Wait a moment and retry."),
    );
    setBusy(false);
  };

  return (
    <div className="mt-6">
      <SocialButtons
        providers={providers}
        verb="Log in"
        next={invite ? invitePath(invite) : null}
        oauth={invite ? null : oauth}
      />
      <form onSubmit={submit} className="space-y-4">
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
        <label className="block">
          <span className="mb-1.5 flex items-baseline justify-between text-[13.5px]">
            <span className="font-medium">Password</span>
            {mail && (
              <Link href="/forgot-password" className="link font-normal">
                Forgot it?
              </Link>
            )}
          </span>
          <input
            name="password"
            type="password"
            required
            autoComplete="current-password"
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
          Log in
        </button>
      </form>
    </div>
  );
}
