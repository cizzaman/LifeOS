"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { RefreshCw, Search, Check, Copy } from "lucide-react";
import {
  PageShell,
  PageHeader,
  StatTile,
  Panel,
  PanelHeader,
  Marker,
  TabBar,
  StatusBadge,
  Pill,
  EmptyState,
  dimStyle,
  type Dim,
  type TabSpec,
  type TechDetailSection,
} from "@/components/ui/chrome";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";

// ── Types ──

type SystemdState =
  | "active"
  | "inactive"
  | "activating"
  | "failed"
  | "not-installed"
  | "unavailable";

interface SystemdUnitStatus {
  unit: string;
  state: SystemdState;
  active: boolean;
  installed: boolean;
}

interface VoiceInboxStatus {
  configured: boolean;
  baseDir: string;
  baseDirExists: boolean;
  dirs: {
    inn: string;
    ut: string;
    blogg: string;
    arkiv: string;
    feil: string;
  };
  counts: {
    inn: number;
    ut: number;
    blogg: number;
    arkiv: number;
    feil: number;
  };
  totalProcessed: number;
  service: SystemdUnitStatus;
  gpuVenvReady: boolean;
  gpuVenvPath: string;
  whisperModel: string;
  whisperBackend: string;
  whisperLanguage: string;
  defaultMode: string;
}

interface RelayApprovalSummary {
  id: string;
  category: string;
  summary: string;
  status: string;
  createdAt: string;
  expiresAt: string;
}

interface RelayThreadSummary {
  threadId: string;
  transport: string;
  messageCount: number;
  updatedAt: string;
  summaryPreview: string;
}

interface RelayStatus {
  configured: boolean;
  transport: string | null;
  guardScope: string | null;
  allowedSendersCount: number;
  workerConfigured: boolean;
  telegramConfigured: boolean;
  voiceReplyEnabled: boolean;
  whisperModel: string | null;
  whisperBackend: string | null;
  service: SystemdUnitStatus;
  pendingApprovalsCount: number;
  totalApprovalsCount: number;
  pendingApprovals: RelayApprovalSummary[];
  threadCount: number;
  recentThreads: RelayThreadSummary[];
}

interface DictationStatus {
  configured: boolean;
  platform: string;
  tapThresholdMs: number;
  prerollMs: number;
  ringBufferSeconds: number;
  whisperModel: string;
  service: SystemdUnitStatus;
  prerollSocketExists: boolean;
  prerollSocketPath: string;
}

interface VoiceStatusResponse {
  updatedAt: string;
  voiceInbox: VoiceInboxStatus;
  relay: RelayStatus;
  dictation: DictationStatus;
}

type VoiceItemKind = "note" | "blog";

interface VoiceInboxItem {
  id: string;
  title: string;
  kind: VoiceItemKind;
  filename: string;
  relPath: string;
  modifiedAt: string;
  sizeBytes: number;
  excerpt: string;
}

interface VoiceInboxItemDetail extends VoiceInboxItem {
  content: string;
}

type VoiceTab = "overview" | "inbox" | "relay" | "dictation";

// ── Constants & Helpers ──

const VOICE_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Voice Inbox Pipeline",
    body: "Monitors ~/Opptak/inn (or configured inboxDir), transcribes audio locally with NB-Whisper on GPU/CPU, generates structured Markdown notes in ut/ and blog packages in blogg/, and archives original audio to arkiv/.",
    mono: "GET /api/voice/status · GET /api/voice/items\n~/.claude/LIFEOS/USER/VOICE_INBOX/config.json",
  },
  {
    heading: "Tex / Relay Bridge",
    body: "Connects Telegram or Linq/iMessage to your local Claude Code DA with TextingGuard approval gating and local NB-Whisper voice-note transcription. Tokens stay strictly in chmod 600 files and are never exposed to the UI.",
    mono: "~/.claude/LIFEOS/USER/RELAY/config.json\ncom.lifeos.relay.service",
  },
  {
    heading: "Desktop Dictation & Preroll",
    body: "Tap-to-monologue (<400ms) and hold-to-submit (>=400ms) voice dictation backed by a continuous PCM ring buffer daemon for zero lost leading syllables.",
    mono: "com.lifeos.dictation-preroll.service\n~/.cache/lifeos-dictation/preroll.sock",
  },
];

