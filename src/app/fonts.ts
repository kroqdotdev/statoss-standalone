import localFont from "next/font/local";

/*
  The site's faces, and every status page's: Barlow for text, Barlow
  Condensed for headings. Self-hosted so that `next build` (and the Docker
  build) needs no network. Latin subsets, SIL Open Font License. The root
  layout puts both variables on <html>.
*/
const text = localFont({
  src: [
    { path: "./fonts/barlow-400.woff2", weight: "400" },
    { path: "./fonts/barlow-500.woff2", weight: "500" },
    { path: "./fonts/barlow-600.woff2", weight: "600" },
  ],
  variable: "--font-barlow",
  display: "swap",
});

const display = localFont({
  src: [
    { path: "./fonts/barlow-condensed-500.woff2", weight: "500" },
    { path: "./fonts/barlow-condensed-600.woff2", weight: "600" },
    { path: "./fonts/barlow-condensed-700.woff2", weight: "700" },
  ],
  variable: "--font-barlow-cond",
  display: "swap",
});

/** The classes that make both faces' variables available below them. */
export const SITE_FONTS = `${text.variable} ${display.variable}`;
