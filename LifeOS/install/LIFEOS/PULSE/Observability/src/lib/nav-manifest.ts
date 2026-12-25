// Single source of truth for Pulse's navigation groups, command palette manifest,
// page titles, search areas, observer scopes, and dynamic `g + key` shortcuts.
import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  Boxes,
  Brain,
  Briefcase,
  CheckCircle2,
  Clapperboard,
  Clock,
  Compass,
  Container,
  Cpu,
  DollarSign,
  FileCode,
  FolderKanban,
  Gauge,
  Globe,
  Heart,
  Home,
  Keyboard,
  LayoutDashboard,
  Library,
  ListTodo,
  Lock,
  MapPin,
  MessageSquarePlus,
  Mic,
  PersonStanding,
  Radar,
  Radio,
  Repeat,
  ScrollText,
  Share2,
  ShieldCheck,
  Sparkles,
  Tag,
  Target,
  TreePine,
  TrendingUp,
  UsersRound,
  Waypoints,
  Webhook,
  Wind,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  ALL_MANIFEST_ROUTES,
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  NAV_SECTIONS,
  SUBGROUP_NB,
  findManifestEntry,
  goShortcutsForModules,
  isKnownRoutePath,
  isNavHrefActive,
  normalizeRoutePath,
  observerScopesMap,
  pageTitleForPath,
  searchAreaForPath,
  sectionForPath,
  type GoShortcutItem,
  type HiddenRouteEntry,
  type ModuleFilterInput,
  type NavManifestEntry,
  type NavSectionDef,
  type NavSectionId,
  type ObserverScope,
  type SearchArea,
} from "../../../lib/nav-manifest";

export {
  ALL_MANIFEST_ROUTES,
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  NAV_SECTIONS,
  SUBGROUP_NB,
  findManifestEntry,
  goShortcutsForModules,
  isKnownRoutePath,
  isNavHrefActive,
  normalizeRoutePath,
  observerScopesMap,
  pageTitleForPath,
  searchAreaForPath,
  sectionForPath,
  type GoShortcutItem,
  type HiddenRouteEntry,
  type ModuleFilterInput,
  type NavManifestEntry,
  type NavSectionDef,
  type NavSectionId,
  type ObserverScope,
  type SearchArea,
};

export const ICON_MAP: Record<string, LucideIcon> = {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  Boxes,
  Brain,
  Briefcase,
  CheckCircle2,
  Clapperboard,
  Clock,
  Compass,
  Container,
  Cpu,
  DollarSign,
  FileCode,
  FolderKanban,
  Gauge,
  Globe,
  Heart,
  Home,
  Keyboard,
  LayoutDashboard,
  Library,
  ListTodo,
  Lock,
  MapPin,
  MessageSquarePlus,
  Mic,
  PersonStanding,
  Radar,
  Radio,
  Repeat,
  ScrollText,
  Share2,
  ShieldCheck,
  Sparkles,
  Tag,
  Target,
  TreePine,
  TrendingUp,
  UsersRound,
  Waypoints,
  Webhook,
  Wind,
  Workflow,
  Wrench,
  Zap,
};

export function iconForName(iconName: string): LucideIcon {
  return ICON_MAP[iconName] ?? Compass;
}

export interface NavItem {
  href: string;
  label: string;
  labelNb: string;
  icon: LucideIcon;
  iconName: string;
  section: NavSectionId;
  subgroup?: string;
  goKey?: string;
  searchArea: SearchArea;
  observerScope: ObserverScope;
  /** Palette-only match aliases; the sidebar ignores this field. */
  keywords?: string[];
  /**
   * PULSE.toml [modules] key backing this page. When that module is switched
   * off its tab disappears from the nav and the palette instead of opening a
   * page with no data behind it.
   */
  module?: string;
}

export interface NavGroup {
  id: NavSectionId;
  label: string;
  labelNb: string;
  items: NavItem[];
}

function toNavItem(entry: NavManifestEntry): NavItem {
  return {
    href: entry.href,
    label: entry.label,
    labelNb: entry.labelNb,
    icon: iconForName(entry.iconName),
    iconName: entry.iconName,
    section: entry.section,
    subgroup: entry.subgroup,
    goKey: entry.goKey,
    searchArea: entry.searchArea,
    observerScope: entry.observerScope,
    keywords: entry.keywords,
    module: entry.module,
  };
}

export const navGroups: NavGroup[] = NAV_SECTIONS.map((section) => ({
  id: section.id,
  label: section.label,
  labelNb: section.labelNb,
  items: NAV_ENTRIES.filter((entry) => entry.section === section.id).map(toNavItem),
}));

/** Flat ordered list of every page in the manifest. */
export const paletteEntries: NavItem[] = navGroups.flatMap((g) => g.items);

/** Legacy exports retained for backward compatibility with any external consumer. */
export const tier1Nav: NavItem[] = [
  ...navGroups[0].items.filter((i) => i.href !== "/"),
  ...navGroups[1].items,
  ...navGroups[2].items.filter((i) => i.href !== "/docs"),
];
export const metaNav: NavItem[] = navGroups[3].items.filter((i) => i.href === "/agents");
export const systemHome = "/assistant";
export const systemNav: NavItem[] = [
  ...navGroups[3].items.filter((i) => i.href !== "/agents"),
  ...navGroups[2].items.filter((i) => i.href === "/docs"),
];
