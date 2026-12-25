"use client";

import { MailOff, type MailState } from "./MailOff";
import Link from "next/link";
import { useRef, type ReactNode } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  cancelInvite,
  changeRole,
  inviteMember,
  leaveTeam,
  removeMember,
  saveTeam,
} from "@/app/app/account/team/actions";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { useFormAction } from "./useFormAction";

const ROLE_NAMES = { owner: "Owner", admin: "Admin", member: "Member" };

function initials(name: string): string {
  const parts = name
    .replace(/@.*/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}

/**
 * One row of people: a mark, the name, one line of meta, what can be done
 * at the right, then the row's menu.
 */
function PersonRow({
  menu,
  label,
  mark,
  name,
  meta,
  end,
}: {
  menu: MenuItem[];
  label: string;
  mark: ReactNode;
  name: ReactNode;
  meta: ReactNode;
  end?: ReactNode;
}) {
  return (
    <ContextRow
      as="li"
      items={menu}
      label={label}
      className="sheet-row flex items-center gap-3 px-4 py-3 lg:px-5"
    >
      {mark}
      <div className="min-w-0 flex-1 text-[14.5px]">
        <div className="font-medium break-words">{name}</div>
        <div className="text-muted mt-0.5 text-[13.5px] break-words">
          {meta}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {end}
        <RowMenuButton />
      </div>
    </ContextRow>
  );
}

/** A team member: their role to change, and the menu to remove them. */
export function MemberRow({
  member: m,
  you,
  manage,
}: {
  member: {
    memberId: string;
    name: string;
    email: string;
    role: "owner" | "admin" | "member";
    twoFactor: boolean;
  };
  you: boolean;
  manage: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const who = m.name || m.email;
  const changeable = manage && m.role !== "owner";
  const other = m.role === "admin" ? "member" : "admin";
  const menu: MenuItem[] = changeable
    ? [
        {
          label: other === "admin" ? "Make an admin" : "Make a member",
          action: changeRole,
          fields: { memberId: m.memberId, role: other },
        },
        { separator: true },
        {
          label: "Remove",
          action: removeMember,
          fields: { memberId: m.memberId },
          confirm: `Remove ${who}? Their API keys stop working.`,
          danger: true,
        },
      ]
    : [];
  return (
    <PersonRow
      menu={menu}
      label={`More for ${who}`}
      mark={
        <span
          aria-hidden="true"
          className="bg-brand-tint text-brand grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-semibold"
        >
          {initials(who)}
        </span>
      }
      name={
        <>
          {who}
          {you && <span className="text-muted font-normal"> (you)</span>}
        </>
      }
      meta={
        <>
          {m.email}
          {m.twoFactor
            ? ", two-factor sign-in on"
            : manage
              ? ", no two-factor sign-in"
              : ""}
        </>
      }
      end={
        changeable ? (
          <form ref={form} action={changeRole}>
            <input type="hidden" name="memberId" value={m.memberId} />
            <select
              name="role"
              // Keyed by the saved role, so a refused change shows what holds.
              key={m.role}
              defaultValue={m.role}
              aria-label={`Role of ${who}`}
              onChange={() => form.current?.requestSubmit()}
              className="field h-8 w-auto py-0 pr-8 text-[13.5px]"
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
          </form>
        ) : (
          <span className="text-muted text-[13.5px]">{ROLE_NAMES[m.role]}</span>
        )
      }
    />
  );
}

/** An invitation still open, with the menu to cancel it. */
export function InviteRow({
  invite,
  until,
  link = null,
}: {
  invite: { id: string; email: string; role: "admin" | "member" | "owner" };
  /** When it closes, drawn by the page. */
  until: ReactNode;
  /** The invitation's address, to copy, on a server that sends no mail. */
  link?: string | null;
}) {
  return (
    <PersonRow
      menu={[
        {
          label: "Cancel the invitation",
          action: cancelInvite,
          fields: { invitationId: invite.id },
          confirm: `Cancel the invitation to ${invite.email}?`,
          danger: true,
        },
      ]}
      label={`More for ${invite.email}`}
      mark={
        <span
          aria-hidden="true"
          className="border-rule-strong text-muted grid size-7 shrink-0 place-items-center rounded-full border border-dashed text-[12px] font-semibold"
        >
          {initials(invite.email)}
        </span>
      }
      name={invite.email}
      meta={
        <>
          {ROLE_NAMES[invite.role]}, invited, open until {until}
        </>
      }
      end={
        link ? (
          <CopyButton
            text={link}
            label="Copy link"
            name={`Copy link, invitation for ${invite.email}`}
          />
        ) : (
          <span className="chip bg-bg-sunken text-muted">Invited</span>
        )
      }
    />
  );
}

/** Another team the person is in, with the menu to leave it. */
export function OtherTeamRow({
  team,
}: {
  team: { id: string; name: string; needsTwoFactor: boolean };
}) {
  return (
    <PersonRow
      menu={[
        {
          label: "Leave",
          action: leaveTeam,
          fields: { teamId: team.id },
          confirm: `Leave ${team.name}?`,
          danger: true,
        },
      ]}
      label={`More for ${team.name}`}
      mark={
        <span
          aria-hidden="true"
          className="bg-bg-sunken text-muted grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-semibold"
        >
          {initials(team.name)}
        </span>
      }
      name={team.name}
      meta={
        team.needsTwoFactor ? (
          <>
            Requires two-factor sign-in. Set it up under{" "}
            <Link href="/app/account/security" className="link">
              Security
            </Link>
            .
          </>
        ) : (
          "Open to you."
        )
      }
    />
  );
}

export function InviteForm({ mail }: { mail: MailState }) {
  const [state, action, pending] = useFormAction<ActionState>(inviteMember, {});
  return (
    <form onSubmit={action} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8.5rem_auto] sm:items-end">
        <label className="block">
          <span className="label">Email</span>
          <input
            name="email"
            type="email"
            required
            autoComplete="off"
            className="field"
          />
        </label>
        <label className="block">
          <span className="label">Role</span>
          <select name="role" defaultValue="member" className="field">
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <button type="submit" disabled={pending} className="btn-secondary">
          {mail.on ? "Send invitation" : "Make invitation"}
        </button>
      </div>
      {!mail.on && (
        <div className="space-y-1">
          <MailOff admin={mail.admin} />
          <p className="text-muted text-[13.5px]">
            Copy the invitation&apos;s link from the list above and send it to
            them yourself.
          </p>
        </div>
      )}
      <FormMessage state={state} />
    </form>
  );
}

/**
 * The team as one form: its name for the owner, and the two-factor rule
 * for the owner and admins. One Save.
 */
export function TeamForm({
  name,
  owner,
  twoFactor,
}: {
  name: string;
  owner: boolean;
  /** Null where the rule is not theirs to set. */
  twoFactor: { required: boolean } | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveTeam, {});
  return (
    <form onSubmit={action} className="space-y-5">
      {owner ? (
        <label className="block">
          <span className="label">Team name</span>
          <input
            name="name"
            required
            maxLength={60}
            defaultValue={name}
            className="field"
          />
        </label>
      ) : (
        <p className="text-[14.5px]">{name}</p>
      )}
      {twoFactor && (
        <label className="flex items-start gap-2.5 text-[14.5px]">
          <input type="hidden" name="twoFactorShown" value="1" />
          <input
            type="checkbox"
            name="required"
            defaultChecked={twoFactor.required}
            className="mt-1 size-4 accent-[var(--brand)]"
          />
          <span>
            Require two-factor sign-in for everyone on the team
            {twoFactor.required && (
              <span className="text-muted block text-[13.5px]">
                People without it work only in their own team until they set it
                up under Settings, Security.
              </span>
            )}
          </span>
        </label>
      )}
      {(owner || twoFactor) && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={pending} className="btn-primary">
            Save
          </button>
          <FormMessage state={state} />
        </div>
      )}
    </form>
  );
}
