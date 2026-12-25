import type { MetadataRoute } from "next";
import { setting } from "@/lib/settings";

export default function manifest(): MetadataRoute.Manifest {
  const name = setting("appName");
  return {
    name,
    short_name: name,
    description:
      "Status pages, uptime checks, alerts, on-call, errors and logs.",
    start_url: "/app",
    scope: "/",
    display: "minimal-ui",
    background_color: "#f5f5f2",
    theme_color: "#161715",
    icons: [
      { src: "/images/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/images/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/images/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