function unitDim(unit?: SystemdUnitStatus): Dim {
  if (!unit) return "neutral";
  if (unit.active) return "ok";
  if (unit.state === "failed") return "err";
  if (unit.state === "activating" || unit.state === "inactive") return "warn";
  return "neutral";
}

function unitLabel(unit?: SystemdUnitStatus): string {
  if (!unit) return "Unknown";
  switch (unit.state) {
    case "active":
      return "Active";
    case "activating":
      return "Starting";
    case "inactive":
      return "Inactive";
    case "failed":
      return "Failed";
    case "not-installed":
      return "Not installed";
    case "unavailable":
      return "Unavailable";
  }
}

function formatDate(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("nb-NO", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function CommandBlock({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] p-3 min-w-0">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="label-caps text-ink-2">{label}</span>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[10px] border border-[color:var(--border)] mono text-xs text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer bg-transparent"
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="w-3.5 h-3.5" strokeWidth={1.5} /> : <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="mono text-xs text-ink-1 overflow-x-auto whitespace-pre leading-relaxed m-0">
        <code>{command}</code>
      </pre>
    </div>
  );
}

// ── Main Content (uses useSearchParams inside Suspense) ──

function VoicePageContent() {
  const searchParams = useSearchParams();
  const deepLinkedItem = searchParams.get("item");

  const [activeTab, setActiveTab] = useState<VoiceTab>(deepLinkedItem ? "inbox" : "overview");
  const [status, setStatus] = useState<VoiceStatusResponse | null>(null);
  const [items, setItems] = useState<VoiceInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Voice Inbox filter & preview state
  const [kindFilter, setKindFilter] = useState<"all" | VoiceItemKind>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(deepLinkedItem);
  const [selectedDetail, setSelectedDetail] = useState<VoiceInboxItemDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statusRes, itemsRes] = await Promise.all([
        fetch("/api/voice/status", { cache: "no-store" }),
        fetch("/api/voice/items?limit=100", { cache: "no-store" }),
      ]);
      if (!statusRes.ok) {
        throw new Error(`Voice status API returned HTTP ${statusRes.status}`);
      }
      const statusJson = (await statusRes.json()) as VoiceStatusResponse;
      setStatus(statusJson);

      if (itemsRes.ok) {
        const itemsJson = (await itemsRes.json()) as { items?: VoiceInboxItem[] };
        setItems(Array.isArray(itemsJson.items) ? itemsJson.items : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load voice status");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Sync deep-link query param
  useEffect(() => {
    if (deepLinkedItem) {
      setActiveTab("inbox");
      setSelectedId(deepLinkedItem);
    }
  }, [deepLinkedItem]);

  // Load markdown preview when selectedId changes
  useEffect(() => {
    if (!selectedId) {
      setSelectedDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    fetch(`/api/voice/item?id=${encodeURIComponent(selectedId)}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as { item?: VoiceInboxItemDetail };
        return data.item ?? null;
      })
      .then((item) => {
        if (!cancelled) {
          setSelectedDetail(item);
          setDetailLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSelectedDetail(null);
          setDetailLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.filename.toLowerCase().includes(q) ||
        item.excerpt.toLowerCase().includes(q)
      );
    });
  }, [items, kindFilter, searchQuery]);

  // Auto-select first visible item on Voice Inbox tab when none selected
  useEffect(() => {
    if (activeTab === "inbox" && !selectedId && filteredItems.length > 0) {
      setSelectedId(filteredItems[0].id);
    }
  }, [activeTab, selectedId, filteredItems]);

  const tabs: TabSpec<VoiceTab>[] = [
    { id: "overview", label: "Overview" },
    {
      id: "inbox",
      label: "Voice Inbox",
      hint: status ? String(status.voiceInbox.totalProcessed) : undefined,
    },
    {
      id: "relay",
      label: "Tex & Relay",
      hint: status && status.relay.pendingApprovalsCount > 0
        ? String(status.relay.pendingApprovalsCount)
        : undefined,
    },
    { id: "dictation", label: "Dictation" },
  ];

  const vi = status?.voiceInbox;
  const relay = status?.relay;
  const dict = status?.dictation;

  return (
    <PageShell>
      <PageHeader
        art="voice"
        title="Voice & Relay"
        subtitle="Local audio capture, NB-Whisper transcription, Voice Inbox drafts, Tex messaging relay, and desktop dictation."
        help="Read-only operational console for Voice Inbox (~/Opptak), Tex/Relay mobile bridge, and Desktop Dictation with preroll."
        techTitle="Voice, Relay & Dictation Architecture"
        techEyebrow="Local Audio & Messaging"
        techSections={VOICE_TECH_SECTIONS}
        actions={
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-xs uppercase tracking-[0.06em] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} strokeWidth={1.5} />
            <span>Refresh</span>
          </button>
        }
      />

      {error && (
        <Panel className="flex items-center gap-2.5 text-sm text-ink-1">
          <Marker dim="err" />
          <span>{error}</span>
        </Panel>
      )}

      {/* Top KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile
          label="Processed Items"
          value={vi ? vi.totalProcessed : "—"}
          unit={vi ? `${vi.counts.ut} notes · ${vi.counts.blogg} blog` : undefined}
          dim={vi && vi.totalProcessed > 0 ? "ok" : "neutral"}
          sub={vi ? `${vi.counts.inn} waiting in inbox · ${vi.counts.feil} failed` : "Loading…"}
        />
        <StatTile
          label="Voice Inbox"
          value={vi ? unitLabel(vi.service) : "—"}
          dim={unitDim(vi?.service)}
          sub={vi ? (vi.gpuVenvReady ? "GPU venv ready" : "GPU venv not found") : "Checking unit…"}
        />
        <StatTile
          label="Tex & Relay"
          value={relay ? unitLabel(relay.service) : "—"}
          dim={unitDim(relay?.service)}
          sub={
            relay
              ? `${relay.pendingApprovalsCount} pending approvals · ${relay.threadCount} threads`
              : "Checking relay…"
          }
        />
        <StatTile
          label="Dictation Preroll"
          value={dict ? (dict.prerollSocketExists ? "Socket Ready" : unitLabel(dict.service)) : "—"}
          dim={dict?.prerollSocketExists ? "ok" : unitDim(dict?.service)}
          sub={dict ? `Tap < ${dict.tapThresholdMs}ms · Preroll ${dict.prerollMs}ms` : "Checking dictation…"}
        />
      </div>

      <TabBar tabs={tabs} active={activeTab} onChange={setActiveTab} />

      {/* ── TAB 1: OVERVIEW ── */}
      {activeTab === "overview" && (
        <div className="flex flex-col gap-6 min-w-0">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Voice Inbox Card */}
            <Panel className="flex flex-col gap-3">
              <PanelHeader
                title="Voice Inbox"
                actions={<StatusBadge dim={unitDim(vi?.service)}>{unitLabel(vi?.service)}</StatusBadge>}
                className="mb-0"
              />
              <p className="text-sm text-ink-2 leading-relaxed">
                Drop voice recordings in <code className="mono text-xs">{vi?.dirs.inn ?? "~/Opptak/inn"}</code> to transcribe locally with NB-Whisper and generate Markdown notes or blog drafts.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-line-1 text-xs mono text-ink-2">
                <div className="flex items-center gap-1.5">
                  <Marker dim={vi?.gpuVenvReady ? "ok" : "warn"} />
                  <span>GPU venv: {vi?.gpuVenvReady ? "ready" : "missing"}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Marker dim={vi?.configured ? "ok" : "neutral"} />
                  <span>Config: {vi?.configured ? "custom" : "defaults"}</span>
                </div>
                <div className="col-span-2 text-ink-3 break-all">
                  Model: {vi?.whisperModel ?? "NbAiLab/nb-whisper-medium"}
                </div>
              </div>
            </Panel>

            {/* Tex & Relay Card */}
            <Panel className="flex flex-col gap-3">
              <PanelHeader
                title="Tex & Relay"
                actions={<StatusBadge dim={unitDim(relay?.service)}>{unitLabel(relay?.service)}</StatusBadge>}
                className="mb-0"
              />
              <p className="text-sm text-ink-2 leading-relaxed">
                Text or send voice notes to your local DA over Telegram or Linq/iMessage with TextingGuard approval protection.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-line-1 text-xs mono text-ink-2">
                <div className="flex items-center gap-1.5">
                  <Marker dim={relay?.configured ? "ok" : "neutral"} />
                  <span>Transport: {relay?.transport ?? "unset"}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Marker dim={relay?.guardScope === "strict" ? "ok" : "warn"} />
                  <span>Guard: {relay?.guardScope ?? "strict"}</span>
                </div>
                <div className="col-span-2 text-ink-3">
                  Approvals pending: {relay?.pendingApprovalsCount ?? 0} · Threads: {relay?.threadCount ?? 0}
                </div>
              </div>
            </Panel>

            {/* Desktop Dictation Card */}
            <Panel className="flex flex-col gap-3">
              <PanelHeader
                title="Desktop Dictation"
                actions={
                  <StatusBadge dim={dict?.prerollSocketExists ? "ok" : unitDim(dict?.service)}>
                    {dict?.prerollSocketExists ? "Preroll live" : unitLabel(dict?.service)}
                  </StatusBadge>
                }
                className="mb-0"
              />
              <p className="text-sm text-ink-2 leading-relaxed">
                Zero-cutoff voice dictation with continuous PCM ring buffer, short tap for monologue, and hold-to-send for instant prompt submission.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-line-1 text-xs mono text-ink-2">
                <div className="flex items-center gap-1.5">
                  <Marker dim={dict?.prerollSocketExists ? "ok" : "neutral"} />
                  <span>Socket: {dict?.prerollSocketExists ? "present" : "offline"}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Marker dim="blue" />
                  <span>Ring: {dict?.ringBufferSeconds ?? 2}s</span>
                </div>
                <div className="col-span-2 text-ink-3 break-all">
                  Model: {dict?.whisperModel ?? "NbAiLab/nb-whisper-medium"}
                </div>
              </div>
            </Panel>
          </div>

          {/* Quick CLI Commands */}
          <Panel>
            <PanelHeader
              title="Quick CLI Commands"
              meta="Terminal & systemd"
            />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <CommandBlock
                label="Check full LifeOS status"
                command="cd /path/to/LifeOS && make status"
              />
              <CommandBlock
                label="Voice Inbox health & scan"
                command="bun ~/.claude/LIFEOS/VOICE_INBOX/cli.ts status && bun ~/.claude/LIFEOS/VOICE_INBOX/cli.ts scan"
              />
              <CommandBlock
                label="Tex / Relay check & install"
                command="bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts check"
              />
              <CommandBlock
                label="Desktop Dictation check & setup"
                command="bun ~/.claude/LIFEOS/DICTATION/Dictation.ts check"
              />
            </div>
          </Panel>
        </div>
      )}

      {/* ── TAB 2: VOICE INBOX ── */}
      {activeTab === "inbox" && (
        <div className="flex flex-col gap-5 min-w-0">
          {/* Queue Counts */}
          <Panel>
            <PanelHeader
              title="Queue Folders"
              meta={vi?.baseDir ?? "~/Opptak"}
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  <Pill dim={vi?.gpuVenvReady ? "ok" : "warn"} showMarker>
                    {vi?.gpuVenvReady ? "GPU venv ready" : "GPU venv missing"}
                  </Pill>
                  <StatusBadge dim={unitDim(vi?.service)}>
                    {vi?.service.unit ?? "com.lifeos.voice-inbox.path"}: {unitLabel(vi?.service)}
                  </StatusBadge>
                </div>
              }
            />
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              {(
                [
                  { key: "inn", label: "inn (Inbox)", dim: (vi?.counts.inn ?? 0) > 0 ? "warn" : "neutral" },
                  { key: "ut", label: "ut (Notes)", dim: (vi?.counts.ut ?? 0) > 0 ? "ok" : "neutral" },
                  { key: "blogg", label: "blogg (Drafts)", dim: (vi?.counts.blogg ?? 0) > 0 ? "blue" : "neutral" },
                  { key: "arkiv", label: "arkiv (Archive)", dim: "neutral" },
                  { key: "feil", label: "feil (Failed)", dim: (vi?.counts.feil ?? 0) > 0 ? "err" : "neutral" },
                ] as const
              ).map((bucket) => (
                <div
                  key={bucket.key}
                  className="rounded-[10px] border border-[color:var(--border)] p-3 flex flex-col gap-1.5 min-w-0"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Marker dim={bucket.dim} />
                    <span className="label-caps text-ink-2 break-words min-w-0">{bucket.label}</span>
                  </div>
                  <div className="stat-value text-ink-1">{vi ? vi.counts[bucket.key] : 0}</div>
                  <div className="mono text-xs text-ink-3 break-words min-w-0">
                    {vi?.dirs[bucket.key] ?? `~/Opptak/${bucket.key}`}
                  </div>
                </div>
              ))}
            </div>
          </Panel>

          {/* Search & Filter + Split Preview */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
            {/* List column */}
            <Panel className="lg:col-span-5 p-0 overflow-hidden flex flex-col min-w-0">
              <div className="p-4 border-b border-line-1 flex flex-col gap-3">
                <PanelHeader
                  title="Notes & Blog Drafts"
                  meta={`${filteredItems.length} items`}
                  className="mb-0"
                />
                <div className="relative">
                  <Search className="w-4 h-4 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" strokeWidth={1.5} />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter notes and drafts…"
                    className="w-full pl-9 pr-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent text-sm text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                  />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "all", label: `All (${items.length})` },
                      { id: "note", label: `Notes (${items.filter((i) => i.kind === "note").length})` },
                      { id: "blog", label: `Blog (${items.filter((i) => i.kind === "blog").length})` },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setKindFilter(opt.id)}
                      className="px-2.5 py-1 rounded-[10px] mono text-xs cursor-pointer"
                      style={dimStyle("neutral", kindFilter === opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="divide-y divide-[color:var(--line-1)] max-h-[540px] overflow-y-auto" data-sensitive>
                {filteredItems.length === 0 ? (
                  <EmptyState
                    title="No processed items yet"
                    hint="Place an audio file in ~/Opptak/inn or run Voice Inbox scan to generate Markdown notes and blog drafts."
                    className="py-10 px-4"
                  />
                ) : (
                  filteredItems.map((item) => {
                    const isSelected = selectedId === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedId(item.id)}
                        className={`w-full text-left p-4 transition-colors cursor-pointer bg-transparent border-0 ${
                          isSelected
                            ? "bg-[color:var(--primary-soft)]"
                            : "hover:bg-[color:var(--surface-subtle)]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-sm font-medium text-ink-1 leading-snug break-words">
                            {item.title}
                          </span>
                          <Pill dim={item.kind === "blog" ? "blue" : "ok"} showMarker>
                            {item.kind === "blog" ? "Blog" : "Note"}
                          </Pill>
                        </div>
                        {item.excerpt && (
                          <p className="mt-1.5 text-xs text-ink-2 leading-relaxed line-clamp-2">
                            {item.excerpt}
                          </p>
                        )}
                        <div className="mt-2 mono text-xs text-ink-3 flex flex-wrap items-center gap-2">
                          <span className="break-all">{item.filename}</span>
                          <span>·</span>
                          <span>{formatDate(item.modifiedAt)}</span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </Panel>

            {/* Preview column */}
            <Panel className="lg:col-span-7 min-w-0 flex flex-col">
              {!selectedId ? (
                <EmptyState
                  title="Select a note or blog draft"
                  hint="Click any processed Voice Inbox item on the left to inspect its full Markdown content."
                />
              ) : detailLoading ? (
                <EmptyState title="Loading preview…" />
              ) : !selectedDetail ? (
                <EmptyState
                  title="Preview unavailable"
                  hint="This file could not be loaded from the configured Voice Inbox directories."
                />
              ) : (
                <div className="flex flex-col gap-4 min-w-0" data-sensitive>
                  <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-line-1">
                    <div className="min-w-0">
                      <h2 className="panel-title text-ink-1 break-words">{selectedDetail.title}</h2>
                      <div className="mt-1 mono text-xs text-ink-3 flex flex-wrap items-center gap-2">
                        <span className="break-all">{selectedDetail.relPath}</span>
                        <span>·</span>
                        <span>{formatDate(selectedDetail.modifiedAt)}</span>
                        <span>·</span>
                        <span>{formatBytes(selectedDetail.sizeBytes)}</span>
                      </div>
                    </div>
                    <Pill dim={selectedDetail.kind === "blog" ? "blue" : "ok"} showMarker>
                      {selectedDetail.kind === "blog" ? "Blog Draft" : "Note"}
                    </Pill>
                  </div>
                  <div className="min-w-0 overflow-x-auto">
                    <MarkdownRenderer content={selectedDetail.content} />
                  </div>
                </div>
              )}
            </Panel>
          </div>
        </div>
      )}

      {/* ── TAB 3: TEX & RELAY ── */}
      {activeTab === "relay" && (
        <div className="flex flex-col gap-5 min-w-0">
          <Panel>
            <PanelHeader
              title="Transport & Service Readiness"
              actions={
                <StatusBadge dim={unitDim(relay?.service)}>
                  {relay?.service.unit ?? "com.lifeos.relay.service"}: {unitLabel(relay?.service)}
                </StatusBadge>
              }
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <Marker dim={relay?.configured ? "ok" : "warn"} />
                  <span className="label-caps text-ink-2">Configuration</span>
                </div>
                <div className="text-sm font-medium text-ink-1">
                  {relay?.configured ? `Configured (${relay.transport ?? "unknown"})` : "Not configured yet"}
                </div>
                <div className="mono text-xs text-ink-3">
                  Allowed senders: {relay?.allowedSendersCount ?? 0}
                </div>
              </div>

              <div className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <Marker dim={relay?.telegramConfigured || relay?.workerConfigured ? "ok" : "neutral"} />
                  <span className="label-caps text-ink-2">Transports</span>
                </div>
                <div className="text-sm font-medium text-ink-1">
                  Telegram: {relay?.telegramConfigured ? "ready" : "off"} · Linq: {relay?.workerConfigured ? "ready" : "off"}
                </div>
                <div className="mono text-xs text-ink-3">
                  Voice replies: {relay?.voiceReplyEnabled ? "enabled" : "off"}
                </div>
              </div>

              <div className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <Marker dim={relay?.guardScope === "strict" ? "ok" : "warn"} />
                  <span className="label-caps text-ink-2">TextingGuard</span>
                </div>
                <div className="text-sm font-medium text-ink-1">
                  Scope: {relay?.guardScope ?? "strict"}
                </div>
                <div className="mono text-xs text-ink-3">
                  Blocks destructive & outbound actions until approved
                </div>
              </div>

              <div className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <Marker dim="blue" />
                  <span className="label-caps text-ink-2">Audio Transcription</span>
                </div>
                <div className="text-sm font-medium text-ink-1 break-all">
                  {relay?.whisperModel ?? "NbAiLab/nb-whisper-medium"}
                </div>
                <div className="mono text-xs text-ink-3">
                  Backend: {relay?.whisperBackend ?? "auto"}
                </div>
              </div>
            </div>
          </Panel>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Pending Approvals */}
            <Panel>
              <PanelHeader
                title="Pending Approvals"
                meta={`${relay?.pendingApprovalsCount ?? 0} open`}
              />
              <div data-sensitive>
                {!relay || relay.pendingApprovals.length === 0 ? (
                  <EmptyState
                    title="No pending approvals"
                    hint="When TextingGuard pauses a sensitive action during a mobile Tex session, the approval request appears here."
                    className="py-8"
                  />
                ) : (
                  <div className="flex flex-col gap-3">
                    {relay.pendingApprovals.map((apr) => (
                      <div
                        key={apr.id}
                        className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Pill dim="warn" showMarker>{apr.category}</Pill>
                          <span className="mono text-xs text-ink-3">{formatDate(apr.createdAt)}</span>
                        </div>
                        <p className="text-sm text-ink-1 leading-relaxed">{apr.summary}</p>
                        <div className="mono text-xs text-ink-3">
                          Expires: {formatDate(apr.expiresAt)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Panel>

            {/* Recent Threads */}
            <Panel>
              <PanelHeader
                title="Recent Threads"
                meta={`${relay?.threadCount ?? 0} total`}
              />
              <div data-sensitive>
                {!relay || relay.recentThreads.length === 0 ? (
                  <EmptyState
                    title="No relay threads yet"
                    hint="Start com.lifeos.relay.service and send a Telegram or iMessage prompt to begin a conversation thread."
                    className="py-8"
                  />
                ) : (
                  <div className="flex flex-col gap-3">
                    {relay.recentThreads.map((thread) => (
                      <div
                        key={thread.threadId}
                        className="rounded-[10px] border border-[color:var(--border)] p-3.5 flex flex-col gap-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Pill dim="blue" showMarker>{thread.transport}</Pill>
                            <span className="mono text-xs text-ink-2">{thread.messageCount} msgs</span>
                          </div>
                          <span className="mono text-xs text-ink-3">{formatDate(thread.updatedAt)}</span>
                        </div>
                        {thread.summaryPreview && (
                          <p className="text-sm text-ink-2 leading-relaxed">{thread.summaryPreview}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Panel>
          </div>

          <Panel>
            <PanelHeader title="Tex / Relay Setup" meta="CLI" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <CommandBlock
                label="Initialize Relay config"
                command="bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts init"
              />
              <CommandBlock
                label="Install & start systemd service"
                command="bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts install"
              />
            </div>
          </Panel>
        </div>
      )}

      {/* ── TAB 4: DICTATION ── */}
      {activeTab === "dictation" && (
        <div className="flex flex-col gap-5 min-w-0">
          {/* Tap vs Hold Modes */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            <Panel className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Marker dim="blue" />
                <span className="label-caps text-ink-2">Tap Mode</span>
              </div>
              <div className="panel-title text-ink-1">Monologue (&lt; {dict?.tapThresholdMs ?? 400}ms)</div>
              <p className="text-sm text-ink-2 leading-relaxed">
                Short press toggles continuous dictation on/off. Pastes transcribed text without pressing Enter so you can edit first.
              </p>
            </Panel>

            <Panel className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Marker dim="ok" />
                <span className="label-caps text-ink-2">Hold Mode</span>
              </div>
              <div className="panel-title text-ink-1">Speak & Submit (&ge; {dict?.tapThresholdMs ?? 400}ms)</div>
              <p className="text-sm text-ink-2 leading-relaxed">
                Hold while speaking and release to transcribe, paste, and automatically send Enter to submit the prompt.
              </p>
            </Panel>

            <Panel className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Marker dim="creative" />
                <span className="label-caps text-ink-2">New Session</span>
              </div>
              <div className="panel-title text-ink-1">Preroll ({dict?.prerollMs ?? 350}ms)</div>
              <p className="text-sm text-ink-2 leading-relaxed">
                Starts capturing audio before the new terminal window finishes focusing so the first word is never clipped.
              </p>
            </Panel>

            <Panel className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Marker dim="warn" />
                <span className="label-caps text-ink-2">Cancel</span>
              </div>
              <div className="panel-title text-ink-1">Discard Recording</div>
              <p className="text-sm text-ink-2 leading-relaxed">
                Aborts active capture cleanly from tap, hold, or new-session state without pasting or modifying the clipboard.
              </p>
            </Panel>
          </div>

          {/* Preroll Status */}
          <Panel>
            <PanelHeader
              title="Preroll Ring Buffer & Runtime"
              actions={
                <StatusBadge dim={dict?.prerollSocketExists ? "ok" : unitDim(dict?.service)}>
                  {dict?.prerollSocketExists ? "Socket Connected" : unitLabel(dict?.service)}
                </StatusBadge>
              }
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
              <div className="rounded-[10px] border border-[color:var(--border)] p-3 flex flex-col gap-1">
                <span className="label-caps text-ink-3">Systemd Unit</span>
                <span className="mono text-xs text-ink-1 break-all">
                  {dict?.service.unit ?? "com.lifeos.dictation-preroll.service"}
                </span>
                <span className="text-xs text-ink-2">State: {unitLabel(dict?.service)}</span>
              </div>
              <div className="rounded-[10px] border border-[color:var(--border)] p-3 flex flex-col gap-1">
                <span className="label-caps text-ink-3">Preroll Socket</span>
                <span className="mono text-xs text-ink-1 break-all">
                  {dict?.prerollSocketPath ?? "~/.cache/lifeos-dictation/preroll.sock"}
                </span>
                <span className="text-xs text-ink-2">
                  {dict?.prerollSocketExists ? "Live ring buffer active" : "Direct mic fallback active"}
                </span>
              </div>
              <div className="rounded-[10px] border border-[color:var(--border)] p-3 flex flex-col gap-1">
                <span className="label-caps text-ink-3">Timing</span>
                <span className="mono text-xs text-ink-1">
                  tap={dict?.tapThresholdMs ?? 400}ms · preroll={dict?.prerollMs ?? 350}ms
                </span>
                <span className="text-xs text-ink-2">
                  Ring buffer: {dict?.ringBufferSeconds ?? 2}s (16kHz mono PCM)
                </span>
              </div>
              <div className="rounded-[10px] border border-[color:var(--border)] p-3 flex flex-col gap-1">
                <span className="label-caps text-ink-3">Whisper Model</span>
                <span className="mono text-xs text-ink-1 break-all">
                  {dict?.whisperModel ?? "NbAiLab/nb-whisper-medium"}
                </span>
                <span className="text-xs text-ink-2">Platform: {dict?.platform ?? "linux"}</span>
              </div>
            </div>
          </Panel>

          {/* Setup Commands */}
          <Panel>
            <PanelHeader title="Linux & macOS Setup Commands" meta="Hyprland · PipeWire · Hammerspoon" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <CommandBlock
                label="Linux (Omarchy / Hyprland) setup"
                command={
                  "bun ~/.claude/LIFEOS/DICTATION/Dictation.ts setup\n" +
                  "systemctl --user daemon-reload\n" +
                  "systemctl --user enable --now com.lifeos.dictation-preroll.service"
                }
              />
              <CommandBlock
                label="Linux Hyprland keybindings snippet"
                command="bun ~/.claude/LIFEOS/DICTATION/Dictation.ts hyprland-snippet"
              />
              <CommandBlock
                label="macOS (Wispr Flow + Hammerspoon + Stream Deck)"
                command={
                  "bun ~/.claude/LIFEOS/DICTATION/Dictation.ts check\n" +
                  "bun ~/.claude/LIFEOS/DICTATION/Dictation.ts setup"
                }
              />
              <CommandBlock
                label="Test trigger state machine (dry-run)"
                command="bun ~/.claude/LIFEOS/DICTATION/Dictation.ts trigger tap --dry-run"
              />
            </div>
          </Panel>
        </div>
      )}
    </PageShell>
  );
}

export default function VoicePage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <EmptyState title="Loading Voice & Relay…" />
        </PageShell>
      }
    >
      <VoicePageContent />
    </Suspense>
  );
}
