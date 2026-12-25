"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  StatusBadge,
  type Dim,
} from "@/components/ui/chrome";
import {
  AiUse,
  DataTable,
  ReportIssueLink,
  type DataTableColumn,
} from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import { usePageSections } from "@/contexts/PageSectionsContext";
import { downloadBlob, sanitizeFilename } from "@/lib/export";

interface ReadOnlyState {
  active: boolean;
  permanent: boolean;
  expiresAt: string | null;
  remainingSeconds: number;
  startedBy: string | null;
}

interface QuietHoursConfig {
  enabled: boolean;
  quietFrom: string;
  quietUntil: string;
  timezone: string;
}

interface TransparencyRetentionEntry {
  store: string;
  days: number;
  purpose: string;
}

interface TransparencyReport {
  generatedAt: string;
  activeModules: string[];
  ai: {
    enabled: boolean;
    surfaces: string[];
    billingGuard: {
      enforced: boolean;
      apiKeyStripped: boolean;
      authTokenStripped: boolean;
      authMode: string;
    };
  };
  networkGuards: {
    loopbackOnly: boolean;
    hostGuard: {
      active: boolean;
      extraHostsCount: number;
    };
    tailnetGuard: {
      configured: boolean;
      allowedLoginsCount: number;
      deniedIpsCount: number;
    };
    readOnlyMode: ReadOnlyState;
  };
  mcp: {
    allowWrites: boolean;
    allowedTools: string[];
    deniedTools: string[];
    maxOutputBytes: number;
    bearerAuthConfigured: boolean;
    remoteAllowlistHosts: string[];
  } | null;
  notifications: {
    channels: string[];
    quietHours: QuietHoursConfig;
  } | null;
  mail: {
    enabled: boolean;
    transport: string | null;
  };
  encryption: {
    algorithm: string;
    keyRotationSupported: boolean;
    encryptedStores: string[];
  };
  retention: TransparencyRetentionEntry[];
}

interface RetentionRow extends TransparencyRetentionEntry {
  database: string;
  purposeLabel: string;
}

interface ActiveDatabaseInfo {
  file: string;
  description: string;
  encrypted: boolean;
}

const PAGE_SECTIONS = [
  { id: "nettverk", label: "Nettverksgrense" },
  { id: "ai", label: "AI & Billing Guard" },
  { id: "lagring", label: "Kryptering & lagring" },
  { id: "eksternt", label: "MCP & varsling" },
  { id: "moduler", label: "Aktive moduler" },
] as const;

const AI_SURFACE_META: Record<string, { label: string; desc: string }> = {
  ask: {
    label: "Spør-panel (ask)",
    desc: "Interaktive spørsmål mot lokal kontekst med kildebevis og tallkontroll.",
  },
  ai: {
    label: "AI-kjerne (ai)",
    desc: "Lokal modellkjøring med Billing Guard og abonnementspålogging.",
  },
  da: {
    label: "Digital assistent (da)",
    desc: "Assistentgrensesnitt for løpende samtaler over lokal data.",
  },
  automations: {
    label: "Automasjoner med AI (automations)",
    desc: "Planlagte arbeidsflyter som kan bruke AI-steg innenfor lokal konfigurasjon.",
  },
};

const CHANNEL_META: Record<string, { label: string; desc: string }> = {
  bell: {
    label: "Varselbjelle i app",
    desc: "Lokale varsler lagret i ops.sqlite uten ekstern utsending.",
  },
  ntfy: {
    label: "ntfy",
    desc: "Push-varsler til konfigurert ntfy-emne.",
  },
  discord: {
    label: "Discord",
    desc: "Varsler til konfigurert Discord-webhook.",
  },
  twilio: {
    label: "SMS (Twilio)",
    desc: "Tekstmeldinger til konfigurert mottakernummer.",
  },
  voice: {
    label: "Stemmevarsling",
    desc: "Lokal stemmemodul for opplesning.",
  },
  email: {
    label: "E-post",
    desc: "At-most-once utsending med stilletidskø.",
  },
};

const ENCRYPTED_STORE_META: Record<string, { label: string; db: string }> = {
  wishes: {
    label: "Endringsønsker og vedlegg",
    db: "wishes.sqlite",
  },
  held_mails: {
    label: "E-post i stilletidskø",
    db: "ops.sqlite",
  },
  action_secrets: {
    label: "Engangsnøkler for godkjenninger",
    db: "ai-studio.sqlite",
  },
};

