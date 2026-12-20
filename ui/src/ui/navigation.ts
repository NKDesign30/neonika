import type { IconName } from "./icons.js";

// Tab model from the Claude Design export (core.jsx NAV_GROUPS), grouped
// Chat / Control / Agent / Settings.
export type Tab =
  | "chat"
  | "sites"
  | "overview"
  | "activity"
  | "workboard"
  | "sessions"
  | "usage"
  | "cron"
  | "agents"
  | "skills"
  | "nodes"
  | "dreams"
  | "indexer"
  | "transcript"
  | "config"
  | "channels"
  | "logs"
  | "approvals"
  | "devices";

export interface NavItem {
  readonly id: Tab;
  readonly name: string;
  readonly icon: IconName;
}

export interface NavGroup {
  readonly label: string;
  readonly items: readonly NavItem[];
}

// Four zones along the operator's questions (Mobbin-evidenced IA, 2026-07-26):
// "Was passiert gerade?" / "Was läuft, was steht an?" / "Läuft alles?" /
// configuration. Approvals sit with "now" (they wait on the operator), devices
// next to nodes.
export const NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "Now",
    items: [
      { id: "overview", name: "Overview", icon: "barChart" },
      { id: "activity", name: "Activity", icon: "activity" },
      { id: "approvals", name: "Approvals", icon: "sealCheck" },
      { id: "chat", name: "Chat", icon: "messageSquare" },
    ],
  },
  {
    label: "Work",
    items: [
      { id: "workboard", name: "Workboard", icon: "folder" },
      { id: "sessions", name: "Sessions", icon: "fileText" },
      { id: "transcript", name: "Transcripts", icon: "fileText" },
      { id: "dreams", name: "Dreaming", icon: "moon" },
    ],
  },
  {
    label: "System",
    items: [
      { id: "indexer", name: "Indexer", icon: "brain" },
      { id: "cron", name: "Cron", icon: "loader" },
      { id: "usage", name: "Usage", icon: "coins" },
      { id: "nodes", name: "Nodes", icon: "monitor" },
      { id: "devices", name: "Devices", icon: "devices" },
      { id: "logs", name: "Logs", icon: "scrollText" },
    ],
  },
  {
    label: "Configure",
    items: [
      { id: "agents", name: "Agents", icon: "folder" },
      { id: "skills", name: "Skills", icon: "zap" },
      { id: "channels", name: "Channels", icon: "link" },
      { id: "sites", name: "Sites", icon: "globe" },
      { id: "config", name: "Settings", icon: "settings" },
    ],
  },
] as const;

const TAB_TITLES: Record<Tab, string> = {
  chat: "Chat",
  sites: "Sites",
  overview: "Overview",
  activity: "Activity",
  workboard: "Workboard",
  sessions: "Sessions",
  usage: "Usage",
  cron: "Cron",
  agents: "Agents",
  skills: "Skills",
  nodes: "Nodes",
  dreams: "Dreaming",
  indexer: "Indexer",
  transcript: "Transcripts",
  config: "Settings",
  channels: "Channels",
  logs: "Logs",
  approvals: "Approvals",
  devices: "Devices",
};

const ALL_TABS = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id));
const DEFAULT_TAB: Tab = "overview";

export function isTab(value: string): value is Tab {
  return (ALL_TABS as readonly string[]).includes(value);
}

export function titleForTab(tab: Tab): string {
  return TAB_TITLES[tab];
}

// Resolve the active tab from a location hash (#overview etc.), defaulting to
// overview for empty/unknown hashes.
export function tabFromHash(hash: string): Tab {
  const raw = (hash || "").replace(/^#/, "").trim().toLowerCase();
  return isTab(raw) ? raw : DEFAULT_TAB;
}

// Extract a tab from a /mission-control/<view> pathname, or undefined when the
// path is not a mission-control route (so callers can fall back to the hash).
export function tabFromMissionControlPath(pathname: string): Tab | undefined {
  const trimmed = (pathname || "").replace(/\/+$/, "");
  if (trimmed !== "/mission-control" && !trimmed.startsWith("/mission-control/")) {
    return undefined;
  }
  const segment = trimmed.slice("/mission-control".length).replace(/^\//, "").toLowerCase();
  return isTab(segment) ? segment : undefined;
}

// Resolve the active tab from the full location: a /mission-control/<view> path
// (production, served same-origin by the gateway) wins; otherwise the #<view>
// hash (standalone dev under /control-ui/). Unknown values default to overview.
export function tabFromLocation(pathname: string, hash: string): Tab {
  return tabFromMissionControlPath(pathname) ?? tabFromHash(hash);
}

// Canonical mission-control path for a tab — used to keep history in sync when
// the SPA runs under /mission-control/*.
export function missionControlPath(tab: Tab): string {
  return `/mission-control/${tab}`;
}

// True when the SPA is currently served from a mission-control route (production),
// as opposed to standalone dev where hash routing is used instead.
export function isMissionControlLocation(pathname: string): boolean {
  const trimmed = (pathname || "").replace(/\/+$/, "");
  return trimmed === "/mission-control" || trimmed.startsWith("/mission-control/");
}

export { ALL_TABS, DEFAULT_TAB };
