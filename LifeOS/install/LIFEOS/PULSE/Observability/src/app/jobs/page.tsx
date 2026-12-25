"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Clock, Lock, Play, RefreshCw, SlidersHorizontal, X } from "lucide-react";
import {
  DayCalendar,
  FigureDaySchedule,
  RunBoard,
  type DayCalendarDay,
  type DayCalendarSeries,
  type DayScheduleRow,
  type RunBoardActiveRun,
  type RunBoardFailure,
  type RunBoardHistoryItem,
} from "@/components/figures";
import {
  DataTable,
  MonthPicker,
  NB_MONTHS,
  ReportIssueLink,
  buildMonthGrid,
  formatIsoDate,
  formatYearMonth,
  parseYearMonth,
  type DataTableColumn,
} from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import type { ExportColumn } from "@/lib/export";
import type { FigureTone } from "@/lib/viz-types";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  TabBar,
  dimStyle,
  type Dim,
  type TechDetailSection,
} from "@/components/ui/chrome";

type ExecutorKind = "pulse" | "systemd" | "local" | "arbol" | "hermes" | "automations";
type JobStateKind = "running" | "installed" | "available" | "unknown";

interface ScheduledJob {
  id: string;
  title: string;
  executor: ExecutorKind;
  cadence: string;
  state: JobStateKind;
  purpose?: string;
  category?: string;
  lastRun?: string;
  nextRun?: string;
  schedule?: string;
  enabled?: boolean;
  source?: "system" | "user";
  scheduleError?: string;
}

interface ApiDayScheduleRow {
  id: string;
  title: string;
  executor: string;
  cadence: string;
  schedule: string;
  minutes: number[];
  runsPerDay: number;
  dense: boolean;
}

interface WindowRunStats {
  total: number;
  ok: number;
  failed: number;
  avgDurationMs: number | null;
}

interface JobsOverviewPayload {
  updatedAt: string;
  jobs: ScheduledJob[];
  executors: Record<string, number>;
  daySchedule: ApiDayScheduleRow[];
  stats24h: WindowRunStats;
  stats7d: WindowRunStats;
  hermesHealth?: { healthy?: boolean; detail?: string } | null;
}

interface JobRunRow {
  id: number;
  job_name: string;
  executor: string;
  started_at: string;
  finished_at: string | null;
  status: "ok" | "error" | "timeout" | "skipped";
  duration_ms: number | null;
  exit_code: number | null;
  summary: string | null;
}

interface JobRunsPayload {
  runs: JobRunRow[];
  days: number;
  count: number;
}

interface AutomationRecordLite {
  id: string;
  name: string;
  triggerType: string;
  schedule?: Record<string, unknown>;
  actionType?: string;
  enabled: boolean;
  pausedReason?: string | null;
  consecutiveFailures?: number;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
}

const EXECUTOR_LABELS: Record<ExecutorKind, string> = {
  pulse: "Pulse cron",
  systemd: "systemd --user",
  local: "launchd",
  arbol: "Arbol",
  hermes: "Hermes",
  automations: "Automasjoner",
};

const EXECUTOR_TONE: Record<ExecutorKind, FigureTone> = {
  pulse: "primary",
  systemd: "2",
  local: "3",
  arbol: "4",
  hermes: "5",
  automations: "6",
};

const CALENDAR_RUN_SERIES: DayCalendarSeries[] = [
  { key: "ok", label: "OK", tone: "good" },
  { key: "failed", label: "Feil / tidsavbrudd", tone: "bad" },
  { key: "skipped", label: "Hoppet over", tone: "muted" },
];

function isoDateFromTimestamp(iso: string): string {
  const d = new Date(iso);
  if (!Number.isNaN(d.getTime())) return formatIsoDate(d);
  return iso.slice(0, 10);
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: "Hvert 15. min", expr: "*/15 * * * *" },
  { label: "Hver time (:00)", expr: "0 * * * *" },
  { label: "Daglig 06:00", expr: "0 6 * * *" },
  { label: "Nattlig 04:15", expr: "15 4 * * *" },
  { label: "Mandag 05:00", expr: "0 5 * * 1" },
];

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Kjøremiljøer og datakilder",
    body: "Samler Pulse-cron (PULSE.toml + PULSE.user.toml), Linux systemd --user-timere, macOS launchd, Arbol Workers, Hermes sidecar og tidsstyrte automasjoner i én døgnplan.",
    mono: "GET /api/jobs · GET /api/jobs/runs?days=7 · POST /api/jobs/:name/run · PATCH /api/jobs/:name/schedule",
  },
  {
    heading: "Trygg tidsplan-overstyring",
    body: "Redigering av cron-uttrykk skriver utelukkende til PULSE.user.toml (aldri til git-sporet PULSE.toml) og validerer 5-felts cron-syntaks før atomisk lagring.",
    mono: "PULSE.user.toml (atomisk write + rename)",
  },
  {
    heading: "Kjøringshistorikk og personvern",
    body: "Lagrer start, slutt, status, varighet og sanert sammendrag (maks 200 tegn, uten nøkler eller tokens) i ops.sqlite med 30 dagers retensjon.",
  },
];

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("nb-NO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTimeOnly(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("nb-NO", { hour: "2-digit", minute: "2-digit" });
}

