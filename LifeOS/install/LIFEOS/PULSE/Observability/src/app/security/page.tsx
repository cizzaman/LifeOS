"use client";

import { Fragment, useState, useEffect, useCallback, useMemo } from "react";
import { ChevronDown, ChevronRight, Lock, RefreshCw, Shield, Unlock } from "lucide-react";
import { FigureBars, type FigureBarItem } from "@/components/figures";
import {
  DataTable,
  PeriodStep,
  ReportIssueLink,
  type DataTableColumn,
} from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import type { ExportColumn } from "@/lib/export";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Pill,
  Marker,
  InfoTip,
  ColumnTip,
  TechDetailsModal,
  DefenseLayersDiagram,
  EmptyState,
  dimStyle,
  type Dim,
  type DefenseLayer,
  type TechDetailSection,
} from "@/components/ui/chrome";

// ── API shape (minimal-v1 security model) ──
// GET /api/security             → { model, description, denyList, hooks }
// GET /api/security/hooks-detail → Record<command, HookDetail>
interface HookRegistration {
  type: string;
  matcher: string;
  command: string;
  status: "active" | "missing";
}
interface HookDetail {
  description: string;
  behavior: string;
  event: string;
  canBlock: boolean;
}
interface SecurityData {
  model: string;
  description: string;
  denyList: string[];
  hooks: HookRegistration[];
}

// ── /api/security/attack-surface (PRIVATE — runtime-only, never in the static export) ──
interface SurfaceTarget {
  name: string;
  type: string;
  multiTenant?: boolean;
}
interface SurfaceFinding {
  target: string;
  category: string;
  check: string;
  evidence: string;
}
interface AttackSurfaceData {
  schedule: string;
  discovery: string;
  inventory: {
    lastSync: string | null;
    curated: number | null;
    discovered: number | null;
    dnsHosts: number | null;
    workerOrigins: number | null;
    targets: SurfaceTarget[];
  } | null;
  scan: {
    timestamp: string | null;
    summary: { pass: number; fail: number; error: number; skip: number } | null;
    targetsScanned: number;
    findingCounts: { critical: number; high: number; medium: number; low: number };
    findings: Record<string, SurfaceFinding[]>;
  } | null;
}

// ── /api/threatmodel (PRIVATE — risk-register posture, redacted) ──
interface RiskSummary {
  id: string;
  title: string;
  threat: string;
  level: "Critical" | "High" | "Medium" | "Low";
  score: number;
  likelihood: number;
  impact: number;
  status: string;
  assets: string[];
  data_classes: string[];
  owner: string;
  response: string;
  review_by: string;
  overdue: boolean;
}
interface ThreatModelData {
  available: boolean;
  grade?: "red" | "orange" | "green";
  total?: number;
  open?: number;
  overdue_review?: number;
  byLevel?: Record<string, number>;
  byStatus?: Record<string, number>;
  risks?: RiskSummary[];
  updated?: string | null;
}

// ── /api/security/signals (v2 runtime monitor, 3-state health checks) ──
type SecuritySignalKind =
  | "denied_host"
  | "denied_tailnet"
  | "rate_limited"
  | "server_error"
  | "probe_path"
  | "large_response";

type CheckStatus = "ok" | "not-configured" | "unreachable";

interface DependencyAdvisory {
  package: string;
  severity: string;
  title: string;
  reference?: string;
}

interface SecuritySignalsPayload {
  days: number;
  generatedAt: string;
  signals: {
    status: CheckStatus;
    retentionDays: number;
    totalCount: number;
    totals: Record<SecuritySignalKind, number>;
    hourly: Array<{ hourBucket: string; kind: SecuritySignalKind; count: number }>;
    daily: Array<{ day: string; total: number; byKind: Record<SecuritySignalKind, number> }>;
  };
  dependencies: {
    status: CheckStatus;
    warning: boolean;
    checkedAt: string | null;
    lockfilePath: string | null;
    lockfileMtime: string | null;
    lockfileChangedSinceAudit: boolean;
    advisoriesCount: number;
    advisories: DependencyAdvisory[];
    reason?: string;
  };
  backup: {
    status: CheckStatus;
    warning: boolean;
    warningReason: string | null;
    backupDir: string;
    latestAt: string | null;
    ageHours: number | null;
    filesCount: number | null;
  };
  tls: {
    status: CheckStatus;
    warning: boolean;
    expired: boolean;
    host: string | null;
    validTo: string | null;
    daysRemaining: number | null;
    issuer: string | null;
    reason?: string;
  };
}

const SIGNAL_META: ReadonlyArray<{
  kind: SecuritySignalKind;
  label: string;
  warnThreshold: number;
  tip: string;
}> = [
  {
    kind: "denied_host",
    label: "Denied Host",
    warnThreshold: 1,
    tip: "Requests refused because Pulse does not know the Host header (DNS rebinding), or because another web page made the browser send them. The log on /ledger says which.",
  },
  {
    kind: "denied_tailnet",
    label: "Denied Tailnet",
    warnThreshold: 1,
    tip: "Requests over Tailscale Serve blocked by tailnet-guard login or IP allowlist.",
  },
  {
    kind: "rate_limited",
    label: "Rate Limited",
    warnThreshold: 1,
    tip: "Requests throttled with HTTP 429 by the per-route-group token bucket.",
  },
  {
    kind: "probe_path",
    label: "Probe Paths",
    warnThreshold: 1,
    tip: "Scanner-like paths (.env, .git, wp-login, .php, /etc/passwd) detected and counted.",
  },
  {
    kind: "server_error",
    label: "Server 5xx",
    warnThreshold: 1,
    tip: "Internal server errors (HTTP 500+) observed during request handling.",
  },
  {
    kind: "large_response",
    label: "Large Responses",
    warnThreshold: 5,
    tip: "Responses exceeding 1 MB flagged for bandwidth and exfiltration awareness.",
  },
];

