/** What the files made, and how long an edit of it lasts. */
const LINES = {
  page: "From config.yaml. What the file sets on this page is written again at every start and whenever the file changes, so those fields are not changed here.",
  monitor:
    "From config.yaml. The file writes this monitor again at every start and whenever it changes, so it is not changed here.",
  maintenance:
    "From config.yaml. An edit here lasts until the window changes in the file. Then the file's version comes back.",
  incident:
    "From the incidents folder. An edit here lasts until its file changes. Then the file's version comes back.",
  template:
    "From the incidents folder. An edit here lasts until its file changes. Then the file's version comes back.",
} as const;

/** The small note on something config.yaml or the incidents folder made. */
export function FromFile({
  what,
  className = "",
}: {
  what: keyof typeof LINES;
  className?: string;
}) {
  return (
    <p className={`text-muted text-[13.5px] ${className}`}>
      <span className="chip bg-bg-sunken text-muted mr-2">
        {what === "incident" || what === "template"
          ? "From a file"
          : "From config.yaml"}
      </span>
      {LINES[what]}
    </p>
  );
}

/** A locked checkbox or select still sends what it holds. */
export function Kept({
  name,
  value,
}: {
  name: string;
  value: string | null | false;
}) {
  return value === null || value === false ? null : (
    <input type="hidden" name={name} value={value} />
  );
}
