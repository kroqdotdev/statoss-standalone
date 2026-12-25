import type { overallStatus } from "@/lib/state";

type Overall = ReturnType<typeof overallStatus>;

const STYLE: Record<Overall, { dot: string; chip: string; label: string }> = {
  operational: { dot: "bg-up", chip: "bg-up-tint text-up", label: "All up" },
  degraded: { dot: "bg-slow", chip: "bg-slow-tint text-slow", label: "Slow" },
  partial: {
    dot: "bg-timeout",
    chip: "bg-timeout-tint text-timeout-ink",
    label: "Partly down",
  },
  major: { dot: "bg-fail", chip: "bg-fail-tint text-fail", label: "Down" },
  unknown: {
    dot: "bg-rule-strong",
    chip: "bg-bg-sunken text-muted",
    label: "Waiting",
  },
};

export function StatusChip({
  status,
  label,
}: {
  status: Overall;
  label?: string;
}) {
  const s = STYLE[status];
  return (
    <span className={`chip ${s.chip}`}>
      <span aria-hidden="true" className={`size-1.5 rounded-full ${s.dot}`} />
      {label ?? s.label}
    </span>
  );
}