function computeAutomationMinutes(auto: AutomationRecordLite): number[] {
  const sched = auto.schedule ?? {};
  const trigger = auto.triggerType;
  if (trigger === "interval") {
    const rawEvery = Number(sched.everyMinutes ?? sched.minutes ?? sched.intervalMinutes ?? 0);
    if (!Number.isFinite(rawEvery) || rawEvery <= 0) return [];
    const step = Math.max(5, Math.min(720, Math.round(rawEvery)));
    const out: number[] = [];
    for (let m = 0; m < 1440; m += step) out.push(m);
    return out;
  }
  if (trigger === "daily" || trigger === "weekly" || trigger === "monthly") {
    if (typeof sched.time === "string" && /^\d{1,2}:\d{2}$/.test(sched.time)) {
      const [hStr, mStr] = sched.time.split(":");
      const h = Number(hStr);
      const m = Number(mStr);
      if (h >= 0 && h < 24 && m >= 0 && m < 60) return [h * 60 + m];
    }
    const h = Number(sched.hour ?? 8);
    const m = Number(sched.minute ?? 0);
    if (Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h < 24 && m >= 0 && m < 60) {
      return [Math.floor(h) * 60 + Math.floor(m)];
    }
  }
  return [];
}

function describeAutomationCadence(auto: AutomationRecordLite): string {
  const sched = auto.schedule ?? {};
  if (auto.triggerType === "interval") {
    const every = Number(sched.everyMinutes ?? sched.minutes ?? sched.intervalMinutes ?? 0);
    return every > 0 ? `Hver ${every}. min` : "Intervall";
  }
  const timeStr =
    typeof sched.time === "string"
      ? sched.time
      : sched.hour !== undefined
        ? `${String(sched.hour).padStart(2, "0")}:${String(sched.minute ?? 0).padStart(2, "0")}`
        : "";
  if (auto.triggerType === "daily") return timeStr ? `Daglig ${timeStr}` : "Daglig";
  if (auto.triggerType === "weekly") return timeStr ? `Ukentlig ${timeStr}` : "Ukentlig";
  if (auto.triggerType === "monthly") return timeStr ? `Månedlig ${timeStr}` : "Månedlig";
  return `Betingelse (${auto.triggerType})`;
}

function jobStatusMeta(job: ScheduledJob): { label: string; dim: Dim; group: string } {
  if (job.scheduleError) return { label: "Ugyldig plan", dim: "err", group: "paused" };
  if (job.enabled === false) return { label: "Pauset", dim: "neutral", group: "paused" };
  if (job.state === "running") return { label: "Aktiv", dim: "ok", group: "active" };
  if (job.state === "installed") return { label: "Installert", dim: "blue", group: "installed" };
  if (job.state === "available") return { label: "Tilgjengelig", dim: "neutral", group: "available" };
  return { label: "Ukjent", dim: "warn", group: "paused" };
}

function runStatusMeta(status: JobRunRow["status"]): { label: string; dim: Dim } {
  if (status === "ok") return { label: "OK", dim: "ok" };
  if (status === "timeout") return { label: "Tidsavbrudd", dim: "warn" };
  if (status === "error") return { label: "Feil", dim: "err" };
  return { label: "Hoppet over", dim: "neutral" };
}

