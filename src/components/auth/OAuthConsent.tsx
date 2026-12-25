"use client";

import { useState } from "react";

export interface ConsentTeam {
  id: string;
  name: string;
  /** Owners and admins may grant write. */
  manage: boolean;
  apps: Array<{ id: string; name: string }>;
}

/**
 * The consent page's form: the team, read or read and write, optionally
 * one app, then Allow or Deny. What a team allows follows the team picked.
 */
export function OAuthConsent({
  request,
  teams,
  askedWrite,
  action,
}: {
  /** The authorization request's query, sent back with the answer. */
  request: string;
  teams: ConsentTeam[];
  /** Whether the client asked for write. */
  askedWrite: boolean;
  action: (formData: FormData) => Promise<void>;
}) {
  const [teamId, setTeamId] = useState(teams[0]?.id ?? "");
  const team = teams.find((t) => t.id === teamId) ?? teams[0];
  const canWrite = askedWrite && team?.manage === true;
  const [scope, setScope] = useState<"read" | "read write">("read");
  const chosen = canWrite ? scope : "read";
  return (
    <form action={action} className="mt-6 space-y-5">
      <input type="hidden" name="request" value={request} />
      {teams.length > 1 ? (
        <label className="block">
          <span className="label">Team</span>
          <select
            name="teamId"
            className="field"
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
          >
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <>
          <input type="hidden" name="teamId" value={team?.id ?? ""} />
          <p className="text-[14.5px]">
            <span className="label">Team</span>
            {team?.name}
          </p>
        </>
      )}
      <fieldset>
        <legend className="label">Access</legend>
        <div className="space-y-1.5 text-[14.5px]">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="scope"
              value="read"
              checked={chosen === "read"}
              onChange={() => setScope("read")}
              className="size-4 accent-[var(--brand)]"
            />
            Read
          </label>
          {askedWrite && (
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="scope"
                value="read write"
                checked={chosen === "read write"}
                disabled={!canWrite}
                onChange={() => setScope("read write")}
                className="size-4 accent-[var(--brand)]"
              />
              Read and write
              {!canWrite && (
                <span className="text-muted text-[13px]">
                  (owners and admins)
                </span>
              )}
            </label>
          )}
        </div>
      </fieldset>
      {team && team.apps.length > 0 && (
        <label className="block">
          <span className="label">Apps</span>
          <select name="appId" className="field" defaultValue="" key={team.id}>
            <option value="">Every app</option>
            {team.apps.map((a) => (
              <option key={a.id} value={a.id}>
                Only {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex flex-wrap gap-3">
        <button
          type="submit"
          name="decision"
          value="allow"
          className="btn-primary"
        >
          Allow
        </button>
        <button
          type="submit"
          name="decision"
          value="deny"
          className="btn-secondary"
        >
          Deny
        </button>
      </div>
    </form>
  );
}