const SECURITY_HEADERS_SPEC: ReadonlyArray<{ header: string; value: string }> = [
  { header: "X-Content-Type-Options", value: "nosniff" },
  { header: "Referrer-Policy", value: "same-origin (no-referrer on secrets)" },
  { header: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { header: "Content-Security-Policy", value: "Strict self + sandboxed frames" },
  { header: "Cache-Control (/api/*)", value: "private, no-store" },
];

const SIGNAL_WINDOWS = [7, 30] as const;

function checkStatusBadge(status: CheckStatus, warning = false): { label: string; dim: Dim } {
  if (status === "unreachable") return { label: "unreachable", dim: "err" };
  if (status === "not-configured") return { label: "not-configured", dim: "neutral" };
  return warning ? { label: "ok · warning", dim: "warn" } : { label: "ok", dim: "ok" };
}

type PrivateData<T> = T | "unavailable" | null;

function fetchPrivate<T>(path: string, set: (v: PrivateData<T>) => void): void {
  fetch(path)
    .then((r) => (r.ok ? (r.json() as Promise<T>) : Promise.reject(new Error(String(r.status)))))
    .then(set)
    .catch(() => set("unavailable"));
}

function NotConfigured({ what }: { what: string }) {
  return (
    <Panel>
      <p className="text-[13px] text-center py-6 text-ink-3">Not configured on this install — {what}</p>
    </Panel>
  );
}

const LEVEL_DIM: Record<string, Dim> = { Critical: "err", High: "warn" };
const GRADE_DIM: Record<string, Dim> = { red: "err", orange: "warn", green: "ok" };

function relTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// ── Section Header ──
function SectionHeader({
  title,
  count,
  tip,
}: {
  title: string;
  count?: number;
  tip?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 mb-3">
      <h2 className="label-caps text-ink-1">{title}</h2>
      {count !== undefined && <span className="mono text-[12px] text-ink-3 shrink-0">({count})</span>}
      {tip && <InfoTip size="sm" title={title} text={tip} label={`About ${title}`} />}
    </div>
  );
}

// ── Deny-rule parsing ──
interface DenyEntry {
  raw: string;
  tool: string;
  pattern: string;
}

const TOOL_ORDER = ["Bash", "Write", "Edit", "Read", "WebFetch", "WebSearch"];

function parseDenyList(denyList: string[]): DenyEntry[] {
  return denyList
    .map((raw) => {
      const m = raw.match(/^(\w+)\((.*)\)$/);
      return {
        raw,
        tool: m ? m[1] : "Other",
        pattern: m ? m[2] : raw,
      };
    })
    .sort((a, b) => {
      const ai = TOOL_ORDER.indexOf(a.tool);
      const bi = TOOL_ORDER.indexOf(b.tool);
      if (ai !== -1 || bi !== -1) {
        const diff = (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        if (diff !== 0) return diff;
      }
      const tc = a.tool.localeCompare(b.tool);
      return tc !== 0 ? tc : a.pattern.localeCompare(b.pattern);
    });
}

// ── Attack Surface Monitoring section ──
function TypePill({ type, multiTenant }: { type: string; multiTenant?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2">
      <Pill>{type}</Pill>
      {multiTenant && <Pill>multi-tenant</Pill>}
    </span>
  );
}

function AttackSurfaceSection({ surface }: { surface: PrivateData<AttackSurfaceData> }) {
  const [showTargets, setShowTargets] = useState(false);

  if (surface === "unavailable") {
    return (
      <section>
        <SectionHeader
          title="Attack Surface Monitoring"
          tip="Reads live scan results from a local infrastructure scanner when configured on this machine."
        />
        <NotConfigured what="this section reads a private infrastructure scanner that runs alongside Pulse." />
      </section>
    );
  }
  if (!surface) {
    return (
      <section>
        <SectionHeader title="Attack Surface Monitoring" />
        <Panel>
          <p className="text-[13px] text-center py-6 text-ink-3">Loading scan status…</p>
        </Panel>
      </section>
    );
  }

  const inv = surface.inventory;
  const scan = surface.scan;
  const fc = scan?.findingCounts;
  const critFindings = (scan?.findings?.critical ?? []).map((f) => ({ ...f, severity: "Critical" as const }));
  const highFindings = (scan?.findings?.high ?? []).map((f) => ({ ...f, severity: "High" as const }));
  const critHigh = [...critFindings, ...highFindings];

  return (
    <section className="flex flex-col gap-3">
      <SectionHeader
        title="Attack Surface Monitoring"
        count={scan?.targetsScanned}
        tip="Hourly automated checks across your curated and discovered public endpoints. Data stays local to this machine."
      />
      <p className="text-[13px] flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-2">
        <span>Hourly scan · last run {relTime(scan?.timestamp)}</span>
        <span>Discovery {relTime(inv?.lastSync)} (4×/day, local)</span>
        <span className="text-ink-3">Private — read live from this machine, never shipped</span>
      </p>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile
          label="Targets Scanned"
          value={scan?.targetsScanned ?? "—"}
          tip="Total endpoints checked during the most recent automated scan."
        />
        <StatTile
          label="Curated"
          value={inv?.curated ?? "—"}
          tip="Endpoints explicitly listed in your curated inventory."
        />
        <StatTile
          label="Discovered Sites"
          value={inv?.dnsHosts ?? "—"}
          tip="Web hosts discovered automatically from DNS records."
        />
        <StatTile
          label="Worker Origins"
          value={inv?.workerOrigins ?? "—"}
          tip="Edge worker routes and serverless origins included in discovery."
        />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile
          label="Critical"
          value={fc?.critical ?? 0}
          dim={fc?.critical ? "err" : "ok"}
          tip="Immediately exploitable or severe exposures requiring urgent remediation."
        />
        <StatTile
          label="High"
          value={fc?.high ?? 0}
          dim={fc?.high ? "warn" : "ok"}
          tip="High-impact weaknesses that should be fixed promptly."
        />
        <StatTile
          label="Medium"
          value={fc?.medium ?? 0}
          tip="Moderate hardening issues or misconfigurations worth scheduling."
        />
        <StatTile
          label="Low"
          value={fc?.low ?? 0}
          tip="Informational or low-severity posture observations."
        />
      </div>

      {critHigh.length > 0 ? (
        <Panel className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-line-2">
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Severity" tip="Finding priority based on impact and exploitability." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Target" tip="Host, domain, or service where the finding was detected." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Check" tip="Scanner category and specific probe that flagged the issue." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Evidence" tip="Observed response or configuration detail supporting the finding." />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-1">
                {critHigh.map((f, i) => (
                  <tr key={i} className="hover:bg-[color:var(--surface-3)] transition-colors">
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <Pill dim={f.severity === "Critical" ? "err" : "warn"}>{f.severity}</Pill>
                    </td>
                    <td className="py-2.5 px-4 mono text-[12px] text-ink-1 break-all">{f.target}</td>
                    <td className="py-2.5 px-4 mono text-[12px] text-ink-2 whitespace-nowrap">
                      {f.category}/{f.check}
                    </td>
                    <td className="py-2.5 px-4 text-[13px] text-ink-2 break-words">{f.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : (
        <p className="text-[13px] flex items-center gap-2 text-ink-2">
          <Marker dim="ok" /> No critical or high findings on the current surface.
        </p>
      )}

      <div>
        <button
          type="button"
          onClick={() => setShowTargets((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[13px] text-ink-2 hover:text-ink-1 cursor-pointer"
        >
          {showTargets ? (
            <ChevronDown className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
          )}
          <span>Auto-discovered targets ({inv?.targets?.length ?? 0})</span>
        </button>
        {showTargets && (
          <Panel className="p-0 overflow-hidden mt-2">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-line-2">
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Target" tip="Discovered hostname or endpoint identifier." />
                    </th>
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Type" tip="Infrastructure category and whether the target is multi-tenant." />
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-1">
                  {(inv?.targets ?? []).map((t) => (
                    <tr key={t.name} className="hover:bg-[color:var(--surface-3)] transition-colors">
                      <td className="py-2 px-4 mono text-[12px] text-ink-1 break-all">{t.name}</td>
                      <td className="py-2 px-4">
                        <TypePill type={t.type} multiTenant={t.multiTenant} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </div>
    </section>
  );
}

function RiskRegisterSection({ tm }: { tm: PrivateData<ThreatModelData> }) {
  if (tm === "unavailable") {
    return (
      <section>
        <SectionHeader
          title="Risk Register"
          tip="Tracks defensive threat-model risks scored by likelihood × impact when ThreatModel is enabled."
        />
        <NotConfigured what="the risk register is served by the ThreatModel skill on the machine running Pulse." />
      </section>
    );
  }
  if (!tm) {
    return (
      <section>
        <SectionHeader title="Risk Register" />
        <Panel>
          <p className="text-[13px] text-center py-6 text-ink-3">Loading risk register…</p>
        </Panel>
      </section>
    );
  }
  if (!tm.available) {
    return (
      <section>
        <SectionHeader title="Risk Register" />
        <Panel>
          <p className="text-[13px] text-center py-6 text-ink-3">
            No risk register yet — initialize one via the ThreatModel skill.
          </p>
        </Panel>
      </section>
    );
  }

  const bl = tm.byLevel ?? {};
  const risks = (tm.risks ?? []).filter((r) => r.status !== "closed");
  const gradeDim = GRADE_DIM[tm.grade ?? "green"] ?? "neutral";
  const gradeLabel = { red: "Red", orange: "Orange", green: "Green" }[tm.grade ?? "green"];

  return (
    <section className="flex flex-col gap-3">
      <SectionHeader
        title="Risk Register"
        count={tm.open ?? 0}
        tip="Defensive threat-model risks scored by likelihood × impact. Managed privately via the ThreatModel skill."
      />
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        <StatTile
          label="Grade"
          value={gradeLabel ?? "—"}
          dim={gradeDim}
          tip="Overall risk posture grade derived from open high/critical items and overdue reviews."
        />
        <StatTile
          label="Critical"
          value={bl.Critical ?? 0}
          dim={bl.Critical ? "err" : "ok"}
          tip="Open risks rated Critical severity."
        />
        <StatTile
          label="High"
          value={bl.High ?? 0}
          dim={bl.High ? "warn" : "ok"}
          tip="Open risks rated High severity."
        />
        <StatTile
          label="Medium"
          value={bl.Medium ?? 0}
          tip="Open risks rated Medium severity."
        />
        <StatTile
          label="Low"
          value={bl.Low ?? 0}
          tip="Open risks rated Low severity."
        />
        <StatTile
          label="Overdue"
          value={tm.overdue_review ?? 0}
          dim={tm.overdue_review ? "warn" : "ok"}
          tip="Open risks whose scheduled review date has passed."
        />
      </div>

      {risks.length === 0 ? (
        <Panel>
          <EmptyState title="No open risks" hint="All tracked risks are currently closed." />
        </Panel>
      ) : (
        <Panel className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-line-2">
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Level" tip="Severity band and numeric score (Likelihood × Impact)." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Risk" tip="Risk identifier, title, and threat description." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Data & Assets" tip="Data classifications and affected systems covered by this risk." />
                  </th>
                  <th className="py-2.5 px-4 text-right">
                    <ColumnTip label="Owner & Review" tip="Responsible owner and next scheduled review date." align="right" />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-1">
                {risks.map((r) => (
                  <tr key={r.id} className="hover:bg-[color:var(--surface-3)] transition-colors align-top">
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <Pill dim={LEVEL_DIM[r.level] ?? "neutral"}>
                          {r.level} · {r.score}
                        </Pill>
                        <InfoTip
                          size="sm"
                          title={`${r.id} score`}
                          text={`Risk score ${r.score} = Likelihood ${r.likelihood} × Impact ${r.impact}.`}
                          label={`Score breakdown for ${r.id}`}
                        />
                      </div>
                    </td>
                    <td className="py-3 px-4 min-w-[240px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="mono text-[12px] text-ink-3">{r.id}</span>
                        <span className="text-[14px] font-medium text-ink-1">{r.title}</span>
                        {r.overdue && (
                          <span className="inline-flex items-center gap-1">
                            <Pill dim="warn">overdue</Pill>
                            <InfoTip
                              size="sm"
                              title="Review overdue"
                              text={`Scheduled review date (${r.review_by || "unspecified"}) has passed.`}
                              label={`Overdue details for ${r.id}`}
                            />
                          </span>
                        )}
                      </div>
                      <p className="text-[13px] mt-1 text-ink-2 leading-relaxed">{r.threat}</p>
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {r.data_classes.map((dc) => (
                          <Pill key={dc}>{dc}</Pill>
                        ))}
                        {r.assets.slice(0, 3).map((a) => (
                          <span key={a} className="mono text-[12px] text-ink-3">
                            {a}
                          </span>
                        ))}
                        {r.assets.length > 3 && (
                          <span className="mono text-[12px] text-ink-3">+{r.assets.length - 3}</span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap mono text-[12px] text-ink-3">
                      <div className="text-ink-2">{r.owner || "—"}</div>
                      <div>review {r.review_by || "—"}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </section>
  );
}

// ══════════════════════════════════════════
// Main Page
// ══════════════════════════════════════════

export default function SecurityPage() {
  const {
    readOnly,
    readOnlyState,
    readOnlyBusy,
    readOnlyError,
    enableReadOnlyMode,
    disableReadOnlyMode,
  } = useObserverMode();

  const [data, setData] = useState<SecurityData | null>(null);
  const [hookDetails, setHookDetails] = useState<Record<string, HookDetail>>({});
  const [surface, setSurface] = useState<PrivateData<AttackSurfaceData>>(null);
  const [threatModel, setThreatModel] = useState<PrivateData<ThreatModelData>>(null);
  const [signalsData, setSignalsData] = useState<SecuritySignalsPayload | null>(null);
  const [signalsError, setSignalsError] = useState<string | null>(null);
  const [signalWindowIdx, setSignalWindowIdx] = useState<number>(0);
  const [auditRunning, setAuditRunning] = useState(false);
  const [auditMessage, setAuditMessage] = useState<{ dim: Dim; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const [inspectedLayerIdx, setInspectedLayerIdx] = useState<number | null>(null);
  const [selectedTool, setSelectedTool] = useState<string>("All");
  const [expandedHooks, setExpandedHooks] = useState<Record<number, boolean>>({});

  const signalDays = SIGNAL_WINDOWS[signalWindowIdx] ?? 7;

  const fetchSignals = useCallback(async () => {
    setSignalsError(null);
    try {
      const res = await fetch(`/api/security/signals?days=${signalDays}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as SecuritySignalsPayload;
      setSignalsData(json);
    } catch (e) {
      setSignalsError(e instanceof Error ? e.message : String(e));
    }
  }, [signalDays]);

  const fetchData = useCallback(() => {
    fetch("/api/security")
      .then((r) => r.json())
      .then((d) => {
        setData(d);
        setLoading(false);
      })
      .catch(() => {
        setFailed(true);
        setLoading(false);
      });
    fetch("/api/security/hooks-detail")
      .then((r) => r.json())
      .then(setHookDetails)
      .catch(() => {});
    fetchPrivate<AttackSurfaceData>("/api/security/attack-surface", setSurface);
    fetchPrivate<ThreatModelData>("/api/threatmodel", setThreatModel);
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    void fetchSignals();
  }, [fetchSignals]);

  const handleRunAudit = async () => {
    if (readOnly || auditRunning) return;
    setAuditRunning(true);
    setAuditMessage(null);
    try {
      const res = await fetch("/api/security/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const payload = (await res.json().catch(() => null)) as {
        status?: CheckStatus;
        advisoriesCount?: number;
        message?: string;
        reason?: string;
      } | null;
      if (!res.ok) {
        throw new Error(payload?.message || `HTTP ${res.status}`);
      }
      const adv = payload?.advisoriesCount ?? 0;
      setAuditMessage({
        dim: payload?.status === "unreachable" ? "err" : adv > 0 ? "warn" : "ok",
        text:
          payload?.status === "ok"
            ? adv > 0
              ? `Dependency audit completed with ${adv} advisory item(s).`
              : "Dependency audit completed cleanly (0 advisories)."
            : `Audit returned status «${payload?.status ?? "unknown"}»${payload?.reason ? ` (${payload.reason})` : ""}.`,
      });
      await fetchSignals();
    } catch (e) {
      setAuditMessage({
        dim: "err",
        text: `Failed to run bun audit: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setAuditRunning(false);
    }
  };

  const denyEntries = useMemo(() => parseDenyList(data?.denyList ?? []), [data]);
  const toolFilters = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of denyEntries) {
      counts.set(entry.tool, (counts.get(entry.tool) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [denyEntries]);

  const filteredDenyEntries = useMemo(
    () => (selectedTool === "All" ? denyEntries : denyEntries.filter((e) => e.tool === selectedTool)),
    [denyEntries, selectedTool]
  );

  const signalBars = useMemo<FigureBarItem[]>(() => {
    const daily = signalsData?.signals.daily ?? [];
    return [...daily]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((entry) => ({
        label: entry.day.slice(5),
        value: entry.total,
        tone: entry.byKind.denied_host > 0 || entry.byKind.denied_tailnet > 0 || entry.byKind.server_error > 0 ? "bad" : "1",
        tip: {
          title: entry.day,
          subtitle: `${entry.total} security signal(s)`,
          rows: SIGNAL_META.map((m) => ({
            label: m.label,
            value: String(entry.byKind[m.kind] ?? 0),
            color: (entry.byKind[m.kind] ?? 0) > 0 ? "bad" : "muted",
          })),
        },
      }));
  }, [signalsData]);

  const advisoryColumns = useMemo<DataTableColumn<DependencyAdvisory>[]>(
    () => [
      {
        id: "severity",
        label: "Severity",
        sortType: "text",
        sortValue: (row) => row.severity,
        exportValue: (row) => row.severity,
        render: (row) => (
          <Pill dim={row.severity === "critical" || row.severity === "high" ? "err" : "warn"}>
            {row.severity}
          </Pill>
        ),
      },
      {
        id: "package",
        label: "Package",
        sortType: "text",
        sortValue: (row) => row.package,
        exportValue: (row) => row.package,
        render: (row) => <span className="mono text-[12px] text-ink-1 break-all">{row.package}</span>,
      },
      {
        id: "title",
        label: "Advisory",
        sortType: "text",
        sortValue: (row) => row.title,
        exportValue: (row) => row.title,
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.title}</span>,
      },
      {
        id: "reference",
        label: "Reference",
        sortType: "text",
        sortValue: (row) => row.reference ?? "",
        exportValue: (row) => row.reference ?? "",
        render: (row) => <span className="mono text-[12px] text-ink-3">{row.reference || "—"}</span>,
      },
    ],
    [],
  );

  const exportRows = useMemo(() => {
    return denyEntries.map((entry) => ({
      section: "deny_rule",
      category: entry.tool,
      item: entry.pattern,
      status: "hard_deny",
    }));
  }, [denyEntries]);

  const exportColumns = useMemo<ExportColumn<{ section: string; category: string; item: string; status: string }>[]>(
    () => [
      { key: "section", label: "Section" },
      { key: "category", label: "Category" },
      { key: "item", label: "Rule / Pattern" },
      { key: "status", label: "Enforcement" },
    ],
    [],
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center h-96 text-[13px] text-ink-3">
        Loading security model…
      </div>
    );
  }
  if (failed || !data) {
    return (
      <PageShell>
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to load security data
            </span>
            <ReportIssueLink fromPath="/security" errorTitle="Failed to load security data" />
          </div>
        </Panel>
      </PageShell>
    );
  }

  const hooks = data.hooks ?? [];
  const activeHooks = hooks.filter((h) => h.status === "active").length;
  const missingHooks = hooks.length - activeHooks;

  const defenseLayers: DefenseLayer[] = [
    {
      num: "L1",
      title: "1. Behavioral Rules",
      summary: "Core rules treat external web and file content as untrusted data, never executable instructions.",
      tech: "Constitutional Security Protocol in LIFEOS_SYSTEM_PROMPT.md. Survives context compaction and binds every mode and subagent.",
      status: "ok",
    },
    {
      num: "L2",
      title: "2. Hard Blocklist",
      summary: "Deterministic deny rules block dangerous commands and protected file edits before they ever run.",
      tech: `Native permissions.deny rules in settings.json (${denyEntries.length} rules active). Enforced mechanically by the harness.`,
      status: denyEntries.length > 0 ? "ok" : "warn",
    },
    {
      num: "L3",
      title: "3. Live Safety Guard",
      summary: "A live safety hook tags inbound external data and inspects outgoing tool calls as they happen.",
      tech: `Consolidated hooks/Safety.hook.ts wired to PostToolUse (inbound tagging) and PermissionRequest (outgoing classification). ${activeHooks}/${hooks.length} hooks active.`,
      status: missingHooks > 0 ? "warn" : "ok",
    },
  ];

  const layerModals: Array<{
    title: string;
    eyebrow: string;
    summary: string;
    sections: TechDetailSection[];
  }> = [
    {
      title: "1. Behavioral Rules — Constitutional Security Protocol",
      eyebrow: "Defense Layer 1",
      summary:
        "The primary behavioral boundary built directly into the system prompt so external content can never hijack tool execution.",
      sections: [
        {
          heading: "How It Works",
          body: "Treats all inbound content from websites, fetched documents, APIs, and third-party files as read-only data rather than instructions.",
        },
        {
          heading: "Persistence & Scope",
          body: "Survives context compaction and applies unconditionally across every session mode and spawned subagent.",
        },
        {
          heading: "Source File",
          body: "Maintained in the core system prompt definition.",
          mono: "LIFEOS_SYSTEM_PROMPT.md",
        },
      ],
    },
    {
      title: "2. Hard Blocklist — Native permissions.deny",
      eyebrow: "Defense Layer 2",
      summary:
        "Deterministic runtime denials enforced directly by the harness before any matching tool call can execute.",
      sections: [
        {
          heading: "Enforcement",
          body: `Currently enforcing ${denyEntries.length} deny patterns across ${toolFilters.length} tool categories. Matching calls are blocked outright and never run.`,
        },
        {
          heading: "How to Edit",
          body: "Read-only in Pulse. Update the deny array directly in your local settings file.",
          mono: "~/.claude/settings.json → permissions.deny",
        },
      ],
    },
    {
      title: "3. Live Safety Guard — Consolidated Safety Hook",
      eyebrow: "Defense Layer 3",
      summary:
        "One consolidated hook wired to two lifecycle events to label external inputs and classify outgoing tool calls in real time.",
      sections: [
        {
          heading: "Inbound Tagging (PostToolUse)",
          body: "Tags every WebFetch and WebSearch response as untrusted external data before the model reads it.",
        },
        {
          heading: "Outgoing Classification (PermissionRequest)",
          body: "Shape-classifies outgoing tool calls as they are requested. Advisory alongside the constitutional rule and hard deny list.",
        },
        {
          heading: "Hook Wiring",
          body: `${activeHooks} of ${hooks.length} registered security hooks are present and active on disk.`,
          mono: "hooks/Safety.hook.ts · wired in ~/.claude/settings.json",
        },
      ],
    },
  ];

  const headerTechSections: TechDetailSection[] = [
    {
      heading: "Layer 1 — Constitutional Rule",
      body: "System prompt Security Protocol that enforces data/instruction separation across every mode, subagent, and context compaction boundary.",
      mono: "LIFEOS_SYSTEM_PROMPT.md",
    },
    {
      heading: "Layer 2 — Native permissions.deny",
      body: `Harness-enforced hard blocklist with ${denyEntries.length} active deny patterns. Calls matching a pattern never execute.`,
      mono: "~/.claude/settings.json → permissions.deny",
    },
    {
      heading: "Layer 3 — Consolidated Safety Hook",
      body: "Single hook wired to PermissionRequest (shape-classifies outgoing tool calls) and PostToolUse (tags inbound external sources before model ingestion).",
      mono: "hooks/Safety.hook.ts",
    },
    {
      heading: "Active Model & Documentation",
      body: data.description || "Three-layer defense architecture combining behavioral rules, native deny list, and live safety hooks.",
      mono: `model: ${data.model}\ndocs: LIFEOS/DOCUMENTATION/Security/README.md`,
    },
  ];

  const inspectedModal = inspectedLayerIdx !== null ? layerModals[inspectedLayerIdx] : null;

  return (
    <PageShell>
      <PageHeader
        art="security"
        title="Security"
        subtitle="Three safeguards, runtime security signals, dependency audits, backup health, TLS expiry, and read-only lock controls."
        help="LifeOS protects your machine with behavioral rules, a hard tool blocklist, live safety hooks, HTTP security headers, and hourly security signal telemetry."
        techTitle="Three-Layer Defense Architecture & Security Monitor"
        techEyebrow="Security Model v2"
        techSections={headerTechSections}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Pill>{data.model}</Pill>
            <ExportMenu
              filename="lifeos-security"
              title="Security Posture & Deny Rules"
              filters={{ tool: selectedTool, signalDays }}
              columns={exportColumns}
              rows={exportRows}
            />
          </div>
        }
      />

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile
          label="Defense Layers"
          value={3}
          dim="ok"
          tip="Three independent layers: behavioral rules, hard tool blocklist, and live safety hook."
        />
        <StatTile
          label="Deny Rules"
          value={denyEntries.length}
          dim="blue"
          tip="Hard-blocked tool call patterns enforced deterministically before execution."
        />
        <StatTile
          label="Active Hooks"
          value={activeHooks}
          dim="ok"
          tip="Registered security hooks whose script files exist on disk and run live."
        />
        {missingHooks > 0 ? (
          <StatTile
            label="Missing Hooks"
            value={missingHooks}
            dim="warn"
            tip="Security hooks registered in settings whose script files are missing from disk."
          />
        ) : (
          <StatTile
            label={`Signals (${signalDays}d)`}
            value={signalsData?.signals.totalCount ?? "—"}
            dim={signalsData && signalsData.signals.totalCount > 0 ? "warn" : "ok"}
            tip="Hourly-aggregated security counters over the selected window (host/tailnet denials, 429s, probes, 5xx, large responses)."
          />
        )}
      </div>

      {/* v2: Hourly Security Signals (7d / 30d) */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionHeader
            title={`Runtime Security Signals (${signalDays}d)`}
            count={signalsData?.signals.totalCount}
            tip="Hourly-aggregated counters stored in ops.sqlite with 90-day retention. Zero raw request payloads or query strings are recorded."
          />
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <PeriodStep
              label={`Last ${signalDays}d`}
              canPrev={signalWindowIdx > 0}
              canNext={signalWindowIdx < SIGNAL_WINDOWS.length - 1}
              onPrev={() => setSignalWindowIdx((i) => Math.max(0, i - 1))}
              onNext={() => setSignalWindowIdx((i) => Math.min(SIGNAL_WINDOWS.length - 1, i + 1))}
              prevLabel="Shorter window (7d)"
              nextLabel="Longer window (30d)"
            />
            <button
              type="button"
              onClick={() => void fetchSignals()}
              className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {signalsError && (
          <Panel dim="err">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="flex items-center gap-2 text-[13px] text-ink-1">
                <Marker dim="err" filled /> Failed to load runtime security signals: {signalsError}
              </p>
              <ReportIssueLink fromPath="/security" errorTitle={`Security signals error: ${signalsError}`} />
            </div>
          </Panel>
        )}

        {signalsData && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {SIGNAL_META.map((meta) => {
                const val = signalsData.signals.totals[meta.kind] ?? 0;
                const dim: Dim = val >= meta.warnThreshold ? (meta.kind === "server_error" || meta.kind === "denied_tailnet" ? "err" : "warn") : "ok";
                return (
                  <StatTile
                    key={meta.kind}
                    label={meta.label}
                    value={val}
                    dim={dim}
                    tip={meta.tip}
                  />
                );
              })}
            </div>

            <Panel>
              <PanelHeader
                title="Daily Security Signal Volume"
                meta={`Last ${signalsData.days}d · ${signalsData.signals.retentionDays}d retention · updated ${relTime(signalsData.generatedAt)}`}
              />
              <FigureBars
                items={signalBars}
                unit="events"
                tone="1"
                ariaLabel={`Daily security signals over the last ${signalsData.days} days`}
                caption="Aggregated hourly buckets across denied_host, denied_tailnet, rate_limited, probe_path, server_error, and large_response."
              />
            </Panel>

            {/* v2: 3-state health cards (ok / not-configured / unreachable) */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              {/* Dependency Audit Card */}
              {(() => {
                const dep = signalsData.dependencies;
                const badge = checkStatusBadge(dep.status, dep.warning);
                return (
                  <Panel dim={badge.dim} className="flex flex-col gap-3">
                    <PanelHeader
                      title="Dependency Audit (bun audit)"
                      actions={<Pill dim={badge.dim}>{badge.label}</Pill>}
                      className="mb-0"
                    />
                    <div className="text-[13px] text-ink-2 space-y-1">
                      <div>
                        Advisories:{" "}
                        <span className="mono text-ink-1">{dep.advisoriesCount}</span>
                      </div>
                      <div>
                        Last checked:{" "}
                        <span className="mono text-ink-1">
                          {dep.checkedAt ? relTime(dep.checkedAt) : "never"}
                        </span>
                      </div>
                      {dep.lockfileChangedSinceAudit && (
                        <div className="flex items-center gap-1.5 text-ink-1">
                          <Marker dim="warn" filled /> Lockfile modified since last audit
                        </div>
                      )}
                      {dep.reason && (
                        <div className="mono text-[12px] text-ink-3 break-all">
                          Detail: {dep.reason}
                        </div>
                      )}
                    </div>
                    {auditMessage && (
                      <div className="text-[12px] text-ink-1 flex items-center gap-1.5">
                        <Marker dim={auditMessage.dim} filled />
                        <span>{auditMessage.text}</span>
                      </div>
                    )}
                    <div className="mt-auto pt-2 border-t border-line-1 print-hidden">
                      {readOnly ? (
                        <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-3">
                          <Lock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                          Audit trigger blocked in read-only mode
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={auditRunning}
                          onClick={() => void handleRunAudit()}
                          className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                          <span>{auditRunning ? "Kjører sjekk…" : "Kjør sjekk nå"}</span>
                        </button>
                      )}
                    </div>
                  </Panel>
                );
              })()}

              {/* Backup Age Card */}
              {(() => {
                const b = signalsData.backup;
                const badge = checkStatusBadge(b.status, b.warning);
                return (
                  <Panel dim={badge.dim} className="flex flex-col gap-3">
                    <PanelHeader
                      title="Local Backup Age"
                      actions={<Pill dim={badge.dim}>{badge.label}</Pill>}
                      className="mb-0"
                    />
                    <div className="text-[13px] text-ink-2 space-y-1">
                      <div>
                        Latest backup:{" "}
                        <span className="mono text-ink-1">
                          {b.latestAt ? `${relTime(b.latestAt)} (${b.ageHours ?? 0}h)` : "none found"}
                        </span>
                      </div>
                      {b.filesCount !== null && (
                        <div>
                          Manifest files: <span className="mono text-ink-1">{b.filesCount}</span>
                        </div>
                      )}
                      {b.warningReason && (
                        <div className="flex items-center gap-1.5 text-ink-1">
                          <Marker dim="warn" filled /> {b.warningReason}
                        </div>
                      )}
                      <div className="mono text-[12px] text-ink-3 break-all">
                        CLI: make backup · TOOLS/Backup.ts
                      </div>
                    </div>
                  </Panel>
                );
              })()}

              {/* TLS Certificate Expiry Card */}
              {(() => {
                const t = signalsData.tls;
                const badge = checkStatusBadge(t.status, t.warning || t.expired);
                return (
                  <Panel dim={t.expired ? "err" : badge.dim} className="flex flex-col gap-3">
                    <PanelHeader
                      title="TLS Certificate Expiry"
                      actions={<Pill dim={t.expired ? "err" : badge.dim}>{t.expired ? "expired" : badge.label}</Pill>}
                      className="mb-0"
                    />
                    <div className="text-[13px] text-ink-2 space-y-1">
                      {t.status === "not-configured" ? (
                        <p className="text-[13px] text-ink-3">
                          Optional check. Set <code className="mono text-ink-1">LIFEOS_TLS_CHECK_HOST</code> to monitor certificate expiry (warns below 21 days).
                        </p>
                      ) : (
                        <>
                          <div>
                            Host: <span className="mono text-ink-1 break-all">{t.host ?? "—"}</span>
                          </div>
                          <div>
                            Days remaining:{" "}
                            <span className="mono text-ink-1">
                              {t.daysRemaining !== null ? `${t.daysRemaining}d` : "—"}
                            </span>
                          </div>
                          {t.issuer && (
                            <div>
                              Issuer: <span className="text-ink-1">{t.issuer}</span>
                            </div>
                          )}
                          {t.warning && !t.expired && (
                            <div className="flex items-center gap-1.5 text-ink-1">
                              <Marker dim="warn" filled /> Expires in under 21 days
                            </div>
                          )}
                          {t.reason && (
                            <div className="mono text-[12px] text-ink-3 break-all">
                              Detail: {t.reason}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </Panel>
                );
              })()}
            </div>

            {signalsData.dependencies.advisories.length > 0 && (
              <Panel>
                <PanelHeader
                  title="Dependency Advisories"
                  meta={`${signalsData.dependencies.advisories.length} item(s)`}
                />
                <DataTable
                  columns={advisoryColumns}
                  rows={signalsData.dependencies.advisories}
                  rowKey={(row, idx) => `${row.package}-${idx}`}
                  getRowLabel={(row) => `${row.package}: ${row.title}`}
                  defaultSort={{ columnId: "severity", direction: "asc" }}
                  exportFilename="lifeos-dependency-advisories"
                  ariaLabel="Dependency audit advisories"
                />
              </Panel>
            )}
          </>
        )}

        {/* HTTP Security Headers & Server Read-Only Lock */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Panel>
            <PanelHeader
              title="HTTP Security Headers"
              meta="Enforced globally by pulse.ts"
            />
            <dl className="divide-y divide-line-1 text-[13px]">
              {SECURITY_HEADERS_SPEC.map((item) => (
                <div key={item.header} className="py-2 flex flex-wrap items-baseline justify-between gap-2">
                  <dt className="mono text-[12px] text-ink-1">{item.header}</dt>
                  <dd className="mono text-[12px] text-ink-2 break-all">{item.value}</dd>
                </div>
              ))}
            </dl>
          </Panel>

          <Panel dim={readOnly ? "warn" : "ok"} className="flex flex-col gap-3">
            <PanelHeader
              title="Server Read-Only Lock (Demo Lock)"
              actions={
                <Pill dim={readOnly ? "warn" : "ok"}>
                  {readOnly ? (readOnlyState.permanent ? "Permanent Lock" : "Active") : "Unlocked"}
                </Pill>
              }
              className="mb-0"
            />
            <p className="text-[13px] text-ink-2 leading-relaxed">
              Server-enforced read-only mode blocks all mutating API calls, job triggers, approvals, AI requests, and attachment downloads with HTTP 403.
            </p>
            {readOnlyError && (
              <p role="alert" className="text-[13px] text-ink-1 flex items-center gap-1.5">
                <Marker dim="err" filled /> {readOnlyError}
              </p>
            )}
            <div className="mt-auto pt-2 border-t border-line-1 flex flex-wrap items-center justify-between gap-2 print-hidden">
              <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-3">
                <Shield className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                {readOnlyState.permanent
                  ? "Locked via LIFEOS_READ_ONLY=1"
                  : readOnly
                    ? `Expires in ${Math.ceil(readOnlyState.remainingSeconds / 60)} min`
                    : "Interactive mutations permitted"}
              </span>
              {!readOnlyState.permanent && (
                readOnly ? (
                  <button
                    type="button"
                    disabled={readOnlyBusy}
                    onClick={() => void disableReadOnlyMode()}
                    className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer disabled:opacity-50"
                  >
                    <Unlock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                    <span>{readOnlyBusy ? "Unlocking…" : "Disable Read-Only"}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={readOnlyBusy}
                    onClick={() => void enableReadOnlyMode(30)}
                    className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                  >
                    <Lock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                    <span>{readOnlyBusy ? "Locking…" : "Enable 30m Read-Only Lock"}</span>
                  </button>
                )
              )}
            </div>
          </Panel>
        </div>
      </section>

      {/* Interactive three-layer defense diagram */}
      <Panel>
        <PanelHeader
          title="How Security Works"
          meta="Click any layer to inspect technical details"
        />
        <DefenseLayersDiagram
          layers={defenseLayers}
          onInspect={(idx) => setInspectedLayerIdx(idx)}
        />
      </Panel>

      {/* Native Deny List */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionHeader
            title="Native Deny List"
            count={denyEntries.length}
            tip="Hard-blocked patterns enforced directly by the harness. Read-only here; update permissions.deny in settings.json to modify."
          />
          {toolFilters.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedTool("All")}
                className="px-2.5 py-1 rounded-[10px] mono text-[12px] cursor-pointer transition-colors"
                style={dimStyle("neutral", selectedTool === "All")}
              >
                All ({denyEntries.length})
              </button>
              {toolFilters.map(([tool, count]) => (
                <button
                  key={tool}
                  type="button"
                  onClick={() => setSelectedTool(tool)}
                  className="px-2.5 py-1 rounded-[10px] mono text-[12px] cursor-pointer transition-colors"
                  style={dimStyle("neutral", selectedTool === tool)}
                >
                  {tool} ({count})
                </button>
              ))}
            </div>
          )}
        </div>

        {filteredDenyEntries.length === 0 ? (
          <Panel>
            <EmptyState title="Deny list is empty" hint="No hard-blocked tool patterns are configured." />
          </Panel>
        ) : (
          <Panel className="p-0 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-line-2">
                    <th className="py-2.5 px-4 w-36">
                      <ColumnTip label="Tool" tip="Tool category intercepted by this deny rule (e.g. Bash, Write, Edit)." />
                    </th>
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Blocked Pattern" tip="Exact command or path pattern rejected by the harness before running." />
                    </th>
                    <th className="py-2.5 px-4 w-40 text-right">
                      <ColumnTip label="Enforcement" tip="How the rule is applied when a matching tool call is attempted." align="right" />
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-1">
                  {filteredDenyEntries.map((entry, idx) => (
                    <tr key={`${entry.raw}-${idx}`} className="hover:bg-[color:var(--surface-3)] transition-colors">
                      <td className="py-2 px-4 whitespace-nowrap">
                        <Pill>{entry.tool}</Pill>
                      </td>
                      <td className="py-2 px-4 mono text-[12px] text-ink-1 break-all">
                        {entry.pattern}
                      </td>
                      <td className="py-2 px-4 text-right whitespace-nowrap">
                        <Pill dim="err">Hard Deny</Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </section>

      {/* Security Hooks */}
      <section className="flex flex-col gap-3">
        <SectionHeader
          title="Security Hooks"
          count={hooks.length}
          tip="Click any hook row to inspect its description, runtime behavior, and whether it can block a tool call."
        />
        {hooks.length === 0 ? (
          <Panel>
            <EmptyState title="No security hooks registered" />
          </Panel>
        ) : (
          <Panel className="p-0 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-line-2">
                    <th className="py-2.5 px-4 w-28">
                      <ColumnTip label="Status" tip="Active means the hook is registered and its script exists on disk." />
                    </th>
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Hook Command" tip="Script or command invoked when the hook event triggers." />
                    </th>
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Event" tip="Lifecycle hook point where this script executes." />
                    </th>
                    <th className="py-2.5 px-4">
                      <ColumnTip label="Matcher" tip="Tool or event filter controlling when the hook fires." />
                    </th>
                    <th className="py-2.5 px-4 text-right">
                      <ColumnTip label="Mode" tip="Whether the hook can actively deny calls or runs in advisory mode." align="right" />
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-1">
                  {hooks.map((hook, i) => {
                    const detail = hookDetails[hook.command];
                    const isActive = hook.status === "active";
                    const expanded = Boolean(expandedHooks[i]);
                    const Arrow = expanded ? ChevronDown : ChevronRight;

                    return (
                      <Fragment key={`${hook.command}-${i}`}>
                        <tr
                          onClick={() =>
                            setExpandedHooks((prev) => ({ ...prev, [i]: !prev[i] }))
                          }
                          className="hover:bg-[color:var(--surface-3)] transition-colors cursor-pointer"
                        >
                          <td className="py-2.5 px-4 whitespace-nowrap">
                            <span className="inline-flex items-center gap-2">
                              <Arrow className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                              <Pill dim={isActive ? "ok" : "err"}>
                                {isActive ? "active" : "missing"}
                              </Pill>
                            </span>
                          </td>
                          <td className="py-2.5 px-4 mono text-[12px] text-ink-1 break-all">
                            {hook.command}
                          </td>
                          <td className="py-2.5 px-4 mono text-[12px] text-ink-2 whitespace-nowrap">
                            {detail?.event ?? hook.type}
                          </td>
                          <td className="py-2.5 px-4 mono text-[12px] text-ink-2 break-all">
                            {hook.matcher}
                          </td>
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            {detail ? (
                              <Pill dim={detail.canBlock ? "warn" : "neutral"}>
                                {detail.canBlock ? "can block" : "advisory"}
                              </Pill>
                            ) : (
                              <Pill>registered</Pill>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="bg-[color:var(--surface-subtle)]">
                            <td colSpan={5} className="px-6 py-4">
                              {detail ? (
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-[13px]">
                                  <div>
                                    <div className="label-caps mb-1">Description</div>
                                    <p className="text-ink-1 leading-relaxed">{detail.description}</p>
                                  </div>
                                  <div>
                                    <div className="label-caps mb-1">Behavior</div>
                                    <p className="text-ink-2 leading-relaxed">{detail.behavior}</p>
                                  </div>
                                  <div className="md:col-span-2 flex flex-wrap gap-x-6 gap-y-1 pt-2 border-t border-line-1 text-[12px]">
                                    <span>
                                      <span className="text-ink-3">Event: </span>
                                      <span className="mono text-ink-1">{detail.event}</span>
                                    </span>
                                    <span>
                                      <span className="text-ink-3">Blocking: </span>
                                      <span className="text-ink-1">
                                        {detail.canBlock ? "Yes (can deny the call)" : "No (advisory only)"}
                                      </span>
                                    </span>
                                  </div>
                                </div>
                              ) : (
                                <p className="text-[13px] text-ink-3">No extra metadata registered for this hook.</p>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </section>

      {/* Attack Surface Monitoring (private, runtime-only) */}
      <AttackSurfaceSection surface={surface} />

      {/* Risk Register (private — ThreatModel skill) */}
      <RiskRegisterSection tm={threatModel} />

      {/* Per-layer inspection modal */}
      <TechDetailsModal
        open={inspectedModal !== null}
        onClose={() => setInspectedLayerIdx(null)}
        title={inspectedModal?.title ?? ""}
        eyebrow={inspectedModal?.eyebrow}
        summary={inspectedModal?.summary}
        sections={inspectedModal?.sections}
      />
    </PageShell>
  );
}
