/**
 * The pulse from the logo, drawn in the current text colour. Same geometry as
 * `src/app/icon.svg` and `public/images/statoss-logo.png`.
 */
export function PulseMark({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="184 400 890 420"
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="32"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="200,683 392,683 457,597 522,708 610,425 686,790 766,596 830,683 1058,683" />
    </svg>
  );
}
