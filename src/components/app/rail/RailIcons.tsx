/**
 * The rail's icons: 24-unit squares, drawn in the current text colour with
 * the pulse mark's round line ends.
 */

const STROKE = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function Icon({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`h-5 w-5 shrink-0 ${className}`}
      {...STROKE}
    >
      {children}
    </svg>
  );
}

export type RailIconName =
  | "now"
  | "pages"
  | "logs"
  | "apps"
  | "help"
  | "issues"
  | "explore"
  | "dashboards"
  | "oncall"
  | "settings"
  | "support"
  | "docs"
  | "operations"
  | "overview"
  | "monitors"
  | "incidents"
  | "project"
  | "grid"
  | "plus";

export function RailIcon({
  name,
  className,
}: {
  name: RailIconName;
  className?: string;
}) {
  switch (name) {
    case "now":
      return (
        <Icon className={className}>
          <polyline points="2.5,13 7,13 9,9.5 11.5,15.5 14,6 16.5,17 18.5,13 21.5,13" />
        </Icon>
      );
    case "pages":
      return (
        <Icon className={className}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <path d="M3.5 9h17M7 13h6M7 16h4" />
        </Icon>
      );
    case "logs":
      return (
        <Icon className={className}>
          <path d="M4 6.5h16M4 10.5h10M4 14.5h16M4 18.5h7" />
        </Icon>
      );
    case "apps":
      return (
        <Icon className={className}>
          <path d="M12 3.5 19.5 7.75v8.5L12 20.5l-7.5-4.25v-8.5z" />
          <path d="M4.5 7.75 12 12l7.5-4.25M12 12v8.5" />
        </Icon>
      );
    case "help":
      return (
        <Icon className={className}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4M12 16.6v.3" />
        </Icon>
      );
    case "issues":
      return (
        <Icon className={className}>
          <rect x="4" y="4" width="16" height="5" rx="1.5" />
          <path d="M5.5 12.5h13M7 16.5h10M8.5 20h7" />
        </Icon>
      );
    case "explore":
      return (
        <Icon className={className}>
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="M15.5 15.5 20.5 20.5M8 10.5h5M10.5 8v5" />
        </Icon>
      );
    case "dashboards":
      return (
        <Icon className={className}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="2" />
          <path d="M8 16v-3M12 16V8.5M16 16v-5" />
        </Icon>
      );
    case "oncall":
      return (
        <Icon className={className}>
          <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" />
          <path d="M10 20.5a2 2 0 0 0 4 0" />
        </Icon>
      );
    case "settings":
      return (
        <Icon className={className}>
          <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
          <circle cx="15" cy="7" r="2" />
          <circle cx="9" cy="17" r="2" />
        </Icon>
      );
    case "support":
      return (
        <Icon className={className}>
          <path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16h-6l-4.5 4v-4h0A2.5 2.5 0 0 1 4.5 13.5z" />
        </Icon>
      );
    case "docs":
      return (
        <Icon className={className}>
          <path d="M5 4.5h9.5l4.5 4.5v10.5H5z" />
          <path d="M14 4.5V9h5M8.5 13h7M8.5 16.5h5" />
        </Icon>
      );
    case "operations":
      return (
        <Icon className={className}>
          <rect x="4" y="4" width="16" height="6.5" rx="1.5" />
          <rect x="4" y="13.5" width="16" height="6.5" rx="1.5" />
          <path d="M7.5 7.25h.01M7.5 16.75h.01" />
        </Icon>
      );
    // A project's overview: one wide tile over two.
    case "overview":
      return (
        <Icon className={className}>
          <rect x="3.5" y="4" width="17" height="7" rx="1.5" />
          <rect x="3.5" y="14" width="7" height="6" rx="1.5" />
          <rect x="13.5" y="14" width="7" height="6" rx="1.5" />
        </Icon>
      );
    // A check that passed.
    case "monitors":
      return (
        <Icon className={className}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M8.3 12.4 11 15l4.8-5.6" />
        </Icon>
      );
    // A flag on its pole.
    case "incidents":
      return (
        <Icon className={className}>
          <path d="M6 20.5v-16M6 5.5h12l-2.8 4 2.8 4H6" />
        </Icon>
      );
    // A project's own settings: a cog, apart from the team's sliders.
    case "project":
      return (
        <Icon className={className}>
          <circle cx="12" cy="12" r="3.2" />
          <path d="M12 3.5v2.7M12 17.8v2.7M3.5 12h2.7M17.8 12h2.7M6 6l1.9 1.9M16.1 16.1 18 18M6 18l1.9-1.9M16.1 7.9 18 6" />
        </Icon>
      );
    // All projects: four tiles.
    case "grid":
      return (
        <Icon className={className}>
          <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
          <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
          <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
          <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
        </Icon>
      );
    case "plus":
      return (
        <Icon className={className}>
          <path d="M12 5.5v13M5.5 12h13" />
        </Icon>
      );
  }
}
