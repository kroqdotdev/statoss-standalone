import Link from "next/link";
import { PulseMark } from "@/components/PulseMark";
import { setting } from "@/lib/settings";

/** The mark and the server's name, set in the display face. */
export function Wordmark({
  href = "/",
  size = "md",
}: {
  href?: string;
  size?: "md" | "lg";
}) {
  return (
    <Link
      href={href}
      className={`display-sm text-ink inline-flex items-center gap-2 ${size === "lg" ? "text-[22px]" : "text-[19px]"}`}
    >
      <PulseMark
        className={size === "lg" ? "h-[14px] w-auto" : "h-[12px] w-auto"}
      />
      {setting("appName")}
    </Link>
  );
}
