"use client";

import { useState, type FormEvent } from "react";
import type { ActionState } from "@/app/app/actions";
import { saveProfile, setPassword } from "@/app/app/account/actions";
import { authClient } from "@/lib/auth-client";
import { FormMessage } from "./FormMessage";
import { FormSection } from "./FormSection";
import { useFormAction } from "./useFormAction";

/** The profile: the name the team and alerts show. */
export function ProfileForm({ name }: { name: string }) {
  const [state, action, pending] = useFormAction<ActionState>(saveProfile, {});
  return (
    <form onSubmit={action} className="space-y-5">
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          required
          maxLength={80}
          className="field"
          defaultValue={name}
          autoComplete="name"
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

/** Change the password, or add one to an account that signs in elsewhere. */
export function PasswordSection({ hasPassword }: { hasPassword: boolean }) {
  const [setState, setAction, setPending] = useFormAction<ActionState>(
    setPassword,
    {},
  );
  const [pw, setPw] = useState<ActionState>({});
  const [pwBusy, setPwBusy] = useState(false);

  const changePassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    setPwBusy(true);
    setPw({});
    const { error } = await authClient.changePassword({
      currentPassword: String(data.get("current")),
      newPassword: String(data.get("next")),
      revokeOtherSessions: true,
    });
    setPwBusy(false);
    if (error) {
      setPw({
        error:
          error.code === "INVALID_PASSWORD"
            ? "The current password is wrong."
            : (error.message ?? "The password was not changed."),
      });
      return;
    }
    form.reset();
    setPw({ ok: true });
  };

  return (
    <FormSection
      title="Password"
      description={
        hasPassword
          ? "A new password signs out other sessions."
          : "Add one to also log in with your email address."
      }
    >
      {hasPassword ? (
        <form onSubmit={changePassword} className="space-y-5">
          <label className="block">
            <span className="label">Current password</span>
            <input
              name="current"
              type="password"
              required
              autoComplete="current-password"
              className="field"
            />
          </label>
          <label className="block">
            <span className="label">New password</span>
            <input
              name="next"
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
              className="field"
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={pwBusy} className="btn-secondary">
              Change password
            </button>
            <FormMessage state={pw} saved="Password changed." />
          </div>
        </form>
      ) : setState.ok ? (
        <p className="text-[14.5px] leading-relaxed">
          A password is set. You can now also log in with your email address.
        </p>
      ) : (
        <form onSubmit={setAction} className="space-y-5">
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
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={setPending}
              className="btn-secondary"
            >
              Add a password
            </button>
            <FormMessage state={setState} saved="Password added." />
          </div>
        </form>
      )}
    </FormSection>
  );
}
