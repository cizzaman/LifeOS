"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import {
  Bot,
  Check,
  GitPullRequest,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
} from "lucide-react";
import {
  Breadcrumbs,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatusBadge,
  TabBar,
} from "@/components/ui/chrome";
import {
  formatWishDateTime,
  type CodeAgentMode,
  type DeliveryMode,
  type WishAccessRecord,
  type WishPlaceGroup,
  type WishSettings,
} from "@/components/wishes/WishForm";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { cn } from "@/lib/utils";

interface AccessApiResponse {
  settings: WishSettings;
  actors: WishAccessRecord[];
  places: WishPlaceGroup[];
}

function WishesAccessPageInner() {
  const { observerMode, readOnly, isLocked } = useObserverMode();

  const [settings, setSettings] = useState<WishSettings>({
    codeAgentEnabled: false,
    codeAgentMode: "approval",
    deliveryMode: "main",
  });
  const [actors, setActors] = useState<WishAccessRecord[]>([]);
  const [placeGroups, setPlaceGroups] = useState<WishPlaceGroup[]>([]);

  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Actor editor form state
  const [actorIdInput, setActorIdInput] = useState("");
  const [canReportInput, setCanReportInput] = useState(true);
  const [restrictPlaces, setRestrictPlaces] = useState(false);
  const [selectedPlaceKeys, setSelectedPlaceKeys] = useState<string[]>([]);
  const [placeFilter, setPlaceFilter] = useState("");
  const [savingActor, setSavingActor] = useState(false);
  const [confirmRemoveActor, setConfirmRemoveActor] = useState<string | null>(null);

  const loadAccess = useCallback(async () => {
    if (isLocked) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const res = await fetch("/api/wishes/access", { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as
        | (AccessApiResponse & { code?: string; message?: string })
        | null;
      if (res.status === 403) {
        setForbidden(true);
        setError(json?.message ?? "Kun eier/administrator kan endre tilgang og kodeagent-innstillinger.");
        return;
      }
      if (!res.ok || !json) {
        setError(json?.message ?? `Kunne ikke hente innstillinger (HTTP ${res.status}).`);
        return;
      }
      setSettings(json.settings);
      setActors(json.actors ?? []);
      setPlaceGroups(json.places ?? []);
    } catch {
      setError("Nettverksfeil ved henting av tilgangsinnstillinger.");
    } finally {
      setLoading(false);
    }
  }, [isLocked]);

  useEffect(() => {
    void loadAccess();
  }, [loadAccess]);

  const placeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of placeGroups) {
      for (const place of group.places) {
        map.set(place.key, place.label);
      }
    }
    return map;
  }, [placeGroups]);

  const filteredPlaceGroups = useMemo(() => {
    const q = placeFilter.trim().toLowerCase();
    if (!q) return placeGroups;
    return placeGroups
      .map((g) => ({
        ...g,
        places: g.places.filter(
          (p) =>
            p.label.toLowerCase().includes(q) ||
            p.key.toLowerCase().includes(q) ||
            (p.href ?? "").toLowerCase().includes(q) ||
            g.label.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.places.length > 0);
  }, [placeGroups, placeFilter]);

  const patchSettings = async (patch: Partial<WishSettings>, feedback: string) => {
    if (isLocked || savingSettings) return;
    setSavingSettings(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/wishes/access", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: patch }),
      });
      const json = (await res.json().catch(() => null)) as
        | { settings?: WishSettings; actors?: WishAccessRecord[]; message?: string }
        | null;
      if (!res.ok || !json?.settings) {
        setError(json?.message ?? "Kunne ikke lagre kodeagent-innstilling.");
        return;
      }
      setSettings(json.settings);
      if (json.actors) setActors(json.actors);
      setStatusMessage(feedback);
    } catch {
      setError("Nettverksfeil ved lagring av innstilling.");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleEditActor = (record: WishAccessRecord) => {
    setActorIdInput(record.actor);
    setCanReportInput(record.canReport);
    if (record.allowedPlaces === null) {
      setRestrictPlaces(false);
      setSelectedPlaceKeys([]);
    } else {
      setRestrictPlaces(true);
      setSelectedPlaceKeys([...record.allowedPlaces]);
    }
    setStatusMessage(null);
    setError(null);
  };

  const togglePlaceSelection = (key: string) => {
    setSelectedPlaceKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleSaveActor = async (e: FormEvent) => {
    e.preventDefault();
    if (isLocked || savingActor) return;
    const cleanActor = actorIdInput.trim().toLowerCase();
    if (!cleanActor) {
      setError("Oppgi en aktør-ID (f.eks. Tailscale-bruker eller brukernavn).");
      return;
    }

    setSavingActor(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/wishes/access", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actorAccess: {
            actor: cleanActor,
            canReport: canReportInput,
            allowedPlaces: restrictPlaces ? selectedPlaceKeys : null,
          },
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { settings?: WishSettings; actors?: WishAccessRecord[]; message?: string }
        | null;
      if (!res.ok || !json?.actors) {
        setError(json?.message ?? "Kunne ikke lagre aktørtilgang.");
        return;
      }
      setActors(json.actors);
      setActorIdInput("");
      setCanReportInput(true);
      setRestrictPlaces(false);
      setSelectedPlaceKeys([]);
      setStatusMessage(`Tilgangsregel for ${cleanActor} er lagret.`);
    } catch {
      setError("Nettverksfeil ved lagring av aktørtilgang.");
    } finally {
      setSavingActor(false);
    }
  };

  const handleRemoveActor = async () => {
    if (!confirmRemoveActor || isLocked) return;
    const target = confirmRemoveActor;
    setConfirmRemoveActor(null);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/wishes/access", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removeActor: target }),
      });
      const json = (await res.json().catch(() => null)) as
        | { actors?: WishAccessRecord[]; message?: string }
        | null;
      if (!res.ok || !json?.actors) {
        setError(json?.message ?? "Kunne ikke fjerne aktørregel.");
        return;
      }
      setActors(json.actors);
      setStatusMessage(`Tilgangsregel for ${target} er fjernet (standardtilgang gjelder).`);
    } catch {
      setError("Nettverksfeil ved fjerning av aktørregel.");
    }
  };

  return (
    <PageShell>
      <Breadcrumbs
        items={[
          { label: "Endringsønsker", href: "/wishes" },
          { label: "Tilgang & kodeagent" },
        ]}
      />

      <PageHeader
        title="Tilgang & kodeagent"
        subtitle="Styr automatisk kodeagent, oppstartsmodus, leveringsmåte og melderett per aktør."
        actions={
          <button
            type="button"
            disabled={isLocked || loading}
            onClick={() => void loadAccess()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Oppdater</span>
          </button>
        }
      />

      <TabBar
        tabs={[
          { id: "wishes", label: "Ønsker", href: "/wishes" },
          { id: "access", label: "Tilgang & kodeagent", href: "/wishes/access" },
        ]}
        active="access"
      />

      {/* Strict Observer / Read-Only block */}
      {isLocked ? (
        <Panel dim="warn">
          <div className="flex items-start gap-3">
            <Lock className="w-5 h-5 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <div className="flex flex-col gap-1.5 min-w-0">
              <h2 className="panel-title text-ink-1">
                {observerMode
                  ? "Tilgang & kodeagent er sperret i Observer-modus"
                  : "Tilgang & kodeagent er sperret i lesemodus"}
              </h2>
              <p className="m-0 text-[14px] text-ink-2 leading-relaxed">
                Endring av kodeagent-bryter, leveringsmåte og melderett er deaktivert mens{" "}
                {readOnly ? "serverhåndhevet lesemodus" : "Observer-modus"} er aktiv.
              </p>
              <div className="mt-2">
                <Link
                  href="/wishes"
                  className="inline-flex items-center px-3.5 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 no-underline hover:border-[color:var(--primary)]"
                >
                  Tilbake til Endringsønsker
                </Link>
              </div>
            </div>
          </div>
        </Panel>
      ) : forbidden ? (
        <Panel dim="err">
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <div className="flex flex-col gap-1 min-w-0">
              <h2 className="panel-title text-ink-1">Krever eierrettigheter</h2>
              <p className="m-0 text-[14px] text-ink-2 leading-relaxed">
                {error ?? "Du har ikke rettigheter til å administrere tilgang og kodeagent."}
              </p>
            </div>
          </div>
        </Panel>
      ) : loading ? (
        <Panel>
          <div className="flex flex-col gap-3 py-4">
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line medium" />
            <div className="skeleton skeleton-line short" />
          </div>
        </Panel>
      ) : (
        <>
          {statusMessage && (
            <div
              role="status"
              aria-live="polite"
              className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 flex items-center gap-2"
              style={{ borderLeftColor: "var(--ok)", borderLeftWidth: "2px" }}
            >
              <Check className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} strokeWidth={1.5} />
              <span>{statusMessage}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed break-words"
              style={{ borderLeftColor: "var(--err)", borderLeftWidth: "2px" }}
            >
              {error}
            </div>
          )}

          {/* Code-agent global settings */}
          <Panel>
            <PanelHeader
              title="Kodeagent"
              meta="Styrer automatisk behandling via /api/wishes/claim"
              actions={
                <StatusBadge dim={settings.codeAgentEnabled ? "ok" : "neutral"}>
                  {settings.codeAgentEnabled ? "På" : "Av"}
                </StatusBadge>
              }
            />

            <div className="flex flex-col gap-5">
              {/* Global On/Off switch */}
              <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]">
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <Bot className="w-4 h-4 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <span className="text-[14px] font-medium text-ink-1">
                      Global bryter for kodeagent
                    </span>
                    <span className="text-[13px] text-ink-2 leading-relaxed">
                      Når bryteren er av, avviser <code className="mono">POST /api/wishes/claim</code> alle forsøk på å plukke nye ønsker.
                    </span>
                  </div>
                </div>

                <div className="inline-flex items-center gap-2 shrink-0" role="radiogroup" aria-label="Kodeagent på eller av">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={settings.codeAgentEnabled}
                    disabled={savingSettings}
                    onClick={() =>
                      void patchSettings(
                        { codeAgentEnabled: true },
                        "Kodeagenten er slått på.",
                      )
                    }
                    className={cn(
                      "px-4 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      settings.codeAgentEnabled
                        ? "border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)]"
                        : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
                    )}
                  >
                    På
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!settings.codeAgentEnabled}
                    disabled={savingSettings}
                    onClick={() =>
                      void patchSettings(
                        { codeAgentEnabled: false },
                        "Kodeagenten er slått av.",
                      )
                    }
                    className={cn(
                      "px-4 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      !settings.codeAgentEnabled
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
                    )}
                  >
                    Av
                  </button>
                </div>
              </div>

              {/* Startup mode & Delivery mode */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <fieldset className="flex flex-col gap-2.5 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] m-0">
                  <legend className="label-caps text-ink-3 px-1">Oppstartsmodus</legend>
                  {(
                    [
                      {
                        value: "approval" as CodeAgentMode,
                        title: "Krever godkjenning per ønske",
                        desc: "Eier må klikke «Godkjenn for kodeagent» på hvert ønske før agenten kan starte. Redigering nullstiller godkjenning.",
                      },
                      {
                        value: "direct" as CodeAgentMode,
                        title: "Direkte",
                        desc: "Alle nye ønsker er umiddelbart klare for å plukkes av kodeagenten i prioritert arbeidsrekkefølge.",
                      },
                    ] as const
                  ).map((opt) => {
                    const active = settings.codeAgentMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={savingSettings}
                        onClick={() =>
                          void patchSettings(
                            { codeAgentMode: opt.value },
                            `Oppstartsmodus satt til «${opt.title}».`,
                          )
                        }
                        className={cn(
                          "w-full text-left p-3.5 min-h-[44px] rounded-[10px] border flex flex-col gap-1 cursor-pointer",
                          active
                            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                            : "border-[color:var(--border)] bg-transparent hover:border-[color:var(--border-strong)]",
                        )}
                      >
                        <span className="text-[14px] font-medium text-ink-1">{opt.title}</span>
                        <span className="text-[13px] text-ink-2 leading-relaxed">{opt.desc}</span>
                      </button>
                    );
                  })}
                </fieldset>

                <fieldset className="flex flex-col gap-2.5 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] m-0">
                  <legend className="label-caps text-ink-3 px-1">Leveringsmåte</legend>
                  {(
                    [
                      {
                        value: "main" as DeliveryMode,
                        title: "Direkte til main",
                        desc: "Kodeagenten committer og leverer direkte til main og rapporterer tilbake med commit-SHA.",
                      },
                      {
                        value: "pull_request" as DeliveryMode,
                        title: "Pull request",
                        desc: "Kodeagenten oppretter egen branch og åpner en pull request for gjennomgang før sammenslåing.",
                      },
                    ] as const
                  ).map((opt) => {
                    const active = settings.deliveryMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={savingSettings}
                        onClick={() =>
                          void patchSettings(
                            { deliveryMode: opt.value },
                            `Leveringsmåte satt til «${opt.title}».`,
                          )
                        }
                        className={cn(
                          "w-full text-left p-3.5 min-h-[44px] rounded-[10px] border flex flex-col gap-1 cursor-pointer",
                          active
                            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                            : "border-[color:var(--border)] bg-transparent hover:border-[color:var(--border-strong)]",
                        )}
                      >
                        <span className="inline-flex items-center gap-2 text-[14px] font-medium text-ink-1">
                          {opt.value === "pull_request" && (
                            <GitPullRequest className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                          )}
                          <span>{opt.title}</span>
                        </span>
                        <span className="text-[13px] text-ink-2 leading-relaxed">{opt.desc}</span>
                      </button>
                    );
                  })}
                </fieldset>
              </div>
            </div>
          </Panel>

          {/* Per-actor reporting permissions & allowed places */}
          <Panel>
            <PanelHeader
              title="Melderett og tillatte sider per aktør"
              meta={`${actors.length} ${actors.length === 1 ? "regel" : "regler"}`}
            />

            <p className="text-[13px] text-ink-2 leading-relaxed mb-4">
              Aktører uten egen regel kan melde ønsker for alle sider som standard. Legg til en
              regel for å sperre melding eller begrense hvilke sider en aktør kan melde på.
            </p>

            {/* Existing rules list */}
            {actors.length === 0 ? (
              <div className="mb-5">
                <EmptyState
                  inline
                  title="Ingen aktørspesifikke begrensninger"
                  hint="Alle autentiserte Tailscale-aktører har standard melderett på alle sider."
                />
              </div>
            ) : (
              <ul className="flex flex-col gap-2.5 list-none p-0 m-0 mb-5">
                {actors.map((rec) => (
                  <li
                    key={rec.actor}
                    className="flex flex-wrap items-start justify-between gap-3 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]"
                  >
                    <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <UserCheck className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} />
                        <span className="mono text-[13px] font-medium text-ink-1 break-words">
                          {rec.actor}
                        </span>
                        <StatusBadge dim={rec.canReport ? "ok" : "err"}>
                          {rec.canReport ? "Kan melde" : "Sperret"}
                        </StatusBadge>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-ink-2">
                        <span className="mono text-ink-3">Tillatte sider:</span>
                        {rec.allowedPlaces === null ? (
                          <Pill>Alle sider</Pill>
                        ) : rec.allowedPlaces.length === 0 ? (
                          <Pill dim="warn" showMarker>
                            Ingen sider valgt
                          </Pill>
                        ) : (
                          rec.allowedPlaces.map((pk) => (
                            <Pill key={pk}>{placeLabelMap.get(pk) ?? pk}</Pill>
                          ))
                        )}
                      </div>
                      <span className="mono text-[12px] text-ink-3 tabular-nums">
                        Oppdatert {formatWishDateTime(rec.updatedAt)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleEditActor(rec)}
                        className="px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                      >
                        Rediger
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveActor(rec.actor)}
                        aria-label={`Fjern regel for ${rec.actor}`}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                        <span>Fjern</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {/* Add / update actor rule form */}
            <form
              onSubmit={handleSaveActor}
              className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-4"
            >
              <div className="flex items-center gap-2">
                <Plus className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <h3 className="panel-title text-ink-1">Legg til eller oppdater aktørregel</h3>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="access-actor-id" className="label-caps text-ink-2">
                    Aktør-ID (Tailscale-bruker)
                  </label>
                  <input
                    id="access-actor-id"
                    type="text"
                    required
                    value={actorIdInput}
                    onChange={(e) => setActorIdInput(e.target.value)}
                    placeholder="user@example.com"
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                  />
                </div>

                <div className="flex flex-col gap-1.5 min-w-0">
                  <span className="label-caps text-ink-2">Melderett</span>
                  <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Melderett">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={canReportInput}
                      onClick={() => setCanReportInput(true)}
                      className={cn(
                        "px-3.5 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                        canReportInput
                          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                          : "border-[color:var(--border)] bg-transparent text-ink-2",
                      )}
                    >
                      Kan melde
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!canReportInput}
                      onClick={() => setCanReportInput(false)}
                      className={cn(
                        "px-3.5 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                        !canReportInput
                          ? "border-[color:var(--err)] bg-[color:var(--surface-subtle)] text-ink-1"
                          : "border-[color:var(--border)] bg-transparent text-ink-2",
                      )}
                    >
                      Sperret
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-2.5">
                <span className="label-caps text-ink-2">Tillatte sider</span>
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Sidebegrensning">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!restrictPlaces}
                    onClick={() => setRestrictPlaces(false)}
                    className={cn(
                      "px-3.5 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      !restrictPlaces
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-transparent text-ink-2",
                    )}
                  >
                    Alle sider
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={restrictPlaces}
                    onClick={() => setRestrictPlaces(true)}
                    className={cn(
                      "px-3.5 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      restrictPlaces
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-transparent text-ink-2",
                    )}
                  >
                    Kun valgte sider ({selectedPlaceKeys.length})
                  </button>
                </div>

                {restrictPlaces && (
                  <div className="flex flex-col gap-3 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]">
                    <input
                      type="search"
                      value={placeFilter}
                      onChange={(e) => setPlaceFilter(e.target.value)}
                      placeholder="Filtrer sider…"
                      aria-label="Filtrer tillatte sider"
                      className="w-full min-h-[40px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3"
                    />
                    <div className="max-h-64 overflow-y-auto flex flex-col gap-3 pr-1">
                      {filteredPlaceGroups.map((group) => (
                        <div key={group.id} className="flex flex-col gap-1.5">
                          <span className="label-caps text-ink-3">{group.label}</span>
                          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-1.5">
                            {group.places.map((place) => {
                              const checked = selectedPlaceKeys.includes(place.key);
                              return (
                                <label
                                  key={place.key}
                                  className={cn(
                                    "flex items-center gap-2 px-2.5 py-2 min-h-[40px] rounded-[8px] border cursor-pointer text-[13px]",
                                    checked
                                      ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                                      : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2",
                                  )}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => togglePlaceSelection(place.key)}
                                    className="shrink-0"
                                  />
                                  <span className="break-words min-w-0">{place.label}</span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingActor}
                  className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.08em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
                >
                  {savingActor ? "Lagrer…" : "Lagre aktørregel"}
                </button>
              </div>
            </form>
          </Panel>

          <ConfirmDialog
            open={Boolean(confirmRemoveActor)}
            title="Fjerne tilgangsregel?"
            description={
              confirmRemoveActor
                ? `Regelen for «${confirmRemoveActor}» fjernes, slik at standardtilgang gjelder igjen.`
                : ""
            }
            confirmLabel="Fjern regel"
            cancelLabel="Avbryt"
            destructive
            onConfirm={handleRemoveActor}
            onCancel={() => setConfirmRemoveActor(null)}
          />
        </>
      )}
    </PageShell>
  );
}

export default function WishesAccessPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <PageHeader title="Tilgang & kodeagent" subtitle="Laster innstillinger…" />
          <Panel>
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line medium" />
          </Panel>
        </PageShell>
      }
    >
      <WishesAccessPageInner />
    </Suspense>
  );
}