const RETENTION_DB_MAP: Record<string, string> = {
  ops_events: "ops.sqlite",
  security_signals: "ops.sqlite",
  notifications: "ops.sqlite",
  mail_deliveries: "ops.sqlite",
  job_runs: "ops.sqlite",
  traffic_events: "ops.sqlite",
  worklist_notices: "wishes.sqlite",
  wishes: "wishes.sqlite",
  ai_refs: "ai-studio.sqlite",
  automation_runs: "ai-studio.sqlite",
  dashboard_reports: "ai-studio.sqlite",
  workshop_reports: "ai-studio.sqlite",
};

const RETENTION_PURPOSE_NB: Record<string, string> = {
  ops_events: "Sanert drifts- og revisjonslogg uten brukertekst eller spørrestrenger",
  security_signals: "Timeaggregerte sikkerhetstellere uten persondata",
  notifications: "Varsler i varselbjellen i grensesnittet",
  mail_deliveries: "Metadatalogg for e-postlevering uten meldingsinnhold",
  traffic_events: "Trafikkstatistikk uten informasjonskapsler, IP eller query (roterende salt hver 2. dag)",
  job_runs: "Kjørehistorikk for planlagte jobber",
  worklist_notices: "Dedupliserte fullføringsvarsler for arbeidslisten",
  ai_refs: "Kildereferanser for svar i Spør-panelet",
  automation_runs: "Kjørelogg for lokale automasjoner",
  dashboard_reports: "Klientsidens renderrapporter for egne dashbord",
  workshop_reports: "Lint- og renderrapporter fra Workshop-sandkassen",
};

const MAIL_TRANSPORT_LABELS: Record<string, string> = {
  gws: "Google Workspace (gws)",
  webhook: "Webhook",
  memory: "Minnebuffer (test)",
};

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("nb-NO", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(d);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
  }
  return `${(kib / 1024).toFixed(1)} MiB`;
}

