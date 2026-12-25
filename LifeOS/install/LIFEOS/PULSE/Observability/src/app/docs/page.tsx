"use client";

import { Suspense, useCallback, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { ReportIssueLink } from "@/components/controls";
import type {
  DocsPortalPayload,
  RequestUpdateApiResponse,
} from "@/components/docs/DocsFigures";
import {
  DocsPortalView,
  type PortalTabId,
  type WikiIndexPayload,
} from "@/components/docs/DocsPortalView";
import { Breadcrumbs, EmptyState, Panel } from "@/components/ui/chrome";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import WikiMeta from "@/components/wiki/WikiMeta";
import { useObserverMode } from "@/contexts/ObserverModeContext";

interface PageDetail {
  slug: string;
  title: string;
  category: string;
  content: string;
  wordCount: number;
  lastModified: string;
  backlinks: Array<{ slug: string; title: string; category: string }>;
  wikilinks: string[];
  tags?: string[];
  quality?: number;
  filePath?: string;
  group?: string;
}

const VALID_TABS = new Set<PortalTabId>(["portal", "appendices", "glossary", "wiki"]);

function parseInitialTab(raw: string | null): PortalTabId {
  if (raw && VALID_TABS.has(raw as PortalTabId)) {
    return raw as PortalTabId;
  }
  return "portal";
}

function DocsPageInner() {
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const { observerMode, isLocked } = useObserverMode();

  const docSlug = searchParams.get("doc");
  const initialTab = parseInitialTab(searchParams.get("tab"));
  const isViewingDoc = Boolean(docSlug);

  const [refreshing, setRefreshing] = useState(false);
  const [requestingUpdate, setRequestingUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<RequestUpdateApiResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const observerHeaders = observerMode ? { "X-Lifeos-Observer": "1" } : undefined;

  // Living Documentation Portal payload (GET /api/docs/portal)
  const {
    data: portalData,
    isLoading: portalLoading,
    error: portalError,
    refetch: refetchPortal,
  } = useQuery<DocsPortalPayload>({
    queryKey: ["docs-portal", observerMode ? "observer" : "normal"],
    queryFn: async () => {
      const res = await fetch("/api/docs/portal", {
        cache: "no-store",
        headers: observerHeaders,
      });
      if (!res.ok) {
        throw new Error(`Kunne ikke hente dokumentasjonsportalen (HTTP ${res.status}).`);
      }
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isViewingDoc,
  });

  // Coexisting Wiki index (non-blocking for portal view)
  const { data: wikiIndex } = useQuery<WikiIndexPayload>({
    queryKey: ["wiki-index"],
    queryFn: async () => {
      const res = await fetch("/api/wiki", { cache: "no-store" });
      if (!res.ok) throw new Error("Kunne ikke hente wiki-indeks.");
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isViewingDoc,
  });

  // Raw Markdown document viewer when ?doc=<slug> is present
  const {
    data: docDetail,
    isLoading: docLoading,
    error: docError,
  } = useQuery<PageDetail>({
    queryKey: ["wiki-doc", docSlug],
    queryFn: async () => {
      const res = await fetch(`/api/wiki/doc/${encodeURIComponent(docSlug!)}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`Dokumentet "${docSlug}" ble ikke funnet (HTTP ${res.status}).`);
      }
      return res.json();
    },
    enabled: isViewingDoc,
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      const res = await fetch("/api/docs/refresh", {
        method: "POST",
        headers: observerHeaders,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          typeof json?.message === "string"
            ? json.message
            : `Kunne ikke oppfriske ferskhet (HTTP ${res.status}).`,
        );
      }

      // Merge fresh drift, appendices, liveCounts, updateStatus, and pdfAvailable into query cache
      const key = ["docs-portal", observerMode ? "observer" : "normal"];
      queryClient.setQueryData<DocsPortalPayload>(key, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          generatedAt: typeof json?.refreshedAt === "string" ? json.refreshedAt : prev.generatedAt,
          drift: json?.drift ?? prev.drift,
          appendices: json?.appendices ?? prev.appendices,
          liveCounts: json?.liveCounts ?? prev.liveCounts,
          updateStatus: json?.updateStatus ?? prev.updateStatus,
          pdfAvailable:
            typeof json?.pdfAvailable === "boolean" ? json.pdfAvailable : prev.pdfAvailable,
        };
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Klarte ikke å sjekke ferskhet.");
    } finally {
      setRefreshing(false);
    }
  }, [observerHeaders, observerMode, queryClient]);

  const handleRequestUpdate = useCallback(async () => {
    if (isLocked) return;
    setRequestingUpdate(true);
    setActionError(null);
    try {
      const res = await fetch("/api/docs/request-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          typeof json?.message === "string"
            ? json.message
            : `Kunne ikke bestille oppdatering (HTTP ${res.status}).`,
        );
      }
      setUpdateFeedback(json as RequestUpdateApiResponse);
      await refetchPortal();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Klarte ikke å bestille dokumentasjonsoppdatering.",
      );
    } finally {
      setRequestingUpdate(false);
    }
  }, [isLocked, refetchPortal]);

  // ── Raw Markdown Wiki view (?doc=<slug>) ──
  if (isViewingDoc) {
    if (docLoading) {
      return (
        <Panel className="py-12 text-center">
          <div className="mono text-[13px] text-ink-3">Laster dokument…</div>
        </Panel>
      );
    }

    if (docError || !docDetail) {
      return (
        <Panel className="space-y-4">
          <Breadcrumbs
            items={[
              { label: "Docs", href: "/docs" },
              { label: docSlug ?? "Dokument" },
            ]}
          />
          <EmptyState
            title="Dokumentet ble ikke funnet"
            hint={
              docError instanceof Error
                ? docError.message
                : "Kontroller lenken eller velg et dokument fra sidetreet."
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Link
                  href="/docs"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
                >
                  <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Tilbake til Dokumentasjonsportalen</span>
                </Link>
                <ReportIssueLink
                  fromPath="/docs"
                  errorTitle={`Manglende dokument: ${docSlug ?? ""}`}
                />
              </div>
            }
          />
        </Panel>
      );
    }

    return (
      <div className="space-y-4 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3 px-1">
          <Breadcrumbs
            items={[
              { label: "Docs", href: "/docs" },
              { label: docDetail.title },
            ]}
          />
          <Link
            href="/docs"
            className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-2 hover:text-ink-1 no-underline print-hidden"
          >
            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>Til portalen</span>
          </Link>
        </div>

        <div className="flex items-start rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] overflow-hidden max-md:flex-col">
          <div className="flex-1 min-w-0 p-6 max-sm:p-4 max-w-4xl">
            <MarkdownRenderer content={docDetail.content} />
          </div>
          <WikiMeta
            title={docDetail.title}
            category={docDetail.category}
            tags={docDetail.tags}
            quality={docDetail.quality}
            lastModified={docDetail.lastModified}
            wordCount={docDetail.wordCount}
            backlinks={docDetail.backlinks}
            filePath={docDetail.filePath}
            className="h-auto max-md:w-full max-md:border-l-0 max-md:border-t"
          />
        </div>
      </div>
    );
  }

  // ── Living Documentation Portal view (/docs) ──
  if (portalLoading) {
    return (
      <Panel className="py-12 text-center">
        <div className="mono text-[13px] text-ink-3">Laster dokumentasjonsportal…</div>
      </Panel>
    );
  }

  if (portalError || !portalData) {
    return (
      <Panel>
        <EmptyState
          title="Kunne ikke laste dokumentasjonsportalen"
          hint={
            portalError instanceof Error
              ? portalError.message
              : "Sjekk at Pulse kjører og at docs-modulen er aktivert."
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => void refetchPortal()}
                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
              >
                Prøv igjen
              </button>
              <ReportIssueLink
                fromPath="/docs"
                errorTitle="Dokumentasjonsportalen feilet ved lasting"
              />
            </div>
          }
        />
      </Panel>
    );
  }

  return (
    <DocsPortalView
      portal={portalData}
      wikiIndex={wikiIndex ?? null}
      initialTab={initialTab}
      refreshing={refreshing}
      requestingUpdate={requestingUpdate}
      updateFeedback={updateFeedback}
      actionError={actionError}
      onRefresh={() => void handleRefresh()}
      onRequestUpdate={() => void handleRequestUpdate()}
    />
  );
}

export default function DocsPage() {
  return (
    <Suspense
      fallback={
        <Panel className="py-12 text-center">
          <div className="mono text-[13px] text-ink-3">Laster dokumentasjonsportal…</div>
        </Panel>
      }
    >
      <DocsPageInner />
    </Suspense>
  );
}
