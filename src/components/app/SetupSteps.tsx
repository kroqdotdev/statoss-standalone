const STEPS = [
  "Name and address",
  "Monitors",
  "Share",
  "Notifications",
] as const;

/** The setup steps: done ones ticked, the current one filled, the rest to come. The fourth is optional. */
export function SetupSteps({ current }: { current: 1 | 2 | 3 | 4 }) {
  return (
    // Two by two on a phone, so no step sits alone on a line.
    <ol
      className="text-muted grid grid-cols-2 gap-x-6 gap-y-1.5 text-[13.5px] sm:flex sm:flex-wrap sm:gap-y-1"
      aria-label="Setup progress"
    >
      {STEPS.map((label, i) => {
        const n = i + 1;
        const active = n === current;
        return (
          <li
            key={label}
            className={`flex items-center gap-2 ${active ? "text-ink font-medium" : n < current ? "text-ink" : ""}`}
            aria-current={active ? "step" : undefined}
          >
            <span
              aria-hidden="true"
              className={`inline-flex size-5 items-center justify-center rounded-full border text-[11px] ${
                active
                  ? "border-ink bg-ink text-bg"
                  : n < current
                    ? "border-ink text-ink"
                    : "border-current"
              }`}
            >
              {n < current ? "✓" : n}
            </span>
            {label}
            {n < current && <span className="sr-only">, done</span>}
          </li>
        );
      })}
    </ol>
  );
}
