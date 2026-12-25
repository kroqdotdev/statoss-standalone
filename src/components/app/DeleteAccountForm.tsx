"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { deleteAccount } from "@/app/app/account/actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** Deleting is final, so the account's email address has to be typed first. */
export function DeleteAccountForm({ email }: { email: string }) {
  const [state, action, pending] = useFormAction<ActionState>(
    deleteAccount,
    {},
  );
  const [typed, setTyped] = useState("");
  const ready = typed.trim().toLowerCase() === email.toLowerCase();
  return (
    <form onSubmit={action} className="space-y-3">
      <label className="block max-w-[24rem]">
        <span className="label">Type your email address to confirm</span>
        <input
          name="email"
          className="field"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={email}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!ready || pending}
          className="btn-danger"
        >
          {pending ? "Deleting" : "Delete my account"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
