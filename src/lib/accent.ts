/**
 * An owner's accent colour, made readable. Buttons keep the colour as
 * given, with black or white text on it; links and focus rings use a shade
 * of it that reads on the page's background in each theme, since an amber
 * link on paper or a navy one on charcoal all but disappears.
 */

/** What text sits on, by theme: the page and its cards. */
const DAY_BACKGROUNDS = ["#f5f5f2", "#ffffff"];
const NIGHT_BACKGROUNDS = ["#121312", "#1a1c1a"];
/** WCAG's contrast for body text. */
const TEXT_CONTRAST = 4.5;

/** The colours that mean something on a status page, by day and by night. */
const SIGNALS: Array<{ what: string; day: string; night: string }> = [
  { what: "checks that passed", day: "#187a4f", night: "#3fb37d" },
  { what: "timeouts", day: "#9c620c", night: "#e5a33a" },
  { what: "failed checks", day: "#c03d27", night: "#e4614a" },
  { what: "slow checks", day: "#5b5fc7", night: "#9ea2f0" },
];
/** Closer than this (OKLab distance, times 100) and a link could pass for a signal. */
const NEAR_SIGNAL = 10;

type Rgb = [number, number, number];

function toRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
}

function linear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast between two colours, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The colour itself when it reads on every background, or the nearest
 * shade toward black (by day) or white (by night) that does. Moving toward
 * black keeps the hue exactly; toward white keeps it close.
 */
function readableShade(
  hex: string,
  backgrounds: string[],
  toward: Rgb,
): string {
  const from = toRgb(hex);
  for (let step = 0; step <= 50; step++) {
    const t = step / 50;
    const shade = toHex([
      from[0] + (toward[0] - from[0]) * t,
      from[1] + (toward[1] - from[1]) * t,
      from[2] + (toward[2] - from[2]) * t,
    ]);
    if (backgrounds.every((bg) => contrast(shade, bg) >= TEXT_CONTRAST))
      return shade;
  }
  return toHex(toward);
}

/** The shades links and focus rings take in each theme. */
export function accentShades(hex: string): { day: string; night: string } {
  return {
    day: readableShade(hex, DAY_BACKGROUNDS, [0, 0, 0]),
    night: readableShade(hex, NIGHT_BACKGROUNDS, [255, 255, 255]),
  };
}

function oklab(hex: string): [number, number, number] {
  const [r, g, b] = toRgb(hex).map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function distance(a: string, b: string): number {
  const [x, y] = [oklab(a), oklab(b)];
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/**
 * What the page's signal colour close to this accent stands for ("slow
 * checks"), or null when none is close: as given by day, or as the night
 * shade by night.
 */
export function nearSignal(hex: string): string | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const { night } = accentShades(hex);
  const near = SIGNALS.map((s) => ({
    what: s.what,
    d: Math.min(distance(hex, s.day), distance(night, s.night)),
  })).sort((a, b) => a.d - b.d)[0];
  return near.d < NEAR_SIGNAL ? near.what : null;
}

/** Whether black or white reads better on a colour. */
export function inkOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#161715" : "#ffffff";
}

/**
 * The CSS custom properties a page root takes for an accent: the colour
 * for buttons, the text on it, and the readable shade for each theme.
 * Undefined for no accent or one that is not #rrggbb.
 */
export function accentVars(
  accent: string | null,
): Record<string, string> | undefined {
  if (!accent || !/^#[0-9a-f]{6}$/i.test(accent)) return undefined;
  const shades = accentShades(accent);
  return {
    "--accent": accent,
    "--accent-ink": inkOn(accent),
    "--accent-day": shades.day,
    "--accent-night": shades.night,
  };
}
