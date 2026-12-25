import type { Metadata } from "next";
import { SITE_FONTS } from "./fonts";
import "./globals.css";
import { env } from "@/lib/env";
import { setting } from "@/lib/settings";

// A function so that metadataBase follows the address of the server that
// renders the page. Status pages set their own title and description.
export function generateMetadata(): Metadata {
  const name = setting("appName");
  return {
    metadataBase: new URL(env.appUrl),
    title: { default: name, template: `%s | ${name}` },
    description:
      "Status pages, uptime checks, alerts, on-call, errors and logs.",
    openGraph: { siteName: name, type: "website", locale: "en_US" },
  };
}

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${SITE_FONTS} h-full`}>
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
