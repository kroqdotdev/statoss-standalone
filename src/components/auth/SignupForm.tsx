"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { CheckWait, HumanCheck } from "@/components/HumanCheck";
import { signUp } from "@/lib/auth-client";
import { INVITE_HEADER, invitePath } from "@/lib/invite-link";
import { oauthParam } from "@/lib/oauth-return";
import { verifiedCallback } from "@/lib/signup-return";
import { SocialButtons, type Providers } from "./SocialButtons";

export function SignupForm({
  providers,
  mail,
  humanCheck = null,
  invite = null,
  oauth = null,
  email: invitedEmail = "",
}: {
  providers: Providers;
  /**
   * Whether the server sends mail. Without it the address is taken as
   * given and the new account is signed in at once.
   */
  mail: boolean;
  /** The Turnstile frame, when the server checks for a person. */
  humanCheck?: string | null;
  /** An invitation to land on once the address is confirmed. */
  invite?: string | null;
  /** An app's consent page (src/lib/oauth-return.ts) to land on once the address is confirmed. */
  oauth?: string | null;
  /** The invited address, filled in. */
  email?: string;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A token is good once; each try gets a fresh check.
  const [token, setToken] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [round, setRound] = useState(0);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const name = String(form.get("name")).trim();
    const email = String(form.get("email")).trim();
    const password = String(form.get("password"));
    setBusy(true);
    setError(null);
    const { error } = await signUp.email({
      name,
      email,
      password,
      // The link lands on the login page, which sends a signed-in visitor
      // on to the app (or the invitation, or the app's consent page) and
      // shows a bad link's error.
      callbackURL: verifiedCallback({ invite, oauth }),
      fetchOptions: {
        headers: {
          ...(token ? { "x-captcha-response": token } : {}),
          // Shows a server without mail that the invited person asks.
          ...(invite ? { [INVITE_HEADER]: invite } : {}),
        },
      },
    });
    if (error) {
      setToken(null);
      setRound((r) => r + 1);
      setAsked(false);
      setError(
        error.code === "USER_ALREADY_EXISTS"
          ? "There is already an account with that email. Log in instead."
          : (error.message ??
              "The account was not created. Check the email address, or log in if you already have one."),
      );
      setBusy(false);
      return;
    }
    if (!mail) {
      // Signed in already: on to where the person was going.
      router.push(invite ? invitePath(invite) : (oauth ?? "/app"));
      router.refresh();
      return;
    }
    router.push(
      `/check-email?email=${encodeURIComponent(email)}${oauth ? `&${oauthParam(oauth)}` : ""}`,
    );
  };

  return (
    <div className="mt-6">
      <SocialButtons
        providers={providers}
        verb="Sign up"
        next={invite ? invitePath(invite) : null}
        oauth={oauth}
      />
      <form onSubmit={submit} className="space-y-4">
        <label className="block">
          <span className="label">Name</span>
          <input
            name="name"
            required
            maxLength={80}
            autoComplete="name"
            className="field"
          />
        </label>
        <label className="block">
          <span className="label">Email</span>
          <input
            name="email"
            type="email"
            required
            autoComplete="email"
            defaultValue={invitedEmail}
            className="field"
          />
        </label>
        <label className="block">
          <span className="label">Password</span>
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
          disabled={busy || (humanCheck !== null && !token)}
          className="btn-primary btn-lg w-full"
        >
          Create account
        </button>
        {humanCheck !== null && !token && <CheckWait shown={asked} />}
      </form>
    </div>
  );
}
