"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Bot,
  Filter,
  ListTodo,
  Lock,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
} from "lucide-react";
import {
  DataTable,
  SearchableSelect,
  type DataTableColumn,
  type SelectOption,
} from "@/components/controls";
import { ExportMenu } from "@/components/ExportMenu";
import { WishFlowChart, type WishFlowWeek } from "@/components/figures/WishFlowChart";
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
  TabBar,
} from "@/components/ui/chrome";
import { WishDetailDrawer } from "@/components/wishes/WishDetailDrawer";
import {
  IMPORTANCE_DIM,
  IMPORTANCE_LABELS,
  KIND_LABELS,
  STATUS_DIM,
  STATUS_LABELS,
  WishForm,
  formatWishDate,
  type DecryptedWish,
  type WishFacets,
  type WishListResponse,
  type WishPlace,
  type WishQueueStatus,
} from "@/components/wishes/WishForm";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import type { ExportColumn } from "@/lib/export";
import { cn } from "@/lib/utils";

interface WishFlowApiResponse {
  visible: boolean;
  minEvents: number;
  totalEvents: number;
  totalOpened: number;
  totalClosed: number;
  medianLeadTimeHours: number | null;
  scale: number;
  weeks: WishFlowWeek[];
}

interface FilterState {
  tema: string;
  meldt: string;
  sok: string;
  lenke: string;
  type: string;
  viktighet: string;
  status: string;
  periode: string;
}

const EMPTY_FILTER: FilterState = {
  tema: "",
  meldt: "",
  sok: "",
  lenke: "",
  type: "",
  viktighet: "",
  status: "",
  periode: "all",
};

const EMPTY_FACETS: WishFacets = {
  tema: [],
  meldt: [],
  type: [],
  viktighet: [],
  status: [],
  periode: [],
};

const IMPORTANCE_ORDER: Record<string, number> = {
  kritisk: 0,
  viktig: 1,
  normal: 2,
  lav: 3,
};

const STATUS_ORDER: Record<string, number> = {
  new: 0,
  needs_answer: 1,
  in_progress: 2,
  done: 3,
  declined: 4,
};

function readFilterFromParams(params: URLSearchParams): FilterState {
  return {
    tema: params.get("tema") ?? "",
    meldt: params.get("meldt") ?? "",
    sok: params.get("sok") ?? "",
    lenke: params.get("lenke") ?? "",
    type: params.get("type") ?? "",
    viktighet: params.get("viktighet") ?? "",
    status: params.get("status") ?? "",
    periode: params.get("periode") || "all",
  };
}

function buildFilterQuery(filter: FilterState): URLSearchParams {
  const qs = new URLSearchParams();
  if (filter.tema) qs.set("tema", filter.tema);
  if (filter.meldt) qs.set("meldt", filter.meldt);
  if (filter.sok.trim()) qs.set("sok", filter.sok.trim());
  if (filter.lenke.trim()) qs.set("lenke", filter.lenke.trim());
  if (filter.type) qs.set("type", filter.type);
  if (filter.viktighet) qs.set("viktighet", filter.viktighet);
  if (filter.status) qs.set("status", filter.status);
  if (filter.periode && filter.periode !== "all") qs.set("periode", filter.periode);
  return qs;
}

function hasActiveFilters(filter: FilterState): boolean {
  return Boolean(
    filter.tema ||
      filter.meldt ||
      filter.sok.trim() ||
      filter.lenke.trim() ||
      filter.type ||
      filter.viktighet ||
      filter.status ||
      (filter.periode && filter.periode !== "all"),
  );
}

function WishesPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { observerMode, readOnly, isLocked } = useObserverMode();

  const initialFra = searchParams.get("fra");
  const initialType = searchParams.get("type");
  const initialTitle = searchParams.get("title");
  const initialNewFlag = searchParams.get("new");
  const urlWishId = searchParams.get("id");

  const hasPrefillIntent = Boolean(initialFra || initialTitle || initialNewFlag === "1");

  const [filter, setFilter] = useState<FilterState>(() => readFilterFromParams(searchParams));
  const [debouncedSok, setDebouncedSok] = useState(filter.sok);
  const [debouncedLenke, setDebouncedLenke] = useState(filter.lenke);

  const [showForm, setShowForm] = useState<boolean>(hasPrefillIntent);

  // Auto-open form when navigating client-side to /wishes?fra=... / ?title=... / ?new=1
  useEffect(() => {
    if (hasPrefillIntent && !isLocked) {
      setShowForm(true);
    }
  }, [hasPrefillIntent, initialFra, initialTitle, initialNewFlag, isLocked]);
  const [places, setPlaces] = useState<WishPlace[]>([]);
  const [queue, setQueue] = useState<WishQueueStatus | null>(null);
  const [flow, setFlow] = useState<WishFlowApiResponse | null>(null);

  const [wishes, setWishes] = useState<DecryptedWish[]>([]);
  const [facets, setFacets] = useState<WishFacets>(EMPTY_FACETS);
  const [totalFiltered, setTotalFiltered] = useState(0);
  const [totalUnfiltered, setTotalUnfiltered] = useState(0);
  const [isManager, setIsManager] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedWish, setSelectedWish] = useState<DecryptedWish | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);

  const formSectionRef = useRef<HTMLDivElement>(null);

  // Sync URL filter edits when browser back/forward changes searchParams
  useEffect(() => {
    const fromUrl = readFilterFromParams(searchParams);
    setFilter((prev) => {
      const same =
        prev.tema === fromUrl.tema &&
        prev.meldt === fromUrl.meldt &&
        prev.sok === fromUrl.sok &&
        prev.lenke === fromUrl.lenke &&
        prev.type === fromUrl.type &&
        prev.viktighet === fromUrl.viktighet &&
        prev.status === fromUrl.status &&
        prev.periode === fromUrl.periode;
      return same ? prev : fromUrl;
    });
  }, [searchParams]);

  // Debounce free-text filter fields (`sok` and `lenke`)
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSok(filter.sok), 180);
    return () => window.clearTimeout(t);
  }, [filter.sok]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedLenke(filter.lenke), 180);
    return () => window.clearTimeout(t);
  }, [filter.lenke]);

  const effectiveFilter = useMemo<FilterState>(
    () => ({
      ...filter,
      sok: debouncedSok,
      lenke: debouncedLenke,
    }),
    [filter, debouncedSok, debouncedLenke],
  );

  // Reflect filter changes into URL (preserving `?id=` and `?fra=` if still open)
  const syncFilterToUrl = useCallback(
    (nextFilter: FilterState, overrideId?: number | null) => {
      const qs = buildFilterQuery(nextFilter);
      const idToKeep =
        overrideId !== undefined ? overrideId : selectedWish?.id ?? (urlWishId ? Number(urlWishId) : null);
      if (idToKeep && Number.isInteger(idToKeep) && idToKeep > 0) {
        qs.set("id", String(idToKeep));
      }
      const queryStr = qs.toString();
      router.replace(queryStr ? `/wishes?${queryStr}` : "/wishes", { scroll: false });
    },
    [router, selectedWish?.id, urlWishId],
  );

  const updateFilter = useCallback(
    <K extends keyof FilterState>(key: K, value: FilterState[K]) => {
      setFilter((prev) => {
        const next = { ...prev, [key]: value };
        if (key !== "sok" && key !== "lenke") {
          syncFilterToUrl(next);
        }
        return next;
      });
    },
    [syncFilterToUrl],
  );

  // Sync debounced text inputs to URL
  const prevTextQueryRef = useRef(`${filter.sok}::${filter.lenke}`);
  useEffect(() => {
    const sig = `${debouncedSok}::${debouncedLenke}`;
    if (sig === prevTextQueryRef.current) return;
    prevTextQueryRef.current = sig;
    syncFilterToUrl({ ...filter, sok: debouncedSok, lenke: debouncedLenke });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSok, debouncedLenke]);

  const resetFilters = () => {
    setFilter(EMPTY_FILTER);
    setDebouncedSok("");
    setDebouncedLenke("");
    syncFilterToUrl(EMPTY_FILTER);
  };

  // Load places, queue status, and 12-week flow stats
  const loadSideData = useCallback(async () => {
    if (isLocked) return;
    try {
      const fraQs = initialFra ? `?fra=${encodeURIComponent(initialFra)}` : "";
      const [placesRes, queueRes, flowRes] = await Promise.all([
        fetch(`/api/wishes/places${fraQs}`, { cache: "no-store" }),
        fetch("/api/wishes/queue", { cache: "no-store" }),
        fetch("/api/wishes/flow", { cache: "no-store" }),
      ]);

      if (placesRes.ok) {
        const pj = (await placesRes.json()) as { places?: WishPlace[] };
        if (Array.isArray(pj.places)) setPlaces(pj.places);
      }
      if (queueRes.ok) {
        const qj = (await queueRes.json()) as WishQueueStatus;
        setQueue(qj);
      }
      if (flowRes.ok) {
        const fj = (await flowRes.json()) as WishFlowApiResponse;
        setFlow(fj);
      }
    } catch {
      // fail-soft on side metadata
    }
  }, [isLocked, initialFra]);

  useEffect(() => {
    void loadSideData();
  }, [loadSideData, refreshToken]);

  // Load filtered wishes & live facet counts
  useEffect(() => {
    if (isLocked) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    const qs = buildFilterQuery(effectiveFilter).toString();
    fetch(qs ? `/api/wishes?${qs}` : "/api/wishes", { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as
          | (WishListResponse & { message?: string })
          | null;
        if (cancelled) return;
        if (!res.ok || !json) {
          setError(json?.message ?? `Kunne ikke hente endringsønsker (HTTP ${res.status}).`);
          return;
        }
        setWishes(json.items ?? []);
        setFacets(json.facets ?? EMPTY_FACETS);
        setTotalFiltered(json.total ?? 0);
        setTotalUnfiltered(json.totalUnfiltered ?? 0);
        setIsManager(Boolean(json.actor?.isManager));
      })
      .catch(() => {
        if (!cancelled) {
          setError("Nettverksfeil ved lasting av endringsønsker.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveFilter, isLocked, refreshToken]);

  // Open drawer automatically when `?id=` is present in URL
  useEffect(() => {
    if (isLocked || !urlWishId) return;
    if (selectedWish && String(selectedWish.id) === urlWishId) return;

    const fromList = wishes.find(
      (w) => String(w.id) === urlWishId || w.publicId.toLowerCase() === urlWishId.toLowerCase(),
    );
    if (fromList) {
      setSelectedWish(fromList);
      return;
    }

    let cancelled = false;
    fetch(`/api/wishes/${encodeURIComponent(urlWishId)}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { wish?: DecryptedWish } | null) => {
        if (!cancelled && json?.wish) {
          setSelectedWish(json.wish);
        }
      })
      .catch(() => {
        // ignore missing id
      });

    return () => {
      cancelled = true;
    };
  }, [urlWishId, wishes, isLocked, selectedWish]);

  const placeLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of places) {
      map.set(p.key, p.label);
    }
    return map;
  }, [places]);

  const openWishDrawer = useCallback(
    (wish: DecryptedWish) => {
      setSelectedWish(wish);
      syncFilterToUrl(filter, wish.id);
    },
    [filter, syncFilterToUrl],
  );

  const closeWishDrawer = useCallback(() => {
    setSelectedWish(null);
    syncFilterToUrl(filter, null);
  }, [filter, syncFilterToUrl]);

  const handleOpenClaimedWish = async (wishId: number) => {
    const local = wishes.find((w) => w.id === wishId);
    if (local) {
      openWishDrawer(local);
      return;
    }
    try {
      const res = await fetch(`/api/wishes/${wishId}`, { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as { wish?: DecryptedWish };
      if (json.wish) openWishDrawer(json.wish);
    } catch {
      // ignore
    }
  };

  const handleWishCreated = (created: DecryptedWish) => {
    setShowForm(false);
    setRefreshToken((n) => n + 1);
    openWishDrawer(created);
  };

  const handleWishUpdated = (updated: DecryptedWish) => {
    setWishes((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
    setSelectedWish(updated);
    setRefreshToken((n) => n + 1);
  };

  const handleWishDeleted = (wishId: number) => {
    setWishes((prev) => prev.filter((w) => w.id !== wishId));
    setSelectedWish(null);
    syncFilterToUrl(filter, null);
    setRefreshToken((n) => n + 1);
  };

  const temaSelectOptions = useMemo<SelectOption[]>(() => {
    const base: SelectOption[] = [{ value: "", label: "Alle sider og grupper" }];
    for (const opt of facets.tema) {
      base.push({
        value: opt.value,
        label: `${opt.label} (${opt.count})`,
        group: opt.group,
      });
    }
    return base;
  }, [facets.tema]);

  const columns = useMemo<DataTableColumn<DecryptedWish>[]>(
    () => [
      {
        id: "publicId",
        label: "ID",
        sortType: "text",
        accessor: (row) => row.publicId,
        render: (row) => (
          <Link
            href={`/wishes?id=${row.id}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openWishDrawer(row);
            }}
            className="mono text-[12px] font-medium text-ink-1 underline underline-offset-4 hover:opacity-80 whitespace-nowrap"
          >
            {row.publicId}
          </Link>
        ),
      },
      {
        id: "title",
        label: "Ønske",
        sortType: "text",
        accessor: (row) => row.title,
        render: (row) => (
          <div className="flex flex-col gap-1 min-w-0 max-w-[440px]">
            <span className="text-[13px] font-medium text-ink-1 break-words leading-snug">
              {row.title}
            </span>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mono text-[12px] text-ink-3">
              <span className="break-words">{row.link}</span>
              {row.attachments.length > 0 && (
                <span className="inline-flex items-center gap-1 text-ink-2 tabular-nums">
                  <Paperclip className="w-3 h-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>{row.attachments.length}</span>
                </span>
              )}
              {row.agentApproved && row.status === "new" && (
                <span className="inline-flex items-center gap-1 text-ink-2">
                  <Marker dim="ok" />
                  <span>Godkjent</span>
                </span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: "placeKey",
        label: "Gjelder",
        sortType: "text",
        accessor: (row) => placeLabelByKey.get(row.placeKey) ?? row.placeKey,
        render: (row) => (
          <span className="text-[13px] text-ink-2 break-words">
            {placeLabelByKey.get(row.placeKey) ?? row.placeKey}
          </span>
        ),
      },
      {
        id: "kind",
        label: "Type",
        sortType: "text",
        accessor: (row) => KIND_LABELS[row.kind],
        render: (row) => <Pill>{KIND_LABELS[row.kind]}</Pill>,
      },
      {
        id: "importance",
        label: "Viktighet",
        sortType: "number",
        sortValue: (row) => IMPORTANCE_ORDER[row.importance] ?? 99,
        accessor: (row) => IMPORTANCE_LABELS[row.importance],
        render: (row) => (
          <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-1 whitespace-nowrap">
            <Marker dim={IMPORTANCE_DIM[row.importance]} />
            <span>{IMPORTANCE_LABELS[row.importance]}</span>
          </span>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "number",
        sortValue: (row) => STATUS_ORDER[row.status] ?? 99,
        accessor: (row) => STATUS_LABELS[row.status],
        render: (row) => (
          <StatusBadge dim={STATUS_DIM[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
        ),
      },
      {
        id: "createdAt",
        label: "Opprettet",
        align: "right",
        sortType: "date",
        accessor: (row) => row.createdAt,
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 tabular-nums whitespace-nowrap">
            {formatWishDate(row.createdAt)}
          </span>
        ),
      },
    ],
    [openWishDrawer, placeLabelByKey],
  );

  const exportColumns = useMemo<ExportColumn<DecryptedWish>[]>(
    () => [
      { key: "publicId", label: "ID" },
      { key: "title", label: "Tittel" },
      { key: "kind", label: "Type", get: (r) => KIND_LABELS[r.kind] },
      { key: "importance", label: "Viktighet", get: (r) => IMPORTANCE_LABELS[r.importance] },
      { key: "status", label: "Status", get: (r) => STATUS_LABELS[r.status] },
      {
        key: "placeKey",
        label: "Gjelder",
        get: (r) => placeLabelByKey.get(r.placeKey) ?? r.placeKey,
      },
      { key: "link", label: "Lenke" },
      { key: "reporter", label: "Meldt av" },
      { key: "attachments", label: "Vedlegg", get: (r) => r.attachments.length },
      { key: "createdAt", label: "Opprettet" },
      { key: "closedAt", label: "Lukket" },
    ],
    [placeLabelByKey],
  );

  const openCount = useMemo(
    () =>
      wishes.filter(
        (w) => w.status === "new" || w.status === "needs_answer" || w.status === "in_progress",
      ).length,
    [wishes],
  );

  const handleToggleNewForm = () => {
    if (isLocked) return;
    setShowForm((prev) => {
      const next = !prev;
      if (next) {
        window.requestAnimationFrame(() => {
          formSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
      return next;
    });
  };

  return (
    <PageShell>
      <PageHeader
        title="Endringsønsker"
        subtitle="Meld feil, forbedringer og nye funksjoner med kryptert lagring, skjermbilder og valgfri kodeagent-kø."
        actions={
          <>
            {!isLocked && (
              <ExportMenu
                filename="endringsonsker"
                title="Endringsønsker"
                filters={{ ...effectiveFilter }}
                columns={exportColumns}
                rows={wishes}
                disabled={wishes.length === 0}
              />
            )}
            <button
              type="button"
              disabled={isLocked}
              onClick={() => setRefreshToken((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>Oppdater</span>
            </button>
            {!isLocked && (
              <button
                type="button"
                data-shortcut-new=""
                onClick={handleToggleNewForm}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.08em] hover:bg-[color:var(--primary-hover)] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>{showForm ? "Skjul skjema" : "Nytt ønske"}</span>
              </button>
            )}
          </>
        }
      />

      <TabBar
        tabs={[
          { id: "wishes", label: "Ønsker", href: "/wishes", badge: isLocked ? undefined : totalUnfiltered },
          { id: "access", label: "Tilgang & kodeagent", href: "/wishes/access" },
        ]}
        active="wishes"
        right={
          <Link
            href="/worklist"
            className="inline-flex items-center gap-1.5 mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:text-ink-1 no-underline"
          >
            <ListTodo className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Arbeidsliste</span>
          </Link>
        }
      />

      {/* Strict Observer / Read-Only mode guard (F-092) */}
      {isLocked ? (
        <Panel dim="warn">
          <div className="flex items-start gap-3">
            <Lock className="w-5 h-5 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <div className="flex flex-col gap-1.5 min-w-0">
              <h2 className="panel-title text-ink-1">
                {observerMode
                  ? "Endringsønsker er skjult i Observer-modus"
                  : "Endringsønsker er sperret i lesemodus"}
              </h2>
              <p className="m-0 text-[14px] text-ink-2 leading-relaxed">
                Av hensyn til personvern og integritet er både visning av krypterte endringsønsker,
                vedleggsnedlasting og alle skrivehandlinger deaktivert mens{" "}
                {observerMode ? "Observer-modus" : "serverhåndhevet lesemodus"} er aktiv.
              </p>
            </div>
          </div>
        </Panel>
      ) : (
        <>
          {/* Live code-agent queue status strip (F-096) */}
          {queue && (
            <Panel className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 min-w-0">
                  <div className="inline-flex items-center gap-2">
                    <Bot className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span className="label-caps text-ink-3">Kodeagent</span>
                    <StatusBadge dim={queue.enabled ? "ok" : "neutral"}>
                      {queue.enabled ? "På" : "Av"}
                    </StatusBadge>
                  </div>

                  <div className="inline-flex items-center gap-2 mono text-[12px] text-ink-2">
                    <span>Klare:</span>
                    <span className="text-ink-1 font-medium tabular-nums">{queue.readyCount}</span>
                  </div>

                  {queue.mode === "approval" && (
                    <div className="inline-flex items-center gap-2 mono text-[12px] text-ink-2">
                      <span>Venter godkjenning:</span>
                      <span className="text-ink-1 font-medium tabular-nums">
                        {queue.waitingApprovalCount}
                      </span>
                    </div>
                  )}

                  <div className="inline-flex items-center gap-2 mono text-[12px] text-ink-2">
                    <span>Under arbeid:</span>
                    {queue.activeClaims.length === 0 ? (
                      <span className="text-ink-1 tabular-nums">0</span>
                    ) : (
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        {queue.activeClaims.map((claim) => (
                          <button
                            key={claim.id}
                            type="button"
                            onClick={() => void handleOpenClaimedWish(claim.id)}
                            className="px-2 py-0.5 rounded-[6px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                          >
                            {claim.publicId}
                          </button>
                        ))}
                      </span>
                    )}
                  </div>

                  <div className="inline-flex items-center gap-2 mono text-[12px] text-ink-2">
                    <span>Levering:</span>
                    <span className="text-ink-1">
                      {queue.deliveryMode === "pull_request" ? "Pull request" : "Direkte til main"}
                    </span>
                  </div>

                  {queue.stoppedCount > 0 && (
                    <Pill dim="warn" showMarker>
                      {queue.stoppedCount} stoppet
                    </Pill>
                  )}
                </div>

                <Link
                  href="/wishes/access"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline shrink-0"
                >
                  <Settings className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>Tilgang & kodeagent</span>
                </Link>
              </div>
            </Panel>
          )}

          {/* New Wish Form (auto-opened on ?fra= / ?title= / ?new=1 or button click / `n`) */}
          {showForm && (
            <div ref={formSectionRef}>
              <WishForm
                key={`${initialFra ?? ""}|${initialType ?? ""}|${initialTitle ?? ""}`}
                places={places}
                initialFra={initialFra}
                initialType={initialType}
                initialTitle={initialTitle}
                pauseDocumentPaste={Boolean(selectedWish)}
                onCreated={handleWishCreated}
                onCancel={() => setShowForm(false)}
              />
            </div>
          )}

          {/* Summary KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatTile
              label="I utvalget"
              value={totalFiltered}
              sub={`av ${totalUnfiltered} totalt`}
            />
            <StatTile
              label="Åpne i utvalget"
              value={openCount}
              dim="blue"
              sub="Ny, trenger svar, under arbeid"
            />
            <StatTile
              label="Klare for agent"
              value={queue ? queue.readyCount : 0}
              dim={queue?.enabled ? "ok" : "neutral"}
              sub={queue?.enabled ? "Kodeagent aktiv" : "Kodeagent avslått"}
            />
            <StatTile
              label="Aktivt under arbeid"
              value={queue ? queue.inProgressCount : 0}
              dim="rhythms"
              sub={
                queue && queue.pullRequestCount > 0
                  ? `${queue.pullRequestCount} venter på PR`
                  : "Pågående oppdrag"
              }
            />
          </div>

          {/* 12-week Flow Chart (F-094 — automatically hidden when < 10 events) */}
          {flow && flow.totalEvents >= flow.minEvents && (
            <Panel>
              <WishFlowChart
                weeks={flow.weeks}
                totalEvents={flow.totalEvents}
                medianLeadTimeHours={flow.medianLeadTimeHours}
                minEvents={flow.minEvents}
                scale={flow.scale}
              />
            </Panel>
          )}

          {/* Utvalg filter bar with live backend facet counts (F-093) */}
          <Panel>
            <PanelHeader
              title="Utvalg"
              meta={`${totalFiltered} av ${totalUnfiltered}`}
              actions={
                hasActiveFilters(filter) ? (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span>Nullstill utvalg</span>
                  </button>
                ) : undefined
              }
            />

            <div className="flex flex-col gap-4">
              {/* Quick status chips with live facet counts */}
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filtrer etter status">
                <button
                  type="button"
                  onClick={() => updateFilter("status", "")}
                  className={cn(
                    "px-3 py-1.5 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                    filter.status === ""
                      ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                      : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--border-strong)] hover:text-ink-1",
                  )}
                >
                  Alle ({totalUnfiltered})
                </button>
                {facets.status.map((opt) => {
                  const active = filter.status === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => updateFilter("status", active ? "" : opt.value)}
                      className={cn(
                        "px-3 py-1.5 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer tabular-nums",
                        active
                          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                          : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--border-strong)] hover:text-ink-1",
                      )}
                    >
                      {opt.label} ({opt.count})
                    </button>
                  );
                })}
              </div>

              {/* Filter controls grid (single-column < 760px) */}
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
                {/* Search (`/` shortcut via data-page-search) */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="wishes-filter-sok" className="label-caps text-ink-3">
                    Søk (/)
                  </label>
                  <div className="relative flex items-center">
                    <Search
                      className="w-3.5 h-3.5 text-ink-3 absolute left-3 pointer-events-none"
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    <input
                      id="wishes-filter-sok"
                      data-page-search=""
                      type="search"
                      value={filter.sok}
                      onChange={(e) => updateFilter("sok", e.target.value)}
                      placeholder="Søk i ID, tittel, beskrivelse…"
                      className="w-full min-h-[40px] pl-9 pr-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                    />
                  </div>
                </div>

                {/* Tema / Gjelder facet */}
                <SearchableSelect
                  id="wishes-filter-tema"
                  label="Tema / Gjelder"
                  options={temaSelectOptions}
                  value={filter.tema}
                  onChange={(val) => updateFilter("tema", val)}
                  placeholder="Alle sider og grupper"
                  searchPlaceholder="Filtrer tema…"
                />

                {/* Type facet */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="wishes-filter-type" className="label-caps text-ink-3">
                    Type
                  </label>
                  <select
                    id="wishes-filter-type"
                    value={filter.type}
                    onChange={(e) => updateFilter("type", e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                  >
                    <option value="">Alle typer</option>
                    {facets.type.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.count})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Viktighet facet */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="wishes-filter-viktighet" className="label-caps text-ink-3">
                    Viktighet
                  </label>
                  <select
                    id="wishes-filter-viktighet"
                    value={filter.viktighet}
                    onChange={(e) => updateFilter("viktighet", e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                  >
                    <option value="">Alle viktigheter</option>
                    {facets.viktighet.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.count})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Periode facet */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="wishes-filter-periode" className="label-caps text-ink-3">
                    Periode
                  </label>
                  <select
                    id="wishes-filter-periode"
                    value={filter.periode}
                    onChange={(e) => updateFilter("periode", e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                  >
                    {facets.periode.length > 0 ? (
                      facets.periode.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label} ({opt.count})
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="all">Alle perioder</option>
                        <option value="7d">Siste 7 dager</option>
                        <option value="30d">Siste 30 dager</option>
                        <option value="90d">Siste 90 dager</option>
                      </>
                    )}
                  </select>
                </div>

                {/* Lenke substring filter */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="wishes-filter-lenke" className="label-caps text-ink-3">
                    Lenke inneholder
                  </label>
                  <input
                    id="wishes-filter-lenke"
                    type="text"
                    value={filter.lenke}
                    onChange={(e) => updateFilter("lenke", e.target.value)}
                    placeholder="/telos, /work…"
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                  />
                </div>

                {/* Meldt av facet (shown when multiple reporters or active) */}
                {(facets.meldt.length > 1 || filter.meldt) && (
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="wishes-filter-meldt" className="label-caps text-ink-3">
                      Meldt av
                    </label>
                    <select
                      id="wishes-filter-meldt"
                      value={filter.meldt}
                      onChange={(e) => updateFilter("meldt", e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                    >
                      <option value="">Alle meldere</option>
                      {facets.meldt.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label} ({opt.count})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            </div>
          </Panel>

          {/* Error state */}
          {error && (
            <Panel dim="err">
              <p className="m-0 text-[14px] text-ink-1 leading-relaxed">{error}</p>
            </Panel>
          )}

          {/* Wishes DataTable in canonical work order */}
          <Panel>
            <PanelHeader
              title="Ønsker i arbeidsrekkefølge"
              meta="Åpne etter viktighet og alder · lukkede nederst"
              actions={
                <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-3">
                  <Filter className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>j/k naviger · Enter åpne · n nytt</span>
                </span>
              }
            />

            {loading && wishes.length === 0 ? (
              <div className="flex flex-col gap-3 py-6">
                <div className="skeleton skeleton-line" />
                <div className="skeleton skeleton-line medium" />
                <div className="skeleton skeleton-line short" />
              </div>
            ) : wishes.length === 0 ? (
              <EmptyState
                title={
                  hasActiveFilters(filter)
                    ? "Ingen ønsker matcher utvalget"
                    : "Ingen endringsønsker registrert ennå"
                }
                hint={
                  hasActiveFilters(filter)
                    ? "Juster eller nullstill filtrene for å se flere ønsker."
                    : "Bruk «Nytt ønske» (eller tasten n) for å melde en feil, forbedring eller ny funksjon."
                }
                action={
                  hasActiveFilters(filter) ? (
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                    >
                      Nullstill utvalg
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowForm(true)}
                      className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer"
                    >
                      Opprett første ønske
                    </button>
                  )
                }
              />
            ) : (
              <DataTable
                columns={columns}
                rows={wishes}
                rowKey={(row) => String(row.id)}
                getRowLabel={(row) => `${row.publicId}: ${row.title}`}
                onRowClick={openWishDrawer}
                defaultSort={null}
                ariaLabel="Endringsønsker i arbeidsrekkefølge"
              />
            )}
          </Panel>

          {/* Detail Slide-Over Drawer */}
          <WishDetailDrawer
            wish={selectedWish}
            places={places}
            isManager={isManager}
            onClose={closeWishDrawer}
            onUpdated={handleWishUpdated}
            onDeleted={handleWishDeleted}
          />
        </>
      )}
    </PageShell>
  );
}

export default function WishesPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <PageHeader title="Endringsønsker" subtitle="Laster endringsønsker…" />
          <Panel>
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line medium" />
          </Panel>
        </PageShell>
      }
    >
      <WishesPageInner />
    </Suspense>
  );
}