function JobsContent() {
  const searchParams = useSearchParams();
  const initialExecutor = (searchParams.get("executor") ?? "all") as "all" | ExecutorKind;
  const initialSearch = searchParams.get("job") ?? "";

  const { readOnly } = useObserverMode();
  const [overview, setOverview] = useState<JobsOverviewPayload | null>(null);
  const [runsData, setRunsData] = useState<JobRunsPayload | null>(null);
  const [calendarRuns, setCalendarRuns] = useState<JobRunRow[]>([]);
  const [automations, setAutomations] = useState<AutomationRecordLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const todayIso = useMemo(() => formatIsoDate(new Date()), []);
  const currentYearMonth = useMemo(() => {
    const d = new Date();
    return formatYearMonth(d.getFullYear(), d.getMonth());
  }, []);
  const [selectedMonth, setSelectedMonth] = useState<string>(currentYearMonth);
  const [selectedCalendarDate, setSelectedCalendarDate] = useState<string | null>(null);

  const [tab, setTab] = useState<"schedule" | "history">("schedule");
  const [executorFilter, setExecutorFilter] = useState<"all" | ExecutorKind>(initialExecutor);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "installed" | "paused">("all");
  const [searchQuery, setSearchQuery] = useState(initialSearch);
  const [runDays, setRunDays] = useState<number>(7);
  const [runJobFilter, setRunJobFilter] = useState<string>("");

  const [runningJob, setRunningJob] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{ dim: Dim; text: string } | null>(null);

  const [editingJob, setEditingJob] = useState<ScheduledJob | null>(null);
  const [editSchedule, setEditSchedule] = useState("");
  const [editEnabled, setEditEnabled] = useState(true);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [nowMinute, setNowMinute] = useState<number>(() => {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  });

  useEffect(() => {
    const tick = () => {
      const d = new Date();
      setNowMinute(d.getHours() * 60 + d.getMinutes());
    };
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const fetchAll = useCallback(async () => {
    setError(null);
    try {
      const runsParams = new URLSearchParams({ days: String(runDays), limit: "200" });
      if (runJobFilter) runsParams.set("name", runJobFilter);

      const [jobsRes, runsRes, calendarRunsRes, autoRes] = await Promise.all([
        fetch("/api/jobs", { cache: "no-store" }),
        fetch(`/api/jobs/runs?${runsParams.toString()}`, { cache: "no-store" }),
        fetch("/api/jobs/runs?days=90&limit=500", { cache: "no-store" }).catch(() => null),
        fetch("/api/automations", { cache: "no-store" }).catch(() => null),
      ]);

      if (!jobsRes.ok) throw new Error(`GET /api/jobs svarte HTTP ${jobsRes.status}`);
      const jobsJson = (await jobsRes.json()) as JobsOverviewPayload;
      setOverview(jobsJson);

      if (runsRes.ok) {
        const runsJson = (await runsRes.json()) as JobRunsPayload;
        setRunsData(runsJson);
      }

      if (calendarRunsRes && calendarRunsRes.ok) {
        const calJson = (await calendarRunsRes.json()) as JobRunsPayload;
        setCalendarRuns(Array.isArray(calJson.runs) ? calJson.runs : []);
      }

      if (autoRes && autoRes.ok) {
        const autoJson = (await autoRes.json()) as { automations?: AutomationRecordLite[] };
        setAutomations(Array.isArray(autoJson.automations) ? autoJson.automations : []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [runDays, runJobFilter]);

  useEffect(() => {
    void fetchAll();
    const timer = window.setInterval(() => {
      void fetchAll();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [fetchAll]);

  const allJobs = useMemo<ScheduledJob[]>(() => {
    const base = overview?.jobs ?? [];
    const mappedAutomations: ScheduledJob[] = automations.map((a) => ({
      id: `automation:${a.id}`,
      title: a.name,
      executor: "automations",
      cadence: describeAutomationCadence(a),
      state: a.enabled ? "running" : "installed",
      purpose: a.pausedReason
        ? `Pauset: ${a.pausedReason}`
        : a.actionType
          ? `Handling: ${a.actionType}`
          : undefined,
      lastRun: a.lastRunAt ?? undefined,
      nextRun: a.nextRunAt ?? undefined,
      enabled: a.enabled,
    }));
    return [...base, ...mappedAutomations];
  }, [overview, automations]);

  const executorCounts = useMemo(() => {
    const counts: Record<ExecutorKind, number> = {
      pulse: 0,
      systemd: 0,
      local: 0,
      arbol: 0,
      hermes: 0,
      automations: 0,
    };
    for (const j of allJobs) {
      if (j.executor in counts) counts[j.executor] += 1;
    }
    return counts;
  }, [allJobs]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allJobs.filter((job) => {
      if (executorFilter !== "all" && job.executor !== executorFilter) return false;
      const meta = jobStatusMeta(job);
      if (statusFilter !== "all" && meta.group !== statusFilter) return false;
      if (!q) return true;
      const hay = [job.id, job.title, job.executor, job.cadence, job.schedule, job.purpose, job.category]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [allJobs, executorFilter, statusFilter, searchQuery]);

  const dayScheduleRows = useMemo<DayScheduleRow[]>(() => {
    const rows: DayScheduleRow[] = [];
    const jobById = new Map(allJobs.map((j) => [j.id, j]));

    for (const item of overview?.daySchedule ?? []) {
      const exec = (item.executor in EXECUTOR_TONE ? item.executor : "pulse") as ExecutorKind;
      if (executorFilter !== "all" && exec !== executorFilter) continue;
      const job = jobById.get(item.id);
      const status: DayScheduleRow["status"] =
        job?.scheduleError
          ? "bad"
          : job?.enabled === false
            ? "paused"
            : job?.state === "running"
              ? "ok"
              : "warn";

      rows.push({
        id: item.id,
        name: item.title || item.id,
        schedule: item.cadence || item.schedule,
        minutes: item.minutes,
        dense: item.dense,
        runsPerDay: item.runsPerDay,
        tone: EXECUTOR_TONE[exec],
        status,
        tip: {
          title: item.title || item.id,
          subtitle: EXECUTOR_LABELS[exec] ?? exec,
          rows: [
            { label: "Cron", value: item.schedule },
            { label: "Frekvens", value: `${item.runsPerDay} per døgn`, color: EXECUTOR_TONE[exec] },
            ...(job?.lastRun ? [{ label: "Sist kjørt", value: formatDateTime(job.lastRun) }] : []),
            ...(job?.purpose ? [{ label: "Formål", value: job.purpose, muted: true }] : []),
          ],
        },
      });
    }

    if (executorFilter === "all" || executorFilter === "automations") {
      for (const auto of automations) {
        const mins = computeAutomationMinutes(auto);
        if (mins.length === 0) continue;
        rows.push({
          id: `automation:${auto.id}`,
          name: auto.name,
          schedule: describeAutomationCadence(auto),
          minutes: mins,
          dense: mins.length > 48,
          runsPerDay: mins.length,
          tone: "6",
          status: auto.enabled ? "ok" : "paused",
          href: "/automations",
          tip: {
            title: auto.name,
            subtitle: "Automasjon",
            rows: [
              { label: "Plan", value: describeAutomationCadence(auto), color: "6" },
              { label: "Status", value: auto.enabled ? "Aktiv" : "Pauset" },
              ...(auto.lastRunAt ? [{ label: "Sist kjørt", value: formatDateTime(auto.lastRunAt) }] : []),
            ],
          },
        });
      }
    }

    return rows;
  }, [overview, allJobs, automations, executorFilter]);

  const runs = useMemo(() => runsData?.runs ?? [], [runsData]);

  const monthMeta = useMemo(() => {
    const parsed = parseYearMonth(selectedMonth);
    const now = new Date();
    const year = parsed?.year ?? now.getFullYear();
    const month = parsed?.month ?? now.getMonth();
    return {
      year,
      month,
      label: `${NB_MONTHS[month]} ${year}`,
      ym: formatYearMonth(year, month),
    };
  }, [selectedMonth]);

  const runsByDate = useMemo(() => {
    const source = calendarRuns.length > 0 ? calendarRuns : runs;
    const map = new Map<string, JobRunRow[]>();
    for (const run of source) {
      if (executorFilter !== "all" && run.executor !== executorFilter) continue;
      const isoDay = isoDateFromTimestamp(run.started_at);
      const bucket = map.get(isoDay);
      if (bucket) bucket.push(run);
      else map.set(isoDay, [run]);
    }
    return map;
  }, [calendarRuns, runs, executorFilter]);

  const calendarDays = useMemo<DayCalendarDay[]>(() => {
    const rawGrid = buildMonthGrid(monthMeta.year, monthMeta.month, todayIso);
    const lastWeekHasInMonth = rawGrid.slice(35, 42).some((cell) => cell.inMonth);
    const trimmedGrid = lastWeekHasInMonth ? rawGrid : rawGrid.slice(0, 35);

    return trimmedGrid.map((cell, idx) => {
      const dayRuns = runsByDate.get(cell.iso) ?? [];
      let ok = 0;
      let failed = 0;
      let skipped = 0;
      for (const r of dayRuns) {
        if (r.status === "ok") ok += 1;
        else if (r.status === "error" || r.status === "timeout") failed += 1;
        else skipped += 1;
      }
      const total = ok + failed + skipped;
      return {
        date: cell.iso,
        inMonth: cell.inMonth,
        isToday: cell.isToday,
        isWeekend: idx % 7 >= 5,
        values: { ok, failed, skipped },
        total,
        tip: {
          title: cell.iso,
          subtitle:
            total > 0
              ? `${total} kjøring${total === 1 ? "" : "er"}`
              : "Ingen registrerte kjøringer",
          rows:
            total > 0
              ? [
                  { label: "OK", value: String(ok), color: "good" },
                  {
                    label: "Feil / tidsavbrudd",
                    value: String(failed),
                    color: failed > 0 ? "bad" : "muted",
                  },
                  ...(skipped > 0
                    ? [{ label: "Hoppet over", value: String(skipped), color: "muted" as const }]
                    : []),
                ]
              : [{ label: "Status", value: "Ingen kjøringer denne dagen", muted: true }],
          hint: total > 0 ? "Klikk dagen for å inspisere kjøringene" : undefined,
        },
      };
    });
  }, [monthMeta.year, monthMeta.month, todayIso, runsByDate]);

  const monthRunsSummary = useMemo(() => {
    let total = 0;
    let failed = 0;
    for (const day of calendarDays) {
      if (!day.inMonth) continue;
      total += day.total;
      failed += day.values.failed ?? 0;
    }
    return { total, failed };
  }, [calendarDays]);

  const selectedDayRuns = useMemo(
    () => (selectedCalendarDate ? (runsByDate.get(selectedCalendarDate) ?? []) : []),
    [selectedCalendarDate, runsByDate],
  );

  const runBoardProps = useMemo(() => {
    const activeRun: RunBoardActiveRun | null = runningJob
      ? {
          id: `active-${runningJob}`,
          name: runningJob,
          status: "running",
          startedAt: "Nå",
          progressState: "indeterminate",
          detail: "Manuell kjøring startet fra /jobs",
        }
      : null;

    const failures: RunBoardFailure[] = runs
      .filter((r) => r.status === "error" || r.status === "timeout")
      .slice(0, 5)
      .map((r) => ({
        id: String(r.id),
        name: r.job_name,
        message: r.summary || (r.status === "timeout" ? "Kjøringen overskred tidsfristen." : `Avsluttet med kode ${r.exit_code ?? 1}.`),
        occurredAt: formatDateTime(r.started_at),
      }));

    const history: RunBoardHistoryItem[] = runs.map((r) => ({
      id: String(r.id),
      name: r.job_name,
      status: r.status === "error" || r.status === "timeout" ? "failed" : "done",
      runMs: r.duration_ms ?? 0,
      startedAt: formatTimeOnly(r.started_at),
      summary: r.summary ?? undefined,
      tip: {
        title: r.job_name,
        subtitle: `${r.executor} · ${formatDateTime(r.started_at)}`,
        rows: [
          { label: "Status", value: runStatusMeta(r.status).label, color: r.status === "ok" ? "good" : "bad" },
          { label: "Varighet", value: formatDuration(r.duration_ms) },
          ...(r.exit_code !== null ? [{ label: "Exit-kode", value: String(r.exit_code) }] : []),
          ...(r.summary ? [{ label: "Sammendrag", value: r.summary, muted: true }] : []),
        ],
      },
    }));

    return {
      activeRun,
      failures,
      history,
      counts: {
        running: runningJob ? 1 : 0,
        queued: 0,
        done: runs.filter((r) => r.status === "ok" || r.status === "skipped").length,
        failed: runs.filter((r) => r.status === "error" || r.status === "timeout").length,
      },
    };
  }, [runs, runningJob]);

  const handleRunNow = useCallback(
    async (job: ScheduledJob) => {
      if (readOnly || runningJob) return;
      setRunningJob(job.id);
      setActionBanner(null);
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(job.id)}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const payload = (await res.json().catch(() => null)) as {
          ok?: boolean;
          status?: string;
          durationMs?: number;
          summary?: string | null;
          message?: string;
        } | null;

        if (!res.ok) {
          throw new Error(payload?.message || `HTTP ${res.status}`);
        }

        const succeeded = payload?.status === "ok";
        setActionBanner({
          dim: succeeded ? "ok" : "warn",
          text: succeeded
            ? `Kjørte «${job.title}» på ${formatDuration(payload?.durationMs)}${payload?.summary ? ` — ${payload.summary}` : "."}`
            : `«${job.title}» avsluttet med status «${payload?.status ?? "error"}»${payload?.summary ? `: ${payload.summary}` : "."}`,
        });
        await fetchAll();
      } catch (e) {
        setActionBanner({
          dim: "err",
          text: `Kunne ikke kjøre «${job.title}»: ${e instanceof Error ? e.message : String(e)}`,
        });
      } finally {
        setRunningJob(null);
      }
    },
    [readOnly, runningJob, fetchAll],
  );

  const openScheduleEditor = useCallback((job: ScheduledJob) => {
    setEditingJob(job);
    setEditSchedule(job.schedule ?? "0 6 * * *");
    setEditEnabled(job.enabled !== false);
    setEditError(null);
  }, []);

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingJob || readOnly || editSaving) return;
    setEditSaving(true);
    setEditError(null);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(editingJob.id)}/schedule`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schedule: editSchedule.trim(),
          enabled: editEnabled,
        }),
      });
      const payload = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        throw new Error(payload?.message || `HTTP ${res.status}`);
      }
      setActionBanner({
        dim: "ok",
        text: `Oppdaterte tidsplan for «${editingJob.title}» (${editSchedule.trim()}) i PULSE.user.toml.`,
      });
      setEditingJob(null);
      await fetchAll();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setEditSaving(false);
    }
  };

  const activeJobsCount = useMemo(
    () => allJobs.filter((j) => j.enabled !== false && !j.scheduleError && (j.state === "running" || j.state === "installed")).length,
    [allJobs],
  );

  const jobColumns = useMemo<DataTableColumn<ScheduledJob>[]>(
    () => [
      {
        id: "title",
        label: "Jobb",
        sortType: "text",
        sortValue: (row) => row.title || row.id,
        exportValue: (row) => row.title || row.id,
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[14px] font-medium text-ink-1 break-words">{row.title || row.id}</div>
            <div className="mono text-[12px] text-ink-3 break-all">{row.id}</div>
            {row.purpose && (
              <div className="text-[12px] text-ink-2 mt-0.5 break-words">{row.purpose}</div>
            )}
          </div>
        ),
      },
      {
        id: "executor",
        label: "Kjøremiljø",
        sortType: "text",
        sortValue: (row) => EXECUTOR_LABELS[row.executor] ?? row.executor,
        exportValue: (row) => EXECUTOR_LABELS[row.executor] ?? row.executor,
        render: (row) => (
          <Pill>{EXECUTOR_LABELS[row.executor] ?? row.executor}</Pill>
        ),
      },
      {
        id: "schedule",
        label: "Tidsplan",
        sortType: "text",
        sortValue: (row) => row.schedule || row.cadence,
        exportValue: (row) => row.schedule || row.cadence,
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[13px] text-ink-1 break-words">{row.cadence}</div>
            {row.schedule && row.schedule !== row.cadence && (
              <div className="mono text-[12px] text-ink-3 break-all">{row.schedule}</div>
            )}
            {row.source === "user" && (
              <div className="mono text-[12px] text-ink-3">Overstyrt i PULSE.user.toml</div>
            )}
          </div>
        ),
      },
      {
        id: "state",
        label: "Status",
        sortType: "text",
        sortValue: (row) => jobStatusMeta(row).label,
        exportValue: (row) => jobStatusMeta(row).label,
        render: (row) => {
          const st = jobStatusMeta(row);
          return <Pill dim={st.dim}>{st.label}</Pill>;
        },
      },
      {
        id: "lastRun",
        label: "Siste / Neste",
        sortType: "date",
        sortValue: (row) => row.lastRun ?? row.nextRun ?? null,
        exportValue: (row) => row.lastRun ?? "",
        render: (row) => (
          <div className="mono text-[12px] text-ink-2">
            <div>Sist: {formatDateTime(row.lastRun)}</div>
            {row.nextRun && <div className="text-ink-3">Neste: {formatDateTime(row.nextRun)}</div>}
          </div>
        ),
      },
      {
        id: "actions",
        label: "Handlinger",
        align: "right",
        sortType: false,
        exportValue: (row) => (row.executor === "pulse" ? "Pulse-jobb" : row.executor),
        render: (row) => {
          if (row.executor !== "pulse") {
            return <span className="mono text-[12px] text-ink-3">Skrivebeskyttet</span>;
          }
          if (readOnly) {
            return <span className="mono text-[12px] text-ink-3">Låst i lesemodus</span>;
          }
          const isRunning = runningJob === row.id;
          return (
            <div className="inline-flex flex-wrap items-center justify-end gap-2 print-hidden">
              <button
                type="button"
                disabled={Boolean(runningJob)}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleRunNow(row);
                }}
                className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                <span>{isRunning ? "Kjører…" : "Kjør nå"}</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  openScheduleEditor(row);
                }}
                className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                <span>Tidsplan</span>
              </button>
            </div>
          );
        },
      },
    ],
    [readOnly, runningJob, handleRunNow, openScheduleEditor],
  );

  const runHistoryColumns = useMemo<DataTableColumn<JobRunRow>[]>(
    () => [
      {
        id: "started_at",
        label: "Tidspunkt",
        sortType: "date",
        sortValue: (row) => row.started_at,
        exportValue: (row) => row.started_at,
        render: (row) => <span className="mono text-[12px] text-ink-2">{formatDateTime(row.started_at)}</span>,
      },
      {
        id: "job_name",
        label: "Jobb",
        sortType: "text",
        sortValue: (row) => row.job_name,
        exportValue: (row) => row.job_name,
        render: (row) => (
          <div className="min-w-0">
            <div className="mono text-[12px] text-ink-1 break-all">{row.job_name}</div>
            <div className="mono text-[12px] text-ink-3">{row.executor}</div>
          </div>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "text",
        sortValue: (row) => row.status,
        exportValue: (row) => row.status,
        render: (row) => {
          const meta = runStatusMeta(row.status);
          return <Pill dim={meta.dim}>{meta.label}</Pill>;
        },
      },
      {
        id: "duration_ms",
        label: "Varighet",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.duration_ms ?? -1,
        exportValue: (row) => row.duration_ms ?? "",
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{formatDuration(row.duration_ms)}</span>,
      },
      {
        id: "summary",
        label: "Sammendrag",
        sortType: "text",
        sortValue: (row) => row.summary ?? "",
        exportValue: (row) => row.summary ?? "",
        render: (row) => (
          <span className="text-[13px] text-ink-2 break-words">{row.summary || "—"}</span>
        ),
      },
    ],
    [],
  );

  const exportJobColumns = useMemo<ExportColumn<ScheduledJob>[]>(
    () => [
      { key: "id", label: "ID" },
      { key: "title", label: "Navn" },
      { key: "executor", label: "Kjøremiljø", get: (r) => EXECUTOR_LABELS[r.executor] ?? r.executor },
      { key: "cadence", label: "Frekvens" },
      { key: "schedule", label: "Cron", get: (r) => r.schedule ?? "" },
      { key: "state", label: "Status", get: (r) => jobStatusMeta(r).label },
      { key: "lastRun", label: "Sist kjørt", get: (r) => r.lastRun ?? "" },
      { key: "nextRun", label: "Neste kjøring", get: (r) => r.nextRun ?? "" },
    ],
    [],
  );

  const exportRunColumns = useMemo<ExportColumn<JobRunRow>[]>(
    () => [
      { key: "started_at", label: "Startet" },
      { key: "job_name", label: "Jobb" },
      { key: "executor", label: "Kjøremiljø" },
      { key: "status", label: "Status" },
      { key: "duration_ms", label: "Varighet (ms)" },
      { key: "exit_code", label: "Exit-kode" },
      { key: "summary", label: "Sammendrag" },
    ],
    [],
  );

  const knownJobNames = useMemo(() => {
    const set = new Set<string>();
    for (const r of runs) set.add(r.job_name);
    for (const j of allJobs) if (j.executor === "pulse") set.add(j.id);
    return [...set].sort();
  }, [runs, allJobs]);

  return (
    <PageShell>
      <PageHeader
        art="system"
        title="Planlagte jobber"
        subtitle="Samlet døgnplan og kjørehistorikk på tvers av Pulse cron, systemd --user, launchd, Arbol, Hermes og automasjoner."
        help="Viser når hver jobb kjører i løpet av døgnet, nylige kjøringer fra ops.sqlite, og gir trygg 1-klikks kjøring og tidsplan-overstyring til PULSE.user.toml."
        techTitle="Planlagte jobber og kjørehistorikk"
        techEyebrow="Drift og tidsplaner"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void fetchAll()}
              className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer print-hidden"
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
              <span>Oppdater</span>
            </button>
            {tab === "schedule" ? (
              <ExportMenu
                filename="lifeos-planlagte-jobber"
                title="Planlagte jobber"
                filters={{ executor: executorFilter, status: statusFilter, query: searchQuery }}
                columns={exportJobColumns}
                rows={filteredJobs}
              />
            ) : (
              <ExportMenu
                filename="lifeos-kjorehistorikk"
                title="Kjørehistorikk"
                filters={{ days: runDays, job: runJobFilter || "alle" }}
                columns={exportRunColumns}
                rows={runs}
              />
            )}
          </div>
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Kunne ikke hente planlagte jobber: {error}
            </p>
            <ReportIssueLink fromPath="/jobs" errorTitle={`Planlagte jobber feilet: ${error}`} />
          </div>
        </Panel>
      )}

      {actionBanner && (
        <Panel dim={actionBanner.dim}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[13px] text-ink-1">
              <Marker dim={actionBanner.dim} filled />
              <span>{actionBanner.text}</span>
            </p>
            <button
              type="button"
              onClick={() => setActionBanner(null)}
              className="mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer min-h-[40px] px-2"
            >
              Lukk
            </button>
          </div>
        </Panel>
      )}

      {readOnly && (
        <Panel dim="warn">
          <div className="flex items-center gap-2 text-[13px] text-ink-1">
            <Lock className="w-4 h-4 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden />
            <span>
              Lesemodus er aktiv. Manuell kjøring («Kjør nå») og tidsplan-redigering er skjult og sperret på serveren.
            </span>
          </div>
        </Panel>
      )}

      {loading && !overview ? (
        <Panel>
          <div className="py-8 text-center text-[13px] text-ink-3">Laster planlagte jobber og kjørehistorikk…</div>
        </Panel>
      ) : overview ? (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <StatTile
              label="Totalt jobber"
              value={allJobs.length}
              dim="blue"
              sub={`${executorCounts.pulse} Pulse · ${executorCounts.systemd} systemd · ${executorCounts.automations} automasjoner`}
            />
            <StatTile
              label="Aktive"
              value={activeJobsCount}
              dim="ok"
              sub={`${allJobs.length - activeJobsCount} pauset eller inaktive`}
            />
            <StatTile
              label="Kjøringer (24t)"
              value={overview.stats24h.total}
              sub={
                overview.stats24h.avgDurationMs !== null
                  ? `${overview.stats24h.ok} OK · snitt ${formatDuration(overview.stats24h.avgDurationMs)}`
                  : `${overview.stats24h.ok} OK siste døgn`
              }
            />
            <StatTile
              label="Feil (7d)"
              value={overview.stats7d.failed}
              dim={overview.stats7d.failed > 0 ? "err" : "ok"}
              sub={`Av ${overview.stats7d.total} registrerte kjøringer siste 7 dager`}
            />
          </div>

          <TabBar
            tabs={[
              { id: "schedule", label: "Døgnplan og jobber", badge: allJobs.length },
              { id: "history", label: "Kjørehistorikk", badge: runs.length },
            ]}
            active={tab}
            onChange={setTab}
            right={
              overview.stats7d.failed > 0 ? (
                <ReportIssueLink
                  fromPath="/jobs"
                  errorTitle={`${overview.stats7d.failed} feilede jobbkjøringer siste 7 dager`}
                  label="Meld feil"
                />
              ) : undefined
            }
          />

          {tab === "schedule" && (
            <div className="flex flex-col gap-5">
              <Panel className="print-wide">
                <PanelHeader
                  title="24-timers døgnplan"
                  meta={`${dayScheduleRows.length} tidsstyrte jobber · oppdatert ${formatDateTime(overview.updatedAt)}`}
                />
                <FigureDaySchedule
                  rows={dayScheduleRows}
                  windows={[
                    {
                      startMin: 21 * 60,
                      endMin: 6 * 60,
                      label: "Stilletid 21–06",
                      tone: "muted",
                    },
                  ]}
                  nowMinute={nowMinute}
                  ariaLabel="24-timers døgnplan for planlagte jobber i LifeOS"
                  caption="Stiplet rød linje markerer nåværende klokkeslett. Tette kjøringer (> 48 per døgn) tegnes som sammenhengende bånd."
                />
              </Panel>

              <Panel className="print-wide">
                <PanelHeader
                  title="Månedskalender for jobbkjøringer"
                  meta={`${monthRunsSummary.total} kjøringer i ${monthMeta.label}${monthRunsSummary.failed > 0 ? ` · ${monthRunsSummary.failed} feil` : ""}`}
                  actions={
                    <div className="flex flex-wrap items-center gap-2 print-hidden">
                      <MonthPicker
                        id="jobs-month-picker"
                        value={selectedMonth}
                        onChange={(ym) => {
                          setSelectedMonth(ym);
                          setSelectedCalendarDate(null);
                        }}
                        max={currentYearMonth}
                        placeholder="Velg måned"
                      />
                    </div>
                  }
                />
                <DayCalendar
                  id="jobs-month-calendar"
                  monthLabel={monthMeta.label}
                  series={CALENDAR_RUN_SERIES}
                  days={calendarDays}
                  selectedDate={selectedCalendarDate}
                  onSelectDate={(date) =>
                    setSelectedCalendarDate((prev) => (prev === date ? null : date))
                  }
                  unit="kjøringer"
                  ariaLabel={`Månedskalender over jobbkjøringer for ${monthMeta.label}`}
                  caption="Stabler daglige jobbkjøringer fra ops.sqlite etter utfall (OK, feil/tidsavbrudd og hoppet over). Klikk en dag for å inspisere kjøringene."
                />
                {selectedCalendarDate && (
                  <div className="mt-4 rounded-[10px] border border-[color:var(--border)] p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[color:var(--line-1)]">
                      <div className="min-w-0">
                        <div className="text-[14px] font-medium text-ink-1">
                          Kjøringer {selectedCalendarDate}
                        </div>
                        <div className="mono text-[12px] text-ink-3">
                          {selectedDayRuns.length} registrerte kjøring
                          {selectedDayRuns.length === 1 ? "" : "er"}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedCalendarDate(null)}
                        className="px-3 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer print-hidden"
                      >
                        Lukk dagsvisning
                      </button>
                    </div>
                    {selectedDayRuns.length === 0 ? (
                      <p className="text-[13px] text-ink-3">
                        Ingen registrerte jobbkjøringer på {selectedCalendarDate}.
                      </p>
                    ) : (
                      <ul className="divide-y divide-[color:var(--border)]">
                        {selectedDayRuns.slice(0, 15).map((run) => {
                          const meta = runStatusMeta(run.status);
                          return (
                            <li
                              key={run.id}
                              className="py-2 flex flex-wrap items-center justify-between gap-2"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="mono text-[12px] text-ink-3 tabular-nums">
                                    {formatTimeOnly(run.started_at)}
                                  </span>
                                  <span className="mono text-[12px] text-ink-1 break-all">
                                    {run.job_name}
                                  </span>
                                  <Pill>{run.executor}</Pill>
                                </div>
                                {run.summary && (
                                  <p className="text-[13px] text-ink-2 mt-0.5 break-words">
                                    {run.summary}
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="mono text-[12px] text-ink-3 tabular-nums">
                                  {formatDuration(run.duration_ms)}
                                </span>
                                <Pill dim={meta.dim}>{meta.label}</Pill>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {selectedDayRuns.length > 15 && (
                      <div className="pt-1 mono text-[12px] text-ink-3">
                        Viser de 15 nyeste av {selectedDayRuns.length} kjøringer denne dagen.
                      </div>
                    )}
                  </div>
                )}
              </Panel>

              <Panel>
                <PanelHeader
                  title="Kjøringsoversikt"
                  meta={`Siste ${runDays} dager`}
                />
                <RunBoard
                  title="Siste jobbkjøringer"
                  activeRun={runBoardProps.activeRun}
                  failures={runBoardProps.failures}
                  history={runBoardProps.history}
                  counts={runBoardProps.counts}
                  initialLimit={8}
                  ariaLabel="Kjøringsoversikt for planlagte jobber"
                />
              </Panel>

              <Panel>
                <PanelHeader
                  title="Alle planlagte jobber"
                  meta={`Viser ${filteredJobs.length} av ${allJobs.length}`}
                />

                <div className="flex flex-col gap-3 mb-4 print-hidden">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="search"
                      data-page-search=""
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filtrer på navn, cron eller formål…"
                      aria-label="Filtrer planlagte jobber"
                      className="flex-1 min-w-[220px] px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                    />
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrer etter status">
                      {(
                        [
                          { id: "all", label: "Alle statuser" },
                          { id: "active", label: "Aktive" },
                          { id: "installed", label: "Installert" },
                          { id: "paused", label: "Pauset / feil" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setStatusFilter(opt.id)}
                          className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                          style={dimStyle("neutral", statusFilter === opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrer etter kjøremiljø">
                    <button
                      type="button"
                      onClick={() => setExecutorFilter("all")}
                      className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                      style={dimStyle("neutral", executorFilter === "all")}
                    >
                      Alle ({allJobs.length})
                    </button>
                    {(Object.keys(EXECUTOR_LABELS) as ExecutorKind[]).map((exec) => (
                      <button
                        key={exec}
                        type="button"
                        onClick={() => setExecutorFilter(exec)}
                        className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                        style={dimStyle("neutral", executorFilter === exec)}
                      >
                        {EXECUTOR_LABELS[exec]} ({executorCounts[exec]})
                      </button>
                    ))}
                  </div>
                </div>

                {filteredJobs.length === 0 ? (
                  <EmptyState
                    inline
                    title="Ingen jobber samsvarer med filteret"
                    hint="Nullstill søk eller velg «Alle» for å vise samtlige registrerte jobber."
                    action={
                      <button
                        type="button"
                        onClick={() => {
                          setExecutorFilter("all");
                          setStatusFilter("all");
                          setSearchQuery("");
                        }}
                        className="px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                      >
                        Nullstill filtre
                      </button>
                    }
                  />
                ) : (
                  <DataTable
                    columns={jobColumns}
                    rows={filteredJobs}
                    rowKey={(row) => `${row.executor}:${row.id}`}
                    getRowLabel={(row) => row.title || row.id}
                    defaultSort={{ columnId: "executor", direction: "asc" }}
                    exportFilename="lifeos-planlagte-jobber"
                    ariaLabel="Tabell over planlagte jobber"
                  />
                )}
              </Panel>
            </div>
          )}

          {tab === "history" && (
            <Panel>
              <PanelHeader
                title="Kjørehistorikk (ops.sqlite)"
                meta={`${runs.length} kjøringer siste ${runDays} dager`}
                actions={
                  <div className="flex flex-wrap items-center gap-2 print-hidden">
                    <select
                      value={runJobFilter}
                      onChange={(e) => setRunJobFilter(e.target.value)}
                      aria-label="Filtrer på jobb"
                      className="px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                    >
                      <option value="">Alle jobber</option>
                      {knownJobNames.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                    <div className="flex items-center gap-1">
                      {[1, 7, 30].map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setRunDays(d)}
                          className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                          style={dimStyle("neutral", runDays === d)}
                        >
                          {d}d
                        </button>
                      ))}
                    </div>
                  </div>
                }
              />

              <DataTable
                columns={runHistoryColumns}
                rows={runs}
                rowKey={(row) => String(row.id)}
                getRowLabel={(row) => `${row.job_name} (${row.status})`}
                defaultSort={{ columnId: "started_at", direction: "desc" }}
                exportFilename="lifeos-kjorehistorikk"
                emptyLabel="Ingen registrerte jobbkjøringer i valgt tidsrom."
                ariaLabel="Tabell over jobbkjøringer"
              />
            </Panel>
          )}
        </>
      ) : null}

      {editingJob && !readOnly && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 print-hidden"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-schedule-title"
          onClick={() => setEditingJob(null)}
        >
          <div
            className="w-full max-w-lg rounded-[10px] border border-[color:var(--border-strong)] p-5 flex flex-col gap-4"
            style={{ background: "var(--surface)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-line-1">
              <div className="min-w-0">
                <h2 id="edit-schedule-title" className="text-[16px] font-medium text-ink-1 break-words">
                  Endre tidsplan: {editingJob.title}
                </h2>
                <p className="mono text-[12px] text-ink-3 mt-0.5 break-all">
                  {editingJob.id} · skriver kun til PULSE.user.toml
                </p>
              </div>
              <button
                type="button"
                aria-label="Lukk"
                onClick={() => setEditingJob(null)}
                className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveSchedule(e)} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="cron-input" className="label-caps text-ink-2">
                  Cron-uttrykk (5 felt: min time dag mnd ukedag)
                </label>
                <input
                  id="cron-input"
                  type="text"
                  value={editSchedule}
                  onChange={(e) => setEditSchedule(e.target.value)}
                  required
                  placeholder="0 6 * * *"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {CRON_PRESETS.map((preset) => (
                    <button
                      key={preset.expr}
                      type="button"
                      onClick={() => setEditSchedule(preset.expr)}
                      className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2.5 text-[13px] text-ink-1 cursor-pointer min-h-[40px]">
                <input
                  type="checkbox"
                  checked={editEnabled}
                  onChange={(e) => setEditEnabled(e.target.checked)}
                  className="w-4 h-4"
                />
                <span>Jobben er aktivert (kjører etter plan)</span>
              </label>

              {editError && (
                <p role="alert" className="text-[13px] text-ink-1 flex items-center gap-2">
                  <Marker dim="err" filled /> {editError}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line-1">
                <button
                  type="button"
                  onClick={() => setEditingJob(null)}
                  className="px-4 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
                >
                  Avbryt
                </button>
                <button
                  type="submit"
                  disabled={editSaving}
                  className="inline-flex items-center gap-1.5 px-4 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer disabled:opacity-50"
                >
                  <Clock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                  <span>{editSaving ? "Lagrer…" : "Lagre til PULSE.user.toml"}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </PageShell>
  );
}

export default function JobsPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="py-12 text-center text-[13px] text-ink-3">Laster planlagte jobber…</div>
        </PageShell>
      }
    >
      <JobsContent />
    </Suspense>
  );
}
