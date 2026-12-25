/**
 * The browser and OS a User-Agent names, for events from browsers: their
 * SDKs send no browser or os context and leave that to the server, as
 * Sentry's does. Only the common ones, with the major browser version.
 * No two quantifiers here can match the same characters one after the
 * other, so a long User-Agent costs linear time.
 */

export interface NameVersion {
  name: string;
  version: string;
}

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\/(\d+)/, "Edge"],
  [/\bOPR\/(\d+)/, "Opera"],
  [/\bSamsungBrowser\/(\d+)/, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\/(\d+)/, "Firefox"],
  [/\bCriOS\/(\d+)/, "Chrome"],
  [/\bChrome\/(\d+)/, "Chrome"],
  [/\bVersion\/(\d+)(?:\.\d+)*(?: Mobile\/\S{1,32})? Safari\//, "Safari"],
];

export function browserOf(ua: string): NameVersion | null {
  for (const [re, name] of BROWSERS) {
    const m = re.exec(ua);
    if (m) return { name, version: m[1] };
  }
  return null;
}

const WINDOWS: Record<string, string> = {
  "10.0": "10",
  "6.3": "8.1",
  "6.2": "8",
  "6.1": "7",
};

export function osOf(ua: string): NameVersion | null {
  let m = /\bWindows NT (\d+\.\d+)/.exec(ua);
  if (m) return { name: "Windows", version: WINDOWS[m[1]] ?? m[1] };
  // iOS before macOS: an iPhone says "like Mac OS X" too.
  m = /\b(?:iPhone|CPU) OS (\d+)[_.](\d+)/.exec(ua);
  if (m) return { name: "iOS", version: `${m[1]}.${m[2]}` };
  m = /\bAndroid (\d+(?:\.\d+)?)/.exec(ua);
  if (m) return { name: "Android", version: m[1] };
  m = /\bMac OS X (\d+)[_.](\d+)/.exec(ua);
  if (m) return { name: "macOS", version: `${m[1]}.${m[2]}` };
  if (/\bCrOS\b/.test(ua)) return { name: "Chrome OS", version: "" };
  if (/linux/i.test(ua)) return { name: "Linux", version: "" };
  return null;
}
