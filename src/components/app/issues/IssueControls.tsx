"use client";

import { startTransition, useActionState, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { changeIssue, commentIssue } from "@/app/app/issues/actions";
import { ActionMenu } from "../ActionMenu";
import { FormMessage } from "../FormMessage";

/**
 * The issue page's controls: resolve or reopen, archive, priority and
 * assignee at the top, and the comment box under the activity.
 */

const PRIORITY_NAMES: Record<string, string> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

export function IssueControls({
  issueId,
  status,
  priority,
  assigneeId,
  members,
  waiting = false,
}: {
  issueId: string;
  status: string;
  priority: string;
  assigneeId: string | null;
  members: { id: string; name: string }[];
  /** Set to resolve in the next release, which has not come yet. */
  waiting?: boolean;
}) {
  const [state, dispatch, pending] = useActionState<ActionState, FormData>(
    changeIssue,
    {},
  );
  const send = (change: string, extra: Record<string, string> = {}) => {
    const data = new FormData();
    data.set("issueId", issueId);
    data.set("change", change);
    for (const [k, v] of Object.entries(extra)) data.set(k, v);
    startTransition(() => dispatch(data));
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {status === "unresolved" ? (
        <>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={pending}
            onClick={() => send("resolve")}
          >
            Resolve
          </button>
          {!waiting && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={pending}
              onClick={() => send("resolve-next")}
            >
              Resolve in next release
            </button>
          )}
        </>
      ) : (
        <button
          type="button"
          className="btn-secondary btn-sm"
          disabled={pending}
          onClick={() => send("unresolve")}
        >
          {status === "resolved" ? "Unresolve" : "Unarchive"}
        </button>
      )}
      {status !== "archived" && (
        <ActionMenu
          label="Archive"
          disabled={pending}
          choices={[
            { value: "archive", label: "For good" },
            { value: "archive-day", label: "For a day" },
            { value: "archive-week", label: "For a week" },
          ]}
          onChoose={(v) => send(v)}
        />
      )}
      <ActionMenu
        label={`Priority: ${PRIORITY_NAMES[priority] ?? priority}`}
        disabled={pending}
        choices={Object.entries(PRIORITY_NAMES).map(([value, label]) => ({
          value,
          label,
          current: value === priority,
        }))}
        onChoose={(v) => send("priority", { priority: v })}
      />
      <ActionMenu
        label={`Assignee: ${
          members.find((m) => m.id === assigneeId)?.name ?? "Nobody"
        }`}
        disabled={pending}
        choices={[
          { value: "", label: "Nobody", current: assigneeId === null },
          ...members.map((m) => ({
            value: m.id,
            label: m.name,
            current: m.id === assigneeId,
          })),
        ]}
        onChoose={(v) => send("assign", { assignee: v })}
      />
      {state.error && <FormMessage state={state} />}
    </div>
  );
}

export function CommentForm({ issueId }: { issueId: string }) {
  const [state, dispatch, pending] = useActionState<ActionState, FormData>(
    commentIssue,
    {},
  );
  const [body, setBody] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startTransition(() => dispatch(data));
        setBody("");
      }}
      className="space-y-2"
    >
      <input type="hidden" name="issueId" value={issueId} />
      <label className="sr-only" htmlFor="issue-comment">
        Comment
      </label>
      <textarea
        id="issue-comment"
        name="body"
        rows={3}
        maxLength={5000}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Add a comment"
        className="field text-[14px]"
      />
      <div className="flex items-center gap-3">
        <button
          type="submit"
          className="btn-secondary btn-sm"
          disabled={pending || body.trim() === ""}
        >
          Comment
        </button>
        {state.error && <FormMessage state={state} />}
      </div>
    </form>
  );
}
