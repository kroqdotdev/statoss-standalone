import { colorValue } from "@/lib/schema-colors";

/**
 * A built-in level's mark, in the colours the schema gives the five by
 * default (fatal the deep red-violet, error the red, warning the amber,
 * info the chart's ink, debug the grey); any other as error. Pages about an
 * app's own events read colours from its schema instead (colorValue in
 * src/lib/app-schema.ts); this is for the sample issue, which has none.
 */
export function sampleLevel(level: string): { like: string; color: string } {
  switch (level) {
    case "fatal":
      return { like: "fatal", color: colorValue("crimson") };
    case "warning":
      return { like: "warning", color: colorValue("amber") };
    case "info":
      return { like: "info", color: colorValue("ink") };
    case "debug":
      return { like: "debug", color: colorValue("grey") };
    default:
      return { like: "error", color: colorValue("red") };
  }
}
