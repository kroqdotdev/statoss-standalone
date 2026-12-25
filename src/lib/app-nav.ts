import { onCallOn } from "./on-call";
import { canManage, type Team } from "./teams";

/**
 * The sections of the dashboard's areas, in one place: Settings' grouped
 * section list and On-call's tabs read the same lists.
 */

export interface NavItem {
  href: string;
  label: string;
}

export interface NavGroup {
  /** "You", "Team": said above its items. */
  label: string;
  items: NavItem[];
}

/**
 * Settings' sections, grouped: the person's own and the team's. Paging
 * shows with on-call, Single sign-on and the audit log for managers.
 */
export function settingsGroups(team: Team): NavGroup[] {
  const you: NavItem[] = [
    { href: "/app/account", label: "Profile" },
    { href: "/app/account/security", label: "Security" },
    ...(onCallOn() ? [{ href: "/app/account/paging", label: "Paging" }] : []),
    { href: "/app/account/connected-apps", label: "Connected apps" },
    { href: "/app/account/data", label: "Your data" },
  ];
  const teamItems: NavItem[] = [
    { href: "/app/account/team", label: "Members" },
    { href: "/app/account/alerts", label: "Destinations" },
    { href: "/app/account/keys", label: "API keys" },
    ...(canManage(team)
      ? [
          { href: "/app/account/sso", label: "Single sign-on" },
          { href: "/app/account/audit", label: "Audit log" },
        ]
      : []),
    { href: "/app/account/logs", label: "Logs" },
  ];
  return [
    { label: "You", items: you },
    { label: "Team", items: teamItems },
  ];
}

export const ON_CALL_ITEMS: NavItem[] = [
  { href: "/app/on-call", label: "Alerts" },
  { href: "/app/on-call/schedules", label: "Schedules" },
  { href: "/app/on-call/escalation", label: "Escalation" },
  { href: "/app/on-call/sources", label: "Sources" },
  { href: "/app/on-call/load", label: "Load" },
];
