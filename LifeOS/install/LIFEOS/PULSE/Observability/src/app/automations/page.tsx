"use client";

/**
 * Scheduled & Condition-Triggered Automations (`/automations` and `/automations?dashboard=<id>`).
 *
 * Covers `F-120` – `F-122`:
 * - Form-based creation & editing for time triggers (`daily`/`weekly`/`monthly`/`interval` in local TZ)
 *   and condition triggers (`source_updated`/`metric_threshold`/`new_daily_file`).
 * - Delivery modes (`local_only` / `auto_notify` / `approval_required` with 7-day `/approvals` draft).
 * - Atomic max 10 active quota indicator, "Kjør nå", pause/resume toggle, explicit 3-failure auto-pause alert.
 * - Persistent run history rendered via `<RunBoard />` + sortable `<DataTable />`.
 * - Pre-fill support from `?dashboard=<id>` ("Gjør dette fast").
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import {
  ConfirmDialog,
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatusBadge,
  type TechDetailSection,
} from "@/components/ui/chrome";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import { RunBoard, type RunBoardFailure, type RunBoardHistoryItem } from "@/components/figures";
import { StatTile } from "@/components/viz";
import {
  ALLOWED_DASHBOARD_SOURCES,
  DASHBOARD_SOURCE_LABELS,
  type DashboardSourceType,
  type DashboardSummaryRecord,
} from "@/components/dashboards/DashboardCard";

type TimeTriggerType = "daily" | "weekly" | "monthly" | "interval";
type ConditionTriggerType = "source_updated" | "metric_threshold" | "new_daily_file";
type AutomationTriggerType = TimeTriggerType | ConditionTriggerType;
type AutomationActionType = "dashboard_update" | "summary_report" | "notify" | "custom_check";
type AutomationDeliveryMode = "local_only" | "auto_notify" | "approval_required";

interface AutomationRecord {
  id: string;
  name: string;
  triggerType: AutomationTriggerType;
  schedule: Record<string, unknown>;
  actionType: AutomationActionType;
  actionConfig: Record<string, unknown>;
  deliveryMode: AutomationDeliveryMode;
  enabled: boolean;
  pausedReason: string | null;
  consecutiveFailures: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AutomationRunRecord {
  id: number;
  automationId: string;
  triggerSource: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  outputSummary: string | null;
  approvalId: string | null;
  error: string | null;
}

const AUTOMATIONS_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Planlegging og sikkerhetsgarantier",
    body: "Automasjoner kjører lokalt via 1-minutts tick i pulse.ts med per-automasjon single-flight-lås, gjenoppretting av tapte kjøringer (> 15 min) og maksimalt 10 aktive samtidig. Etter 3 påfølgende feil settes automasjonen automatisk på pause og varsler via bjellen.",
  },
  {
    heading: "Utkast-pinning og godkjenningsport",
    body: "Automatiske dashbord-oppdateringer skriver alltid til draft_spec_json slik at publisert visning aldri overskrives stille. Leveringsmodus approval_required legger et 7-dagers utkast i /approvals og sender aldri ut eksternt uten menneskelig bekreftelse.",
  },
];

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: "Mandag" },
  { value: 2, label: "Tirsdag" },
  { value: 3, label: "Onsdag" },
  { value: 4, label: "Torsdag" },
  { value: 5, label: "Fredag" },
  { value: 6, label: "Lørdag" },
  { value: 0, label: "Søndag" },
];

const TRIGGER_LABELS: Record<AutomationTriggerType, string> = {
  daily: "Daglig (tid)",
  weekly: "Ukentlig (tid)",
  monthly: "Månedlig (tid)",
  interval: "Intervall (minutter)",
  source_updated: "Betingelse: Datakilde oppdatert",
  metric_threshold: "Betingelse: Metrikkgrense brutt",
  new_daily_file: "Betingelse: Ny daglig fil",
};

const ACTION_LABELS: Record<AutomationActionType, string> = {
  dashboard_update: "Oppdater dashbord (utkast)",
  summary_report: "Lag oppsummering fra kilde",
  notify: "Opprett lokalt varsel",
  custom_check: "Kjør kildekontroll",
};

const DELIVERY_META: Record<
  AutomationDeliveryMode,
  { label: string; desc: string; dim: "neutral" | "blue" | "warn" }
> = {
  local_only: {
    label: "Kun lokal logg",
    desc: "Lagrer kun kjørelogg og eventuelt dashbord-utkast lokalt.",
    dim: "neutral",
  },
  auto_notify: {
    label: "Lokal varselbjelle",
    desc: "Varsler i den lokale bjellen når kjøringen fullfører.",
    dim: "blue",
  },
  approval_required: {
    label: "Krev godkjenning (7d)",
    desc: "Legger 7-dagers utkast i /approvals før eventuell ekstern utsending.",
    dim: "warn",
  },
};

const THRESHOLD_OPERATORS: Array<{ value: string; label: string }> = [
  { value: "gt", label: "> (større enn)" },
  { value: "gte", label: ">= (minst)" },
  { value: "lt", label: "< (mindre enn)" },
  { value: "lte", label: "<= (høyst)" },
  { value: "eq", label: "= (lik)" },
];

const PULSE_LIVE_SOURCES = ALLOWED_DASHBOARD_SOURCES.filter((s) => s !== "markdown.note");

function detectLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Oslo";
  } catch {
    return "Europe/Oslo";
  }
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat("nb-NO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

function describeSchedule(auto: AutomationRecord): string {
  const s = auto.schedule;
  const hh = String(Number(s.hour ?? 8)).padStart(2, "0");
  const mm = String(Number(s.minute ?? 0)).padStart(2, "0");
  const tz = typeof s.timezone === "string" ? s.timezone : "";
  switch (auto.triggerType) {
    case "daily":
      return `Daglig kl. ${hh}:${mm}${tz ? ` (${tz})` : ""}`;
    case "weekly": {
      const dow = Number(s.dayOfWeek ?? 1);
      const dayLabel = WEEKDAYS.find((d) => d.value === dow)?.label ?? `Dag ${dow}`;
      return `${dayLabel} kl. ${hh}:${mm}${tz ? ` (${tz})` : ""}`;
    }
    case "monthly":
      return `Den ${Number(s.dayOfMonth ?? 1)}. hver måned kl. ${hh}:${mm}${tz ? ` (${tz})` : ""}`;
    case "interval":
      return `Hvert ${Number(s.intervalMinutes ?? 60)}. minutt`;
    case "source_updated":
      return `Når ${String(s.source ?? "kilde")} oppdateres`;
    case "metric_threshold":
      return `Når ${String(s.source ?? "kilde")}.${String(s.metricPath ?? "verdi")} ${String(s.operator ?? "gt")} ${String(s.threshold ?? 0)}`;
    case "new_daily_file":
      return `Ny fil i ${String(s.directory ?? "")} (${String(s.pattern ?? ".md")})`;
  }
}

function mapRunStatusToBoard(status: string): RunBoardHistoryItem["status"] {
  if (status === "ok" || status === "done") return "done";
  if (status === "failed" || status === "error") return "failed";
  if (status === "running") return "running";
  return "queued";
}

// ── Automations Main View ────────────────────────────────────────────────────

function AutomationsView() {
  const searchParams = useSearchParams();
  const presetDashboardId = searchParams.get("dashboard")?.trim() || null;
  const { readOnly } = useObserverMode();

  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [activeCount, setActiveCount] = useState(0);
  const [maxActive, setMaxActive] = useState(10);
  const [dashboards, setDashboards] = useState<DashboardSummaryRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Selected automation for RunBoard + runs table
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runs, setRuns] = useState<AutomationRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  // Create / edit form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>("daily");
  const [hour, setHour] = useState(8);
  const [minute, setMinute] = useState(0);
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [dayOfMonth, setDayOfMonth] = useState(1);
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [timezone, setTimezone] = useState(detectLocalTimezone);
  const [condSource, setCondSource] = useState<DashboardSourceType>("pulse.jobs");
  const [metricPath, setMetricPath] = useState("failed24h");
  const [thresholdOp, setThresholdOp] = useState("gt");
  const [thresholdVal, setThresholdVal] = useState("0");
  const [dailyDir, setDailyDir] = useState("WORK");
  const [dailyPattern, setDailyPattern] = useState(".md");

  const [actionType, setActionType] = useState<AutomationActionType>("summary_report");
  const [targetDashboardId, setTargetDashboardId] = useState("");
  const [dashOpPeriod, setDashOpPeriod] = useState<"7d" | "30d" | "90d" | "ytd">("7d");
  const [actionSource, setActionSource] = useState<DashboardSourceType>("pulse.health");
  const [actionTitle, setActionTitle] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [deliveryMode, setDeliveryMode] = useState<AutomationDeliveryMode>("local_only");
  const [enabled, setEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AutomationRecord | null>(null);
  const [presetApplied, setPresetApplied] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [autoRes, dashRes] = await Promise.all([
        fetch("/api/automations", { cache: "no-store" }),
        fetch("/api/dashboards", { cache: "no-store" }).catch(() => null),
      ]);
      if (!autoRes.ok) throw new Error(`HTTP ${autoRes.status}`);
      const autoJson = (await autoRes.json()) as {
        automations?: AutomationRecord[];
        activeCount?: number;
        maxActive?: number;
      };
      const list = Array.isArray(autoJson.automations) ? autoJson.automations : [];
      setAutomations(list);
      setActiveCount(Number(autoJson.activeCount ?? list.filter((a) => a.enabled).length));
      setMaxActive(Number(autoJson.maxActive ?? 10));
      setSelectedId((prev) => {
        if (prev && list.some((a) => a.id === prev)) return prev;
        return list[0]?.id ?? null;
      });

      if (dashRes && dashRes.ok) {
        const dashJson = (await dashRes.json()) as { dashboards?: DashboardSummaryRecord[] };
        setDashboards(Array.isArray(dashJson.dashboards) ? dashJson.dashboards : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke laste automasjoner.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Pre-fill form when arriving from `/dashboards?id=...` via "Gjør dette fast" (`F-121`)
  useEffect(() => {
    if (!presetDashboardId || presetApplied || readOnly || loading) return;
    const matched = dashboards.find((d) => d.id === presetDashboardId);
    setEditingId(null);
    setName(matched ? `Fast oppdatering: ${matched.title}` : "Fast dashbord-oppdatering");
    setTriggerType("daily");
    setHour(7);
    setMinute(30);
    setTimezone(detectLocalTimezone());
    setActionType("dashboard_update");
    setTargetDashboardId(presetDashboardId);
    setDashOpPeriod("7d");
    setDeliveryMode("auto_notify");
    setEnabled(activeCount < maxActive);
    setFormError(null);
    setFormOpen(true);
    setPresetApplied(true);
  }, [presetDashboardId, presetApplied, readOnly, loading, dashboards, activeCount, maxActive]);

  const loadRuns = useCallback(async (automationId: string) => {
    setRunsLoading(true);
    try {
      const res = await fetch(
        `/api/automations/${encodeURIComponent(automationId)}/runs?limit=50`,
        { cache: "no-store" },
      );
      if (res.ok) {
        const json = (await res.json()) as { runs?: AutomationRunRecord[] };
        setRuns(Array.isArray(json.runs) ? json.runs : []);
      }
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setRuns([]);
      return;
    }
    void loadRuns(selectedId);
  }, [selectedId, loadRuns]);

  const openCreateForm = () => {
    setEditingId(null);
    setName("");
    setTriggerType("daily");
    setHour(8);
    setMinute(0);
    setDayOfWeek(1);
    setDayOfMonth(1);
    setIntervalMinutes(60);
    setTimezone(detectLocalTimezone());
    setCondSource("pulse.jobs");
    setMetricPath("failed24h");
    setThresholdOp("gt");
    setThresholdVal("0");
    setDailyDir("WORK");
    setDailyPattern(".md");
    setActionType("summary_report");
    setTargetDashboardId(dashboards[0]?.id ?? "");
    setDashOpPeriod("7d");
    setActionSource("pulse.health");
    setActionTitle("");
    setActionMessage("");
    setDeliveryMode("local_only");
    setEnabled(activeCount < maxActive);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (auto: AutomationRecord) => {
    setEditingId(auto.id);
    setName(auto.name);
    setTriggerType(auto.triggerType);
    const s = auto.schedule;
    setHour(Number(s.hour ?? 8));
    setMinute(Number(s.minute ?? 0));
    setDayOfWeek(Number(s.dayOfWeek ?? 1));
    setDayOfMonth(Number(s.dayOfMonth ?? 1));
    setIntervalMinutes(Number(s.intervalMinutes ?? 60));
    setTimezone(typeof s.timezone === "string" && s.timezone ? s.timezone : detectLocalTimezone());
    setCondSource(
      typeof s.source === "string" ? (s.source as DashboardSourceType) : "pulse.jobs",
    );
    setMetricPath(typeof s.metricPath === "string" ? s.metricPath : "failed24h");
    setThresholdOp(typeof s.operator === "string" ? s.operator : "gt");
    setThresholdVal(String(s.threshold ?? 0));
    setDailyDir(typeof s.directory === "string" ? s.directory : "WORK");
    setDailyPattern(typeof s.pattern === "string" ? s.pattern : ".md");

    setActionType(auto.actionType);
    const cfg = auto.actionConfig;
    setTargetDashboardId(
      typeof cfg.dashboardId === "string" ? cfg.dashboardId : dashboards[0]?.id ?? "",
    );
    setActionSource(
      typeof cfg.source === "string" ? (cfg.source as DashboardSourceType) : "pulse.health",
    );
    setActionTitle(typeof cfg.title === "string" ? cfg.title : "");
    setActionMessage(typeof cfg.message === "string" ? cfg.message : "");
    setDeliveryMode(auto.deliveryMode);
    setEnabled(auto.enabled);
    setFormError(null);
    setFormOpen(true);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setFormError(null);

    const cleanName = name.trim();
    if (!cleanName) {
      setFormError("Navn på automasjonen må fylles ut.");
      return;
    }

    let schedule: Record<string, unknown>;
    switch (triggerType) {
      case "daily":
        schedule = { hour, minute, timezone: timezone.trim() || detectLocalTimezone() };
        break;
      case "weekly":
        schedule = { dayOfWeek, hour, minute, timezone: timezone.trim() || detectLocalTimezone() };
        break;
      case "monthly":
        schedule = { dayOfMonth, hour, minute, timezone: timezone.trim() || detectLocalTimezone() };
        break;
      case "interval":
        schedule = { intervalMinutes, timezone: timezone.trim() || detectLocalTimezone() };
        break;
      case "source_updated":
        schedule = { source: condSource };
        break;
      case "metric_threshold": {
        const numThreshold = Number(thresholdVal);
        if (!Number.isFinite(numThreshold)) {
          setFormError("Terskelverdi må være et gyldig tall.");
          return;
        }
        schedule = {
          source: condSource,
          metricPath: metricPath.trim(),
          operator: thresholdOp,
          threshold: numThreshold,
        };
        break;
      }
      case "new_daily_file":
        schedule = { directory: dailyDir.trim(), pattern: dailyPattern.trim() || ".md" };
        break;
    }

    let actionConfig: Record<string, unknown>;
    if (actionType === "dashboard_update") {
      if (!targetDashboardId.trim()) {
        setFormError("Velg hvilket dashbord som skal motta utkast-oppdateringen.");
        return;
      }
      actionConfig = {
        dashboardId: targetDashboardId.trim(),
        operations: [
          {
            op: "set_filters",
            filters: { period: dashOpPeriod },
          },
        ],
        summary: actionTitle.trim() || `Planlagt utkast (${dashOpPeriod})`,
      };
    } else if (actionType === "notify") {
      actionConfig = {
        title: actionTitle.trim() || cleanName,
        message: actionMessage.trim() || "Planlagt varsel utløst.",
      };
    } else {
      actionConfig = {
        source: actionSource,
        ...(actionTitle.trim() ? { title: actionTitle.trim() } : {}),
        ...(actionMessage.trim() ? { message: actionMessage.trim() } : {}),
      };
    }

    setSaving(true);
    try {
      const url = editingId
        ? `/api/automations/${encodeURIComponent(editingId)}`
        : "/api/automations";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cleanName,
          triggerType,
          schedule,
          actionType,
          actionConfig,
          deliveryMode,
          enabled,
          ...(editingId && enabled ? { pausedReason: null } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { automation?: AutomationRecord; message?: string }
        | null;
      if (!res.ok || !json?.automation) {
        setFormError(json?.message ?? `Lagring feilet (HTTP ${res.status}).`);
        return;
      }
      setFormOpen(false);
      setEditingId(null);
      setSelectedId(json.automation.id);
      setNotice(
        editingId
          ? `Oppdaterte automasjonen «${json.automation.name}».`
          : `Opprettet automasjonen «${json.automation.name}».`,
      );
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Nettverksfeil ved lagring.");
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async (auto: AutomationRecord) => {
    if (readOnly) return;
    setBusyId(auto.id);
    setError(null);
    try {
      const res = await fetch(`/api/automations/${encodeURIComponent(auto.id)}/run`, {
        method: "POST",
      });
      const json = (await res.json().catch(() => null)) as
        | {
            run?: AutomationRunRecord;
            autoPaused?: boolean;
            message?: string;
          }
        | null;
      if (!res.ok) {
        setError(json?.message ?? `Kjøring feilet (HTTP ${res.status}).`);
        return;
      }
      setSelectedId(auto.id);
      if (json?.autoPaused) {
        setNotice(`«${auto.name}» feilet 3 ganger på rad og ble automatisk satt på pause.`);
      } else if (json?.run?.approvalId) {
        setNotice(`«${auto.name}» opprettet et 7-dagers utkast i Godkjenninger (/approvals).`);
      } else {
        setNotice(
          `Kjørte «${auto.name}»: ${json?.run?.outputSummary ?? json?.run?.status ?? "fullført"}.`,
        );
      }
      await loadData();
      await loadRuns(auto.id);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEnabled = async (auto: AutomationRecord) => {
    if (readOnly) return;
    setBusyId(auto.id);
    setError(null);
    try {
      const nextEnabled = !auto.enabled;
      const res = await fetch(`/api/automations/${encodeURIComponent(auto.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: nextEnabled,
          ...(nextEnabled ? { pausedReason: null } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setError(json?.message ?? `Kunne ikke oppdatere status (HTTP ${res.status}).`);
        return;
      }
      setNotice(nextEnabled ? `Gjenopptok «${auto.name}».` : `Satte «${auto.name}» på pause.`);
      await loadData();
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || readOnly) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyId(target.id);
    try {
      const res = await fetch(`/api/automations/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setError("Kunne ikke slette automasjonen.");
      } else {
        setNotice(`Slettet automasjonen «${target.name}».`);
        if (selectedId === target.id) setSelectedId(null);
        await loadData();
      }
    } finally {
      setBusyId(null);
    }
  };

  const autoPausedList = useMemo(
    () => automations.filter((a) => !a.enabled && Boolean(a.pausedReason)),
    [automations],
  );

  const selectedAutomation = useMemo(
    () => automations.find((a) => a.id === selectedId) ?? null,
    [automations, selectedId],
  );

  const runBoardHistory = useMemo<RunBoardHistoryItem[]>(() => {
    return runs.map((r) => ({
      id: String(r.id),
      name: `${r.triggerSource} · #${r.id}`,
      status: mapRunStatusToBoard(r.status),
      runMs: r.durationMs ?? 0,
      startedAt: formatDateTime(r.startedAt),
      summary: r.outputSummary ?? undefined,
      href: r.approvalId ? "/approvals" : undefined,
      tip: {
        title: `Kjøring #${r.id} (${r.status})`,
        subtitle: formatDateTime(r.startedAt),
        rows: [
          { label: "Trigger", value: r.triggerSource },
          { label: "Varighet", value: `${r.durationMs ?? 0} ms` },
          ...(r.outputSummary ? [{ label: "Utfall", value: r.outputSummary }] : []),
          ...(r.error ? [{ label: "Feil", value: r.error, color: "bad" as const }] : []),
        ],
      },
    }));
  }, [runs]);

  const runBoardFailures = useMemo<RunBoardFailure[]>(() => {
    return runs
      .filter((r) => r.status === "failed" || Boolean(r.error))
      .slice(0, 5)
      .map((r) => ({
        id: `fail-${r.id}`,
        name: `Kjøring #${r.id} (${r.triggerSource})`,
        message: r.error ?? "Ukjent feil",
        occurredAt: formatDateTime(r.startedAt),
      }));
  }, [runs]);

  const runColumns = useMemo<DataTableColumn<AutomationRunRecord>[]>(
    () => [
      {
        id: "startedAt",
        label: "Startet",
        sortType: "date",
        render: (r) => <span className="mono text-[12px]">{formatDateTime(r.startedAt)}</span>,
      },
      {
        id: "triggerSource",
        label: "Utløser",
        sortType: "text",
        render: (r) => <Pill dim="neutral">{r.triggerSource}</Pill>,
      },
      {
        id: "status",
        label: "Status",
        sortType: "text",
        render: (r) => (
          <StatusBadge
            dim={
              r.status === "ok"
                ? "ok"
                : r.status === "awaiting_approval"
                  ? "warn"
                  : r.status === "failed"
                    ? "err"
                    : "blue"
            }
          >
            {r.status}
          </StatusBadge>
        ),
      },
      {
        id: "durationMs",
        label: "Varighet",
        align: "right",
        sortType: "number",
        render: (r) => (
          <span className="mono text-[12px] tabular-nums">
            {r.durationMs !== null ? `${r.durationMs} ms` : "—"}
          </span>
        ),
      },
      {
        id: "outputSummary",
        label: "Oppsummering / feil",
        sortType: "text",
        render: (r) => (
          <div className="flex flex-col gap-0.5 text-[13px] break-words">
            {r.outputSummary && <span className="text-ink-1">{r.outputSummary}</span>}
            {r.error && <span className="text-ink-2">Feil: {r.error}</span>}
            {r.approvalId && (
              <Link href="/approvals" className="mono text-[12px] underline text-ink-1">
                Åpne i Godkjenninger →
              </Link>
            )}
          </div>
        ),
      },
    ],
    [],
  );

  return (
    <PageShell>
      <PageHeader
        art="conduit"
        title="Automasjoner"
        subtitle="Planlagte tids- og betingelsestriggere med utkast-pinning, godkjenningsport og varig kjørelogg."
        help="Opprett opptil 10 aktive automasjoner i lokal tidssone eller på datakilde-betingelser. Automatiske dashbord-endringer lagres alltid som utkast."
        techTitle="Automasjoner — Planlegger & sikkerhet"
        techEyebrow="Automasjonsmotor"
        techSections={AUTOMATIONS_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <Link
              href="/approvals"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 no-underline hover:border-[color:var(--primary)] hover:text-ink-1"
            >
              <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Godkjenningskø</span>
            </Link>

            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Oppdater</span>
            </button>

            {!readOnly && (
              <button
                type="button"
                data-shortcut-new=""
                onClick={openCreateForm}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer hover:opacity-90"
              >
                <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Ny automasjon</span>
              </button>
            )}
          </div>
        }
      />

      {/* Quota & summary tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <StatTile
          label="Aktive automasjoner"
          value={`${activeCount} / ${maxActive}`}
          dim={activeCount >= maxActive ? "warn" : "ok"}
          target={{
            label: "Aktive kvote",
            value: activeCount,
            target: maxActive,
            met: activeCount < maxActive,
          }}
          sub={
            activeCount >= maxActive
              ? "Maks 10 aktive nådd. Sett en på pause for å aktivere flere."
              : `${maxActive - activeCount} ledige plasser i kvote.`
          }
        />

        <StatTile
          label="Totalt konfigurert"
          value={automations.length}
          dim="blue"
          sub={`${automations.filter((a) => !a.enabled).length} satt på pause`}
        />

        <StatTile
          label="Auto-pauset (3 feil)"
          value={autoPausedList.length}
          dim={autoPausedList.length > 0 ? "err" : "ok"}
          sub={
            autoPausedList.length > 0
              ? "Kreve gjennomgang og manuell gjenopptaking."
              : "Ingen automasjoner stanset av gjentatte feil."
          }
        />
      </div>

      {/* Explicit alert banner for automations auto-paused after 3 failures */}
      {autoPausedList.length > 0 && (
        <Panel style={{ borderLeft: "3px solid var(--err)" }}>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-[14px] font-medium text-ink-1">
              <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: "var(--err)" }} strokeWidth={1.5} />
              <span>
                {autoPausedList.length}{" "}
                {autoPausedList.length === 1 ? "automasjon er" : "automasjoner er"} automatisk satt på pause etter 3 påfølgende feil
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {autoPausedList.map((a) => (
                <div
                  key={a.id}
                  className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-[10px] border border-[color:var(--border)]"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-ink-1 break-words">{a.name}</div>
                    <div className="mono text-[12px] text-ink-3">
                      Årsak: {a.pausedReason} · {a.consecutiveFailures} feil på rad
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] cursor-pointer"
                    >
                      Se feillogg
                    </button>
                    {!readOnly && (
                      <button
                        type="button"
                        disabled={busyId === a.id}
                        onClick={() => void handleToggleEnabled(a)}
                        className="px-3 py-1 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                      >
                        Gjenoppta
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Panel>
      )}

      {notice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
          style={{ borderLeft: "3px solid var(--ok)" }}
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Lukk melding"
            className="text-ink-3 hover:text-ink-1 cursor-pointer"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>
      )}

      {error && (
        <Panel style={{ borderLeft: "3px solid var(--err)" }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" />
              <span>{error}</span>
            </div>
            <ReportIssueLink fromPath="/automations" errorTitle="Feil i automasjoner" />
          </div>
        </Panel>
      )}

      {/* Form-based Create / Edit Panel (`F-120`, `F-122`) */}
      {formOpen && !readOnly && (
        <Panel>
          <PanelHeader
            title={editingId ? "Rediger automasjon" : "Ny automasjon"}
            meta={presetDashboardId && !editingId ? "Gjør dashbordet fast" : "Lokal planlegger"}
            actions={
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                aria-label="Lukk skjema"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            }
          />

          <form onSubmit={handleFormSubmit} className="flex flex-col gap-5 text-[14px]">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Navn</span>
                <input
                  type="text"
                  required
                  maxLength={120}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="F.eks. Morgenoversikt for daglig puls"
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Triggertype</span>
                <select
                  value={triggerType}
                  onChange={(e) => setTriggerType(e.target.value as AutomationTriggerType)}
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  <optgroup label="Tidstriggere (lokal tidssone)">
                    <option value="daily">{TRIGGER_LABELS.daily}</option>
                    <option value="weekly">{TRIGGER_LABELS.weekly}</option>
                    <option value="monthly">{TRIGGER_LABELS.monthly}</option>
                    <option value="interval">{TRIGGER_LABELS.interval}</option>
                  </optgroup>
                  <optgroup label="Betingelsestriggere">
                    <option value="source_updated">{TRIGGER_LABELS.source_updated}</option>
                    <option value="metric_threshold">{TRIGGER_LABELS.metric_threshold}</option>
                    <option value="new_daily_file">{TRIGGER_LABELS.new_daily_file}</option>
                  </optgroup>
                </select>
              </label>
            </div>

            {/* Dynamic schedule / condition fields */}
            <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-3">
              <div className="label-caps text-ink-3">Trigger-oppsett</div>

              {(triggerType === "daily" ||
                triggerType === "weekly" ||
                triggerType === "monthly") && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  {triggerType === "weekly" && (
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Ukedag</span>
                      <select
                        value={dayOfWeek}
                        onChange={(e) => setDayOfWeek(Number(e.target.value))}
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      >
                        {WEEKDAYS.map((d) => (
                          <option key={d.value} value={d.value}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {triggerType === "monthly" && (
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Dag i måneden (1–31)</span>
                      <input
                        type="number"
                        min={1}
                        max={31}
                        value={dayOfMonth}
                        onChange={(e) => setDayOfMonth(Number(e.target.value))}
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      />
                    </label>
                  )}

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Time (0–23)</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={hour}
                      onChange={(e) => setHour(Number(e.target.value))}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Minutt (0–59)</span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      value={minute}
                      onChange={(e) => setMinute(Number(e.target.value))}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Tidssone (IANA)</span>
                    <input
                      type="text"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1 mono text-[13px]"
                    />
                  </label>
                </div>
              )}

              {triggerType === "interval" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Intervall i minutter (1–10080)</span>
                    <input
                      type="number"
                      min={1}
                      max={10080}
                      value={intervalMinutes}
                      onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Tidssone (IANA)</span>
                    <input
                      type="text"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1 mono text-[13px]"
                    />
                  </label>
                </div>
              )}

              {triggerType === "source_updated" && (
                <label className="flex flex-col gap-1 max-w-md">
                  <span className="mono text-[12px] text-ink-3">Overvåk Pulse-datakilde</span>
                  <select
                    value={condSource}
                    onChange={(e) => setCondSource(e.target.value as DashboardSourceType)}
                    className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                  >
                    {PULSE_LIVE_SOURCES.map((src) => (
                      <option key={src} value={src}>
                        {DASHBOARD_SOURCE_LABELS[src]} ({src})
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {triggerType === "metric_threshold" && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Datakilde</span>
                    <select
                      value={condSource}
                      onChange={(e) => setCondSource(e.target.value as DashboardSourceType)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    >
                      {PULSE_LIVE_SOURCES.map((src) => (
                        <option key={src} value={src}>
                          {src}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Metrikknøkkel</span>
                    <input
                      type="text"
                      required
                      value={metricPath}
                      onChange={(e) => setMetricPath(e.target.value)}
                      placeholder="failed24h / openCount / maxPct"
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Operator</span>
                    <select
                      value={thresholdOp}
                      onChange={(e) => setThresholdOp(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    >
                      {THRESHOLD_OPERATORS.map((op) => (
                        <option key={op.value} value={op.value}>
                          {op.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Grense</span>
                    <input
                      type="number"
                      step="any"
                      required
                      value={thresholdVal}
                      onChange={(e) => setThresholdVal(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    />
                  </label>
                </div>
              )}

              {triggerType === "new_daily_file" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Mappe under USER/</span>
                    <input
                      type="text"
                      required
                      value={dailyDir}
                      onChange={(e) => setDailyDir(e.target.value)}
                      placeholder="F.eks. WORK eller TELOS"
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Filnavnmønster</span>
                    <input
                      type="text"
                      value={dailyPattern}
                      onChange={(e) => setDailyPattern(e.target.value)}
                      placeholder=".md"
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1"
                    />
                  </label>
                </div>
              )}
            </div>

            {/* Action & Delivery Mode */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-3">
                <label className="flex flex-col gap-1.5">
                  <span className="label-caps text-ink-2">Handling</span>
                  <select
                    value={actionType}
                    onChange={(e) => setActionType(e.target.value as AutomationActionType)}
                    className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                  >
                    {(Object.keys(ACTION_LABELS) as AutomationActionType[]).map((k) => (
                      <option key={k} value={k}>
                        {ACTION_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </label>

                {actionType === "dashboard_update" ? (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Mål-dashbord</span>
                      <select
                        value={targetDashboardId}
                        onChange={(e) => setTargetDashboardId(e.target.value)}
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      >
                        <option value="">Velg dashbord…</option>
                        {dashboards.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Periodefilter i utkast</span>
                      <select
                        value={dashOpPeriod}
                        onChange={(e) =>
                          setDashOpPeriod(e.target.value as "7d" | "30d" | "90d" | "ytd")
                        }
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      >
                        <option value="7d">7 dager (7d)</option>
                        <option value="30d">30 dager (30d)</option>
                        <option value="90d">90 dager (90d)</option>
                        <option value="ytd">Hittil i år (ytd)</option>
                      </select>
                    </label>
                    <p className="text-[12px] text-ink-3 leading-relaxed">
                      Skrives alltid som upublisert utkast (draft_spec_json) så publisert dashbord aldri overskrives stille.
                    </p>
                  </>
                ) : actionType === "notify" ? (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Varseltittel</span>
                      <input
                        type="text"
                        value={actionTitle}
                        onChange={(e) => setActionTitle(e.target.value)}
                        placeholder="Kort tittel uten persondata"
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="mono text-[12px] text-ink-3">Melding</span>
                      <input
                        type="text"
                        value={actionMessage}
                        onChange={(e) => setActionMessage(e.target.value)}
                        placeholder="Beskrivelse til logg eller utkast"
                        className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                      />
                    </label>
                  </>
                ) : (
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Pulse-datakilde</span>
                    <select
                      value={actionSource}
                      onChange={(e) => setActionSource(e.target.value as DashboardSourceType)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    >
                      {PULSE_LIVE_SOURCES.map((src) => (
                        <option key={src} value={src}>
                          {DASHBOARD_SOURCE_LABELS[src]} ({src})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-3">
                <span className="label-caps text-ink-2">Leveringsmodus</span>
                <div className="flex flex-col gap-2" role="radiogroup" aria-label="Leveringsmodus">
                  {(Object.keys(DELIVERY_META) as AutomationDeliveryMode[]).map((mode) => {
                    const meta = DELIVERY_META[mode];
                    const selected = deliveryMode === mode;
                    return (
                      <label
                        key={mode}
                        className={cn(
                          "flex items-start gap-2.5 p-2.5 rounded-[10px] border cursor-pointer",
                          selected
                            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                            : "border-[color:var(--border)] bg-[color:var(--surface)]",
                        )}
                      >
                        <input
                          type="radio"
                          name="deliveryMode"
                          checked={selected}
                          onChange={() => setDeliveryMode(mode)}
                          className="mt-1 accent-[color:var(--primary)]"
                        />
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-ink-1">{meta.label}</div>
                          <div className="text-[12px] text-ink-2 leading-relaxed">{meta.desc}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <label className="inline-flex items-center gap-2.5 pt-1 cursor-pointer text-[13px] text-ink-1">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="w-4 h-4 accent-[color:var(--primary)]"
                  />
                  <span>Aktiv umiddelbart ({activeCount}/{maxActive} aktive i bruk)</span>
                </label>
              </div>
            </div>

            {formError && (
              <div
                role="alert"
                className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
                style={{ borderLeft: "3px solid var(--err)" }}
              >
                {formError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] mono text-[12px] uppercase text-ink-2 cursor-pointer"
              >
                Avbryt
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer hover:opacity-90 disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>{saving ? "Lagrer…" : editingId ? "Oppdater automasjon" : "Opprett automasjon"}</span>
              </button>
            </div>
          </form>
        </Panel>
      )}

      {/* Automations List */}
      <Panel>
        <PanelHeader
          title="Konfigurerte automasjoner"
          meta={`${activeCount} av ${maxActive} aktive`}
        />

        {loading ? (
          <div className="mono text-[13px] text-ink-3 py-4">Laster automasjoner…</div>
        ) : automations.length === 0 ? (
          <EmptyState
            title="Ingen automasjoner opprettet ennå"
            hint="Opprett en tids- eller betingelsesstyrt automasjon, eller klikk «Gjør dette fast» inne på et dashbord."
            action={
              !readOnly ? (
                <button
                  type="button"
                  onClick={openCreateForm}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Opprett første automasjon</span>
                </button>
              ) : undefined
            }
          />
        ) : (
          <ul className="flex flex-col gap-3">
            {automations.map((auto) => {
              const selected = selectedId === auto.id;
              const delivery = DELIVERY_META[auto.deliveryMode];
              const isBusy = busyId === auto.id;
              const isAutoPaused = !auto.enabled && Boolean(auto.pausedReason);

              return (
                <li
                  key={auto.id}
                  data-shortcut-row=""
                  data-shortcut-label={auto.name}
                  className={cn(
                    "p-4 rounded-[10px] border bg-[color:var(--surface)] flex flex-col gap-3",
                    selected
                      ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                      : "border-[color:var(--border)]",
                  )}
                  style={
                    isAutoPaused
                      ? { borderLeft: "3px solid var(--err)" }
                      : auto.enabled
                        ? { borderLeft: "3px solid var(--ok)" }
                        : undefined
                  }
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedId(auto.id)}
                          className="panel-title text-ink-1 text-left hover:underline cursor-pointer bg-transparent border-0 p-0 break-words"
                        >
                          {auto.name}
                        </button>
                        <StatusBadge
                          dim={isAutoPaused ? "err" : auto.enabled ? "ok" : "neutral"}
                        >
                          {isAutoPaused
                            ? "Auto-pauset (3 feil)"
                            : auto.enabled
                              ? "Aktiv"
                              : "Pauset"}
                        </StatusBadge>
                        <Pill dim={delivery.dim}>{delivery.label}</Pill>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5 mono text-[12px] text-ink-2">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
                          <span>{describeSchedule(auto)}</span>
                        </span>
                        <span>Handling: {ACTION_LABELS[auto.actionType]}</span>
                        {auto.consecutiveFailures > 0 && (
                          <span className="text-ink-1">
                            Feil på rad: {auto.consecutiveFailures}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1 mono text-[12px] text-ink-3">
                        <span>Sist kjørt: {formatDateTime(auto.lastRunAt)}</span>
                        <span>Neste kjøring: {formatDateTime(auto.nextRunAt)}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 print-hidden">
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setSelectedId(auto.id)}
                        className={cn(
                          "px-2.5 py-1.5 rounded-[10px] border mono text-[12px] cursor-pointer",
                          selected
                            ? "border-[color:var(--primary)] bg-[color:var(--surface)] text-ink-1"
                            : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)]",
                        )}
                      >
                        Kjørelogg
                      </button>

                      {!readOnly && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRunNow(auto)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                          >
                            <Play className="w-3.5 h-3.5" strokeWidth={1.5} />
                            <span>{isBusy ? "Kjører…" : "Kjør nå"}</span>
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleEnabled(auto)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer disabled:opacity-50"
                          >
                            {auto.enabled ? (
                              <>
                                <Pause className="w-3.5 h-3.5" strokeWidth={1.5} />
                                <span>Pause</span>
                              </>
                            ) : (
                              <>
                                <Play className="w-3.5 h-3.5" strokeWidth={1.5} />
                                <span>Gjenoppta</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openEditForm(auto)}
                            aria-label={`Rediger ${auto.name}`}
                            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setDeleteTarget(auto)}
                            aria-label={`Slett ${auto.name}`}
                            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {/* Run history for selected automation via `<RunBoard />` + `<DataTable />` */}
      {selectedAutomation && (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="panel-title text-ink-1">
              Kjøringshistorikk: {selectedAutomation.name}
            </h2>
            <button
              type="button"
              onClick={() => void loadRuns(selectedAutomation.id)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] cursor-pointer print-hidden"
            >
              <RefreshCw className={cn("w-3.5 h-3.5", runsLoading && "animate-spin")} strokeWidth={1.5} />
              <span>Oppdater logg</span>
            </button>
          </div>

          <RunBoard
            title={`Kjøringer — ${selectedAutomation.name}`}
            live={runs.some((r) => r.status === "running")}
            failures={runBoardFailures}
            history={runBoardHistory}
            initialLimit={8}
            ariaLabel={`Kjøringsoversikt for ${selectedAutomation.name}`}
          />

          <Panel>
            <PanelHeader title="Detaljert kjørelogg" meta={`${runs.length} kjøringer (90d retensjon)`} />
            <DataTable
              columns={runColumns}
              rows={runs}
              rowKey={(r) => String(r.id)}
              getRowLabel={(r) => `Kjøring #${r.id} (${r.status})`}
              exportFilename={
                readOnly ? undefined : `automasjon-${selectedAutomation.name}-kjorelogg`
              }
              emptyLabel="Ingen kjøringer registrert for denne automasjonen ennå."
              ariaLabel={`Kjørelogg for ${selectedAutomation.name}`}
            />
          </Panel>
        </section>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Slett automasjon"
        description={
          deleteTarget
            ? `Slette automasjonen «${deleteTarget.name}» og tilhørende kjørelogg?`
            : ""
        }
        confirmLabel="Slett automasjon"
        cancelLabel="Avbryt"
        destructive
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </PageShell>
  );
}

export default function AutomationsPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <Panel>
            <PanelHeader title="Automasjoner" />
            <div className="mono text-[13px] text-ink-3">Laster…</div>
          </Panel>
        </PageShell>
      }
    >
      <AutomationsView />
    </Suspense>
  );
}
