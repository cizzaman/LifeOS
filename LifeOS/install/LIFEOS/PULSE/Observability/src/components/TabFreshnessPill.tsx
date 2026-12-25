"use client";

/**
 * Active-tab data freshness pill (F-008).
 *
 * Mounted in the main shell strip alongside `FreshnessCorner`. Queries
 * `GET /api/tab-freshness?tab=<id>` for the active route and displays a compact
 * monochrome pill with a 7px status key + unified `VizTip` (`side: "below"`).
 * Automatically hidden on `/`, when freshness tier is `"unknown"`, or in print.
 */

import { useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { normalizeRoutePath } from "@/lib/nav-manifest";
import {
  useVizTipProps,
  type VizTipData,
  type VizTipRow,
} from "@/lib/viz-types";
import type { FreshnessData } from "./FreshnessIndicator";

const TAB_FROM_PATH: ReadonlyArray<{ prefix: string; tabId: string }> = [
  { prefix: "/memory/knowledge", tabId: "knowledge" },
  { prefix: "/knowledge", tabId: "knowledge" },
  { prefix: "/memory", tabId: "memory" },
  { prefix: "/telos", tabId: "telos" },
  { prefix: "/worklist", tabId: "worklist" },
  { prefix: "/work", tabId: "work" },
  { prefix: "/projects", tabId: "work" },
  { prefix: "/wishes", tabId: "wishes" },
  { prefix: "/dashboards", tabId: "dashboards" },
  { prefix: "/automations", tabId: "automations" },
  { prefix: "/workshop", tabId: "workshop" },
  { prefix: "/approvals", tabId: "approvals" },
  { prefix: "/jobs", tabId: "jobs" },
  { prefix: "/traffic", tabId: "traffic" },
  { prefix: "/privacy", tabId: "privacy" },
  { prefix: "/shortcuts", tabId: "shortcuts" },
  { prefix: "/health", tabId: "health" },
  { prefix: "/anatomy", tabId: "anatomy" },
  { prefix: "/finances", tabId: "finances" },
  { prefix: "/business", tabId: "business" },
  { prefix: "/services", tabId: "services" },
  { prefix: "/growth", tabId: "growth" },
  { prefix: "/content", tabId: "content" },
  { prefix: "/local", tabId: "local" },
  { prefix: "/travel", tabId: "travel" },
  { prefix: "/gear", tabId: "gear" },
  { prefix: "/assets", tabId: "gear" },
  { prefix: "/books", tabId: "books" },
  { prefix: "/air", tabId: "air" },
  { prefix: "/synapse", tabId: "synapse" },
  { prefix: "/x-likes", tabId: "x-likes" },
  { prefix: "/atlas", tabId: "atlas" },
  { prefix: "/pages", tabId: "pages" },
  { prefix: "/docs", tabId: "docs" },
  { prefix: "/agents", tabId: "agents" },
  { prefix: "/harness", tabId: "harness" },
  { prefix: "/voice", tabId: "voice" },
  { prefix: "/assistant", tabId: "assistant" },
  { prefix: "/algorithm", tabId: "algorithm" },
  { prefix: "/skills", tabId: "skills" },
  { prefix: "/hooks", tabId: "hooks" },
  { prefix: "/upgrades", tabId: "upgrades" },
  { prefix: "/hypotheses", tabId: "hypotheses" },
  { prefix: "/bunker", tabId: "bunker" },
  { prefix: "/arbol", tabId: "arbol" },
  { prefix: "/security", tabId: "security" },
  { prefix: "/conduit", tabId: "conduit" },
  { prefix: "/ledger", tabId: "ledger" },
  { prefix: "/performance", tabId: "performance" },
  { prefix: "/usage", tabId: "usage" },
  { prefix: "/life", tabId: "life" },
];

export function resolveTabFreshnessId(pathname: string | null): string | null {
  if (!pathname) return null;
  const clean = normalizeRoutePath(pathname);
  if (clean === "/") return null;
  for (const m of TAB_FROM_PATH) {
    if (clean === m.prefix || clean.startsWith(`${m.prefix}/`)) {
      return m.tabId;
    }
  }
  return null;
}

function formatAge(daysOld: number | null): string {
  if (daysOld == null || !Number.isFinite(daysOld)) return "";
  if (daysOld < 1) return "i dag";
  if (daysOld < 2) return "1d";
  if (daysOld < 60) return `${Math.floor(daysOld)}d`;
  return `${Math.round(daysOld / 30)}mnd`;
}

const TIER_META: Record<
  Exclude<FreshnessData["tier"], "unknown">,
  { color: string; label: string }
> = {
  fresh: { color: "var(--ok)", label: "Fersk" },
  aging: { color: "var(--warn)", label: "Aldrende" },
  stale: { color: "var(--err)", label: "Utdatert" },
};

export function TabFreshnessPill({ className = "" }: { className?: string }) {
  const pathname = usePathname();
  const tabId = resolveTabFreshnessId(pathname);
  const [data, setData] = useState<FreshnessData | null>(null);

  useEffect(() => {
    if (!tabId) {
      setData(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/tab-freshness?tab=${encodeURIComponent(tabId)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload: (FreshnessData & { perFile?: FreshnessData["perFile"] }) | null) => {
        if (cancelled || !payload || payload.tier === "unknown") {
          if (!cancelled) setData(null);
          return;
        }
        setData({
          dataDate: payload.dataDate ?? null,
          label: payload.label ?? "",
          daysOld: payload.daysOld ?? null,
          tier: payload.tier ?? "unknown",
          perFile: Array.isArray(payload.perFile) ? payload.perFile : [],
        });
      })
      .catch(() => {
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tabId]);

  const tip = useMemo<VizTipData | undefined>(() => {
    if (!data || data.tier === "unknown") return undefined;
    const dated = data.perFile
      .filter((f) => Boolean(f.date))
      .sort((a, b) => (a.date! < b.date! ? -1 : 1));
    const undatedCount = data.perFile.length - dated.length;
    const rows: VizTipRow[] = dated.slice(0, 6).map((f) => ({
      label: f.name,
      value: f.date ?? "",
    }));
    if (undatedCount > 0) {
      rows.push({
        label: "Uten dato",
        value: `${undatedCount} ${undatedCount === 1 ? "fil" : "filer"}`,
        muted: true,
      });
    }
    return {
      title: `Datakilder (${tabId ?? ""})`,
      subtitle: data.label || undefined,
      rows: rows.length > 0 ? rows : undefined,
      side: "below",
    };
  }, [data, tabId]);

  const tipProps = useVizTipProps(tip);

  if (!tabId || !data || data.tier === "unknown") return null;

  const meta = TIER_META[data.tier];
  const age = formatAge(data.daysOld);

  return (
    <button
      type="button"
      {...tipProps}
      aria-label={`Faneferskhet: ${meta.label}${age ? ` (${age})` : ""}`}
      className={cn("tab-freshness-pill print-hidden", className)}
    >
      <span className="fig-key" style={{ color: meta.color }} aria-hidden />
      <span>{meta.label}</span>
      {age && <span className="text-ink-3 tabular-nums">· {age}</span>}
    </button>
  );
}

export default TabFreshnessPill;