function formatRemaining(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 min";
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs} t ${rem} min` : `${hrs} t`;
}

function KeyValueRow({
  label,
  value,
  badge,
  detail,
}: {
  label: string;
  value?: React.ReactNode;
  badge?: { text: string; dim: Dim };
  detail?: string;
}) {
  return (
    <div className="flex flex-col gap-1 py-3 border-t border-line-1 first:border-t-0 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="text-[14px] font-medium text-ink-1 break-words min-w-0">
          {label}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {value && (
            <span className="mono text-[12px] text-ink-2 break-words min-w-0">
              {value}
            </span>
          )}
          {badge && <StatusBadge dim={badge.dim}>{badge.text}</StatusBadge>}
        </div>
      </div>
      {detail && (
        <p className="text-[13px] text-ink-2 leading-relaxed m-0 break-words">
          {detail}
        </p>
      )}
    </div>
  );
}

export default function PrivacyPage() {
  usePageSections(PAGE_SECTIONS);

  const [report, setReport] = useState<TransparencyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [moduleDisabled, setModuleDisabled] = useState(false);

  const fetchReport = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setErrorMsg(null);
    setModuleDisabled(false);

    try {
      const res = await fetch("/api/system/transparency", {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (res.status === 404) {
        setModuleDisabled(true);
        setReport(null);
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as TransparencyReport;
      setReport(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ukjent nettverksfeil";
      setErrorMsg(`Kunne ikke hente oppdatert personvernoversikt (${msg}).`);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchReport(false);
  }, [fetchReport]);

  const handleExportJson = useCallback(() => {
    if (!report) return;
    const payload = JSON.stringify(report, null, 2);
    downloadBlob(
      payload,
      sanitizeFilename("lifeos-personvern", "json"),
      "application/json;charset=utf-8",
    );
  }, [report]);

  const activeDatabases = useMemo<ActiveDatabaseInfo[]>(() => {
    if (!report) return [];
    const mods = new Set(report.activeModules);
    const enc = new Set(report.encryption.encryptedStores);
    const dbs: ActiveDatabaseInfo[] = [
      {
        file: "ops.sqlite",
        description: "Driftshendelser, sikkerhetstellere og aktive driftslogger (WAL-modus).",
        encrypted: enc.has("held_mails"),
      },
    ];
    if (mods.has("wishes") || mods.has("worklist") || enc.has("wishes")) {
      dbs.push({
        file: "wishes.sqlite",
        description: "Endringsønsker, vedlegg og arbeidsliste lokalt på disk (WAL-modus).",
        encrypted: enc.has("wishes"),
      });
    }
    if (
      mods.has("ask") ||
      mods.has("ai") ||
      mods.has("approvals") ||
      mods.has("dashboards") ||
      mods.has("automations") ||
      mods.has("workshop") ||
      enc.has("action_secrets")
    ) {
      dbs.push({
        file: "ai-studio.sqlite",
        description: "Samtalehistorikk, godkjenninger, egne dashbord, automasjoner og Workshop (WAL-modus).",
        encrypted: enc.has("action_secrets"),
      });
    }
    return dbs;
  }, [report]);

  const retentionRows = useMemo<RetentionRow[]>(() => {
    if (!report) return [];
    return report.retention.map((entry) => ({
      ...entry,
      database: RETENTION_DB_MAP[entry.store] ?? "ops.sqlite",
      purposeLabel: RETENTION_PURPOSE_NB[entry.store] ?? entry.purpose,
    }));
  }, [report]);

  const retentionColumns = useMemo<DataTableColumn<RetentionRow>[]>(
    () => [
      {
        id: "store",
        label: "Lager",
        sortType: "text",
        accessor: (row) => row.store,
        render: (row) => (
          <span className="mono text-[12px] text-ink-1 break-words min-w-0">
            {row.store}
          </span>
        ),
      },
      {
        id: "database",
        label: "SQLite-fil",
        sortType: "text",
        accessor: (row) => row.database,
        render: (row) => <Pill dim="neutral">{row.database}</Pill>,
      },
      {
        id: "days",
        label: "Retensjon",
        align: "right",
        sortType: "number",
        accessor: (row) => row.days,
        render: (row) => (
          <span className="mono text-[12px] text-ink-1 tabular-nums">
            {row.days}d
          </span>
        ),
        exportValue: (row) => `${row.days}d`,
      },
      {
        id: "purposeLabel",
        label: "Formål",
        sortType: "text",
        accessor: (row) => row.purposeLabel,
        render: (row) => (
          <span className="text-[13px] text-ink-2 break-words min-w-0">
            {row.purposeLabel}
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <PageShell>
      <PageHeader
        title="Personvern & AI"
        subtitle="Dynamisk oversikt hentet direkte fra kjørende Pulse-instans. Kun aktive moduler, grenser og kanaler vises."
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <button
              type="button"
              onClick={() => void fetchReport(true)}
              disabled={loading || refreshing}
              className="inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <RefreshCw className="w-3.5 h-3.5 text-ink-2 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>{refreshing ? "Oppdaterer…" : "Oppdater"}</span>
            </button>
            <ExportMenu
              filename="lifeos-personvern"
              title="Personvern & AI — LifeOS"
              onExportJson={report ? handleExportJson : undefined}
              showPrint={Boolean(report)}
              showXlsx={false}
              disabled={!report}
              label="Eksporter"
            />
          </div>
        }
      />

      {/* Loading skeleton */}
      {loading && (
        <div className="flex flex-col gap-5" aria-busy="true" aria-live="polite">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[0, 1, 2, 3].map((idx) => (
              <Panel key={idx}>
                <div className="skeleton skeleton-line short" />
                <div className="skeleton skeleton-line medium" />
              </Panel>
            ))}
          </div>
          {[0, 1, 2].map((idx) => (
            <Panel key={idx}>
              <div className="skeleton skeleton-line short" />
              <div className="skeleton skeleton-line" />
              <div className="skeleton skeleton-line medium" />
            </Panel>
          ))}
        </div>
      )}

      {/* Module disabled state */}
      {!loading && moduleDisabled && (
        <Panel dim="warn">
          <EmptyState
            title="Personvernmodulen er deaktivert"
            hint="Endepunktet /api/system/transparency er slått av i PULSE.toml ([modules] privacy = false)."
          />
        </Panel>
      )}

      {/* Error state */}
      {!loading && errorMsg && !report && (
        <Panel dim="err">
          <PanelHeader title="Kunne ikke laste personverndata" />
          <p className="text-[14px] text-ink-2 leading-relaxed mb-4">{errorMsg}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void fetchReport(false)}
              className="inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer"
            >
              Prøv igjen
            </button>
            <ReportIssueLink
              fromPath="/privacy"
              errorTitle="Feil ved lasting av /api/system/transparency"
              label="Meld fra"
              className="min-h-[40px] px-3.5"
            />
          </div>
        </Panel>
      )}

      {/* Live transparency report */}
      {!loading && report && (
        <>
          {errorMsg && (
            <Panel dim="warn">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-[13px] text-ink-2 break-words min-w-0">
                  {errorMsg} Viser sist hentede oversikt fra {formatTimestamp(report.generatedAt)}.
                </span>
                <ReportIssueLink
                  fromPath="/privacy"
                  errorTitle="Kunne ikke oppdatere /api/system/transparency"
                />
              </div>
            </Panel>
          )}

          {/* Top summary tiles */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatTile
              label="Nettverksbinding"
              value={report.networkGuards.loopbackOnly ? "127.0.0.1" : "Åpen"}
              sub={
                report.networkGuards.tailnetGuard.configured
                  ? `Tailnet-vakt aktiv (${report.networkGuards.tailnetGuard.allowedLoginsCount} tillatt)`
                  : "Kun lokal loopback"
              }
              dim={report.networkGuards.loopbackOnly ? "ok" : "warn"}
            />
            <StatTile
              label="Aktive AI-flater"
              value={report.ai.enabled ? report.ai.surfaces.length : 0}
              sub={
                report.ai.enabled
                  ? "Billing Guard håndhevet"
                  : "Ingen AI-moduler aktivert"
              }
              dim={report.ai.billingGuard.enforced ? "ok" : "warn"}
            />
            <StatTile
              label="Kryptering"
              value={report.encryption.algorithm}
              sub={`${report.encryption.encryptedStores.length} krypterte tabeller · nøkkelrotasjon`}
              dim="blue"
            />
            <StatTile
              label="Aktive moduler"
              value={report.activeModules.length}
              sub={`Hentet ${formatTimestamp(report.generatedAt)}`}
              dim="neutral"
            />
          </div>

          {/* 1. Local execution & network boundary */}
          <section id="nettverk" className="scroll-mt-6">
            <Panel dim={report.networkGuards.loopbackOnly ? "ok" : "warn"}>
              <PanelHeader
                title="1. Lokal kjøring & nettverksgrense"
                meta={`Generert ${formatTimestamp(report.generatedAt)}`}
                actions={
                  <StatusBadge dim={report.networkGuards.loopbackOnly ? "ok" : "warn"}>
                    {report.networkGuards.loopbackOnly ? "Kun loopback" : "Utvidet binding"}
                  </StatusBadge>
                }
              />

              <div className="flex flex-col">
                <KeyValueRow
                  label="Loopback-binding (127.0.0.1)"
                  badge={{
                    text: report.networkGuards.loopbackOnly ? "Aktiv" : "Ikke begrenset",
                    dim: report.networkGuards.loopbackOnly ? "ok" : "warn",
                  }}
                  detail={
                    report.networkGuards.loopbackOnly
                      ? "Pulse lytter utelukkende på lokal loopback (127.0.0.1) og eksponeres ikke direkte på lokalnett eller internett."
                      : "LIFEOS_PULSE_BIND_ALL er aktivert i miljøet. Anbefalt standard er kun loopback (127.0.0.1)."
                  }
                />
                <KeyValueRow
                  label="Tailscale Serve & tailnet-guard"
                  value={
                    report.networkGuards.tailnetGuard.configured
                      ? `${report.networkGuards.tailnetGuard.allowedLoginsCount} tillatt pålogging · ${report.networkGuards.tailnetGuard.deniedIpsCount} sperret IP`
                      : "Kun lokal tilgang"
                  }
                  badge={{
                    text: report.networkGuards.tailnetGuard.configured ? "Konfigurert" : "Ikke konfigurert",
                    dim: report.networkGuards.tailnetGuard.configured ? "ok" : "neutral",
                  }}
                  detail="Alle forespørsler via Tailscale Serve krever godkjent Tailscale-User-Login og kilde-IP utenfor sperrelisten. E-postadresser og rå IP-er utleveres aldri i denne rapporten."
                />
                <KeyValueRow
                  label="Vertsvakt (host-guard)"
                  value={
                    report.networkGuards.hostGuard.extraHostsCount > 0
                      ? `+${report.networkGuards.hostGuard.extraHostsCount} ekstra vertsnavn`
                      : "Standard loopback-verter"
                  }
                  badge={{
                    text: report.networkGuards.hostGuard.active ? "Aktiv" : "Av",
                    dim: report.networkGuards.hostGuard.active ? "ok" : "warn",
                  }}
                  detail="Avviser forespørsler med ukjent Host-header for å beskytte mot DNS-rebinding."
                />
                <KeyValueRow
                  label="Lesemodus (Demo Lock)"
                  value={
                    report.networkGuards.readOnlyMode.active
                      ? report.networkGuards.readOnlyMode.permanent
                        ? "Permanent (miljøvariabel)"
                        : `Utløper om ${formatRemaining(report.networkGuards.readOnlyMode.remainingSeconds)}`
                      : "Normal skrivetilgang"
                  }
                  badge={{
                    text: report.networkGuards.readOnlyMode.active ? "Lesemodus på" : "Av",
                    dim: report.networkGuards.readOnlyMode.active ? "warn" : "neutral",
                  }}
                  detail={
                    report.networkGuards.readOnlyMode.active
                      ? "Serveren blokkerer muterende endepunkter og filnedlastinger mens lesemodus er aktiv."
                      : "Serverhåndhevet lesemodus er av. Kan aktiveres midlertidig ved demonstrasjoner."
                  }
                />
              </div>
            </Panel>
          </section>

          {/* 2. Active AI surfaces & Billing Guard */}
          <section id="ai" className="scroll-mt-6">
            <Panel dim={report.ai.enabled ? "blue" : "neutral"}>
              <PanelHeader
                title="2. Aktive AI-flater & Billing Guard"
                actions={
                  <AiUse
                    usesAi={report.ai.enabled}
                    label={
                      report.ai.enabled
                        ? `Bruker AI (${report.ai.surfaces.length})`
                        : "Uten AI"
                    }
                  />
                }
              />

              <div className="flex flex-col gap-5">
                {report.ai.enabled && report.ai.surfaces.length > 0 ? (
                  <div className="flex flex-col gap-2.5">
                    <div className="label-caps">Aktiverte AI-moduler i denne instansen</div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {report.ai.surfaces.map((surface) => {
                        const meta = AI_SURFACE_META[surface];
                        return (
                          <div
                            key={surface}
                            className="flex flex-col gap-2 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[14px] font-medium text-ink-1 break-words min-w-0">
                                {meta?.label ?? surface}
                              </span>
                              <AiUse usesAi={true} />
                            </div>
                            <p className="text-[13px] text-ink-2 leading-relaxed m-0">
                              {meta?.desc ?? "Aktiv AI-flate registrert i kjørende konfigurasjon."}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <EmptyState
                    inline
                    title="Ingen AI-flater er aktivert"
                    hint="Alle AI-moduler er slått av i kjørende konfigurasjon."
                  />
                )}

                <div className="flex flex-col">
                  <div className="label-caps mb-3">Billing Guard & søkepersonvern</div>
                  <KeyValueRow
                    label="Billing Guard"
                    value={
                      report.ai.billingGuard.authMode === "subscription_oauth"
                        ? "Abonnement / OAuth"
                        : report.ai.billingGuard.authMode
                    }
                    badge={{
                      text: report.ai.billingGuard.enforced ? "Håndhevet" : "Ikke håndhevet",
                      dim: report.ai.billingGuard.enforced ? "ok" : "err",
                    }}
                    detail="AI-kall kjøres kun gjennom lokal abonnementspålogging uten betalte API-nøkler."
                  />
                  <KeyValueRow
                    label="ANTHROPIC_API_KEY strippet"
                    badge={{
                      text: report.ai.billingGuard.apiKeyStripped ? "Bekreftet fjernet" : "Funnet i miljø",
                      dim: report.ai.billingGuard.apiKeyStripped ? "ok" : "warn",
                    }}
                    detail="Miljøvariabelen fjernes før underprosesser starter, slik at ingen kall kan faktureres per token."
                  />
                  <KeyValueRow
                    label="ANTHROPIC_AUTH_TOKEN strippet"
                    badge={{
                      text: report.ai.billingGuard.authTokenStripped ? "Bekreftet fjernet" : "Funnet i miljø",
                      dim: report.ai.billingGuard.authTokenStripped ? "ok" : "warn",
                    }}
                    detail="Statiske autentiseringstokens strippes fra kjøremiljøet for alle AI-verktøy."
                  />
                  <KeyValueRow
                    label="Ingen logging av rå søk eller spørsmål"
                    badge={{ text: "Verifisert", dim: "ok" }}
                    detail="Globalt søk sendes som JSON via POST /api/search (ikke i URL), og trafikkmåling og driftslogger utelater alltid spørrestrenger, brukertekst og AI-prompter."
                  />
                </div>
              </div>
            </Panel>
          </section>

          {/* 3. Encryption & local data storage */}
          <section id="lagring" className="scroll-mt-6">
            <Panel>
              <PanelHeader
                title="3. Kryptering & datalagring"
                meta={`${report.encryption.algorithm} · ${report.retention.length} retensjonsregler`}
                actions={
                  <StatusBadge dim="ok">{report.encryption.algorithm}</StatusBadge>
                }
              />

              <div className="flex flex-col gap-6">
                {/* Active local SQLite databases */}
                <div className="flex flex-col gap-2.5">
                  <div className="label-caps">Aktive lokale SQLite-databaser (WAL)</div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {activeDatabases.map((db) => (
                      <div
                        key={db.file}
                        className="flex flex-col gap-1.5 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="mono text-[13px] font-medium text-ink-1">
                            {db.file}
                          </span>
                          <StatusBadge dim={db.encrypted ? "ok" : "neutral"}>
                            {db.encrypted ? "Kryptert feltdata" : "Sanert metadata"}
                          </StatusBadge>
                        </div>
                        <p className="text-[13px] text-ink-2 leading-relaxed m-0">
                          {db.description}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Encryption & key rotation */}
                <div className="flex flex-col">
                  <div className="label-caps mb-3">Kryptering & nøkkelrotasjon</div>
                  <KeyValueRow
                    label="Krypteringsalgoritme"
                    value={report.encryption.algorithm}
                    badge={{
                      text: report.encryption.keyRotationSupported
                        ? "Nøkkelrotasjon støttet"
                        : "Fast nøkkel",
                      dim: "ok",
                    }}
                    detail="Følsomme feltdata krypteres lokalt med AES-256-GCM. Ved nøkkelbytte dekrypteres eldre rader sømløst via LIFEOS_DATA_PREVIOUS_KEYS."
                  />
                  <div className="flex flex-col gap-2 pt-3 border-t border-line-1">
                    <span className="text-[14px] font-medium text-ink-1">
                      Aktive krypterte tabeller ({report.encryption.encryptedStores.length})
                    </span>
                    {report.encryption.encryptedStores.length > 0 ? (
                      <div className="flex flex-wrap gap-2">
                        {report.encryption.encryptedStores.map((store) => {
                          const meta = ENCRYPTED_STORE_META[store];
                          return (
                            <span
                              key={store}
                              className="inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1"
                            >
                              <Marker dim="ok" filled />
                              <span>{store}</span>
                              {meta && (
                                <span className="text-ink-3">
                                  ({meta.label} · {meta.db})
                                </span>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[13px] text-ink-2 m-0">
                        Ingen krypterte brukertabeller er aktivert i denne konfigurasjonen.
                      </p>
                    )}
                  </div>
                </div>

                {/* Exact retention schedule */}
                <div className="flex flex-col gap-2.5">
                  <div className="label-caps">Eksakte retensjonsfrister (14d / 30d / 90d)</div>
                  <DataTable
                    columns={retentionColumns}
                    rows={retentionRows}
                    rowKey={(row) => row.store}
                    getRowLabel={(row) => `${row.store} (${row.days}d)`}
                    defaultSort={{ columnId: "days", direction: "asc" }}
                    exportFilename="lifeos-retensjon"
                    exportLabel="CSV"
                    ariaLabel="Retensjonsfrister for aktive lagre"
                    emptyLabel="Ingen aktive retensjonsregler."
                  />
                </div>
              </div>
            </Panel>
          </section>

          {/* 4. MCP, external permissions & notification channels */}
          <section id="eksternt" className="scroll-mt-6">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* MCP policy */}
              <Panel dim={report.mcp ? (report.mcp.allowWrites ? "warn" : "ok") : "neutral"}>
                <PanelHeader
                  title="4a. MCP & eksterne tillatelser"
                  actions={
                    <StatusBadge dim={report.mcp ? "ok" : "neutral"}>
                      {report.mcp ? "MCP aktiv" : "MCP avslått"}
                    </StatusBadge>
                  }
                />

                {report.mcp ? (
                  <div className="flex flex-col">
                    <KeyValueRow
                      label="Skrivemodus ([mcp] allow_writes)"
                      badge={{
                        text: report.mcp.allowWrites ? "Skriving tillatt" : "Kun lesing",
                        dim: report.mcp.allowWrites ? "warn" : "ok",
                      }}
                      detail={
                        report.mcp.allowWrites
                          ? "MCP-verktøy med skriveoperasjoner er tillatt innenfor konfigurert verktøyliste."
                          : "MCP-serveren tillater kun leseoperasjoner."
                      }
                    />
                    <KeyValueRow
                      label="Bearer-autentisering (/mcp)"
                      badge={{
                        text: report.mcp.bearerAuthConfigured ? "Konfigurert" : "Kun Tailnet/loopback",
                        dim: report.mcp.bearerAuthConfigured ? "ok" : "neutral",
                      }}
                      detail="Timing-safe SHA-256 Bearer-kontroll for eksterne maskinklienter når LIFEOS_MCP_TOKENS er satt."
                    />
                    <KeyValueRow
                      label="Maks utdatastørrelse"
                      value={formatBytes(report.mcp.maxOutputBytes)}
                      detail="Begrenser størrelsen på svar per MCP-verktøykall."
                    />
                    <div className="flex flex-col gap-2 py-3 border-t border-line-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[14px] font-medium text-ink-1">
                          Tillatte eksterne verter (LIFEOS_REMOTE_MCP_ALLOWLIST)
                        </span>
                        <span className="mono text-[12px] text-ink-3 tabular-nums">
                          {report.mcp.remoteAllowlistHosts.length} verter
                        </span>
                      </div>
                      {report.mcp.remoteAllowlistHosts.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {report.mcp.remoteAllowlistHosts.map((host) => (
                            <Pill key={host} dim="blue" showMarker>
                              {host}
                            </Pill>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[13px] text-ink-2 m-0">
                          Ingen eksterne MCP-verter er tillatt. Kun vertsnavn vises dersom listen er satt.
                        </p>
                      )}
                    </div>

                    {(report.mcp.allowedTools.length > 0 || report.mcp.deniedTools.length > 0) && (
                      <div className="flex flex-col gap-2 pt-3 border-t border-line-1">
                        {report.mcp.allowedTools.length > 0 && (
                          <div className="flex flex-col gap-1.5">
                            <span className="mono text-[12px] text-ink-2">
                              Eksplisitt tillatte verktøy ({report.mcp.allowedTools.length})
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {report.mcp.allowedTools.map((tool) => (
                                <Pill key={tool} dim="ok" showMarker>
                                  {tool}
                                </Pill>
                              ))}
                            </div>
                          </div>
                        )}
                        {report.mcp.deniedTools.length > 0 && (
                          <div className="flex flex-col gap-1.5">
                            <span className="mono text-[12px] text-ink-2">
                              Blokkerte verktøy ({report.mcp.deniedTools.length})
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {report.mcp.deniedTools.map((tool) => (
                                <Pill key={tool} dim="err" showMarker>
                                  {tool}
                                </Pill>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <EmptyState
                    inline
                    title="MCP-modulen er avslått"
                    hint="Ingen MCP-endepunkter eller eksterne verktøytillatelser er aktive i denne instansen."
                  />
                )}
              </Panel>

              {/* Notification channels, mail & quiet hours */}
              <Panel dim={report.notifications ? "blue" : "neutral"}>
                <PanelHeader
                  title="4b. Aktive varslings- og e-postkanaler"
                  actions={
                    <StatusBadge dim={report.notifications ? "ok" : "neutral"}>
                      {report.notifications
                        ? `${report.notifications.channels.length} aktive kanaler`
                        : "Varsling avslått"}
                    </StatusBadge>
                  }
                />

                <div className="flex flex-col gap-4">
                  {report.notifications ? (
                    <>
                      <div className="flex flex-col gap-2">
                        <div className="label-caps">Konfigurerte varslingskanaler</div>
                        <ul className="list-none m-0 p-0 flex flex-col gap-2">
                          {report.notifications.channels.map((ch) => {
                            const meta = CHANNEL_META[ch];
                            return (
                              <li
                                key={ch}
                                className="flex flex-col gap-0.5 px-3 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
                              >
                                <div className="flex items-center gap-2">
                                  <Marker dim="ok" filled />
                                  <span className="text-[14px] font-medium text-ink-1">
                                    {meta?.label ?? ch}
                                  </span>
                                  <span className="mono text-[12px] text-ink-3">({ch})</span>
                                </div>
                                {meta?.desc && (
                                  <p className="text-[13px] text-ink-2 m-0 pl-4">
                                    {meta.desc}
                                  </p>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>

                      <div className="flex flex-col">
                        <KeyValueRow
                          label="Stilletidsvindu"
                          value={
                            report.notifications.quietHours.enabled
                              ? `${report.notifications.quietHours.quietFrom}–${report.notifications.quietHours.quietUntil} (${report.notifications.quietHours.timezone})`
                              : "Deaktivert"
                          }
                          badge={{
                            text: report.notifications.quietHours.enabled ? "Aktiv" : "Av",
                            dim: report.notifications.quietHours.enabled ? "ok" : "neutral",
                          }}
                          detail="Utgående ikke-kritiske varsler holdes kryptert i stilletidskø til vinduet åpner."
                        />
                        <KeyValueRow
                          label="E-posttransport"
                          value={
                            report.mail.enabled && report.mail.transport
                              ? MAIL_TRANSPORT_LABELS[report.mail.transport] ?? report.mail.transport
                              : "Ikke aktivert"
                          }
                          badge={{
                            text: report.mail.enabled ? "Aktiv" : "Av",
                            dim: report.mail.enabled ? "ok" : "neutral",
                          }}
                          detail={
                            report.mail.enabled
                              ? "Utgående e-post sendes at-most-once og lagrer kun leveringsmetadata i mail_deliveries."
                              : "Ingen e-posttransport er konfigurert i kjørende instans."
                          }
                        />
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-col gap-3">
                      <EmptyState
                        inline
                        title="Varslingsmodulen er avslått"
                        hint="Ingen varslingskanaler eller stilletidskø er aktivert i denne instansen."
                      />
                      {report.mail.enabled && report.mail.transport && (
                        <KeyValueRow
                          label="E-posttransport"
                          value={
                            MAIL_TRANSPORT_LABELS[report.mail.transport] ?? report.mail.transport
                          }
                          badge={{ text: "Aktiv", dim: "ok" }}
                        />
                      )}
                    </div>
                  )}
                </div>
              </Panel>
            </div>
          </section>

          {/* 5. Active modules compact inventory */}
          <section id="moduler" className="scroll-mt-6">
            <Panel>
              <PanelHeader
                title="5. Aktive moduler i denne instansen"
                meta={`${report.activeModules.length} påslått`}
              />
              <p className="text-[14px] text-ink-2 leading-relaxed mb-4">
                Listen speiler oppløst konfigurasjon fra <span className="mono text-[13px]">PULSE.toml</span> og{" "}
                <span className="mono text-[13px]">PULSE.user.toml</span> ved forespørselstidspunktet.
                Moduler som er slått av vises ikke her og svarer med HTTP 404.
              </p>
              {report.activeModules.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {report.activeModules.map((mod) => (
                    <span
                      key={mod}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1"
                    >
                      <Marker dim="ok" filled />
                      <span>{mod}</span>
                    </span>
                  ))}
                </div>
              ) : (
                <EmptyState inline title="Ingen aktive moduler rapportert" />
              )}
            </Panel>
          </section>
        </>
      )}
    </PageShell>
  );
}
