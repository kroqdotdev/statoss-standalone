"use client";

import { useState } from "react";

/**
 * Which reminders a maintenance window's subscribers get before it starts:
 * a day before, an hour before, both or neither. A reminder goes only when
 * the window was planned further ahead than it, plus an hour.
 */
export function ReminderPicks({
  day,
  hour,
  onChange,
}: {
  day: boolean;
  hour: boolean;
  onChange: (next: { day: boolean; hour: boolean }) => void;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="label">Remind subscribers</legend>
      <input type="hidden" name="hasRemind" value="1" />
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        <label className="flex items-center gap-2 text-[14.5px]">
          <input
            type="checkbox"
            name="remindDay"
            checked={day}
            onChange={(e) => onChange({ day: e.target.checked, hour })}
            className="size-4 accent-[var(--brand)]"
          />
          A day before
        </label>
        <label className="flex items-center gap-2 text-[14.5px]">
          <input
            type="checkbox"
            name="remindHour"
            checked={hour}
            onChange={(e) => onChange({ day, hour: e.target.checked })}
            className="size-4 accent-[var(--brand)]"
          />
          An hour before
        </label>
      </div>
    </fieldset>
  );
}

/** "a day and an hour before it starts", or null for no reminder. */
export function reminderPhrase(day: boolean, hour: boolean): string | null {
  if (day && hour) return "a day and an hour before it starts";
  if (day) return "a day before it starts";
  if (hour) return "an hour before it starts";
  return null;
}

/** The picks holding their own state, for a form that is not otherwise controlled. */
export function ReminderField({
  initial,
}: {
  initial: { day: boolean; hour: boolean };
}) {
  const [remind, setRemind] = useState(initial);
  return (
    <ReminderPicks day={remind.day} hour={remind.hour} onChange={setRemind} />
  );
}
