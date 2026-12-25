/**
 * A level's mark: its colour and a shape for its severity range, so the
 * level is never told by colour alone. Fatal is a square, error a circle,
 * warning a triangle, info a diamond, debug and trace a ring (Sentry's
 * shapes for the first three). With a label it is an image of that name;
 * without one it is decoration beside the level's word.
 */

export type MarkShape = "square" | "circle" | "triangle" | "diamond" | "ring";

/** The shape a severity range is drawn in; anything unknown as error. */
export function markShape(like: string): MarkShape {
  switch (like) {
    case "fatal":
      return "square";
    case "warning":
      return "triangle";
    case "info":
      return "diamond";
    case "debug":
    case "trace":
      return "ring";
    default:
      return "circle";
  }
}

export function LevelMark({
  like,
  color,
  label,
  className = "size-2.5",
}: {
  like: string;
  /** A CSS colour. */
  color: string;
  /** The level's name, when no word for it sits beside the mark. */
  label?: string;
  className?: string;
}) {
  const shape = markShape(like);
  return (
    <svg
      viewBox="0 0 12 12"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      className={`inline-block shrink-0 ${className}`}
      style={{ fill: color, stroke: color }}
    >
      {label && <title>{label}</title>}
      {shape === "square" && (
        <rect x="1" y="1" width="10" height="10" rx="1.5" stroke="none" />
      )}
      {shape === "circle" && <circle cx="6" cy="6" r="5.5" stroke="none" />}
      {shape === "triangle" && (
        <path
          d="M6 1.6 10.8 10H1.2Z"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      )}
      {shape === "diamond" && (
        <path d="M6 0.6 11.4 6 6 11.4 0.6 6Z" stroke="none" />
      )}
      {shape === "ring" && (
        <circle cx="6" cy="6" r="4.4" fill="none" strokeWidth="2.2" />
      )}
    </svg>
  );
}
