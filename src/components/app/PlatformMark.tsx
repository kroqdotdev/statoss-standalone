import { PLATFORM_MARKS } from "@/lib/platform-marks";

/**
 * A platform's mark before its name: 14px, in the text's own colour, for
 * the eye only. Nothing is drawn for a platform without one.
 */
export function PlatformMark({
  platform,
  className = "",
}: {
  /** The platform's id: "node", "python". */
  platform: string | null;
  className?: string;
}) {
  const path = platform ? PLATFORM_MARKS[platform] : undefined;
  if (!path) return null;
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
      fill="currentColor"
      className={`inline-block shrink-0 align-[-2px] ${className}`}
    >
      <path d={path} />
    </svg>
  );
}
