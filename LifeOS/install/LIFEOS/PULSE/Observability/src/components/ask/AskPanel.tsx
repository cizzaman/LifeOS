"use client";

/**
 * Global AI Ask Panel (`Ctrl/⌘+J`, `Ctrl/⌘+Shift+J`, `a` on row; F-078 - F-085).
 *
 * Two-layer rule-first workflow:
 *   1. Deterministic rules (`POST /api/ask/rules`) — instant, 0 LLM calls, `<AiUse usesAi={false} />`.
 *   2. Explicit AI escalation (`POST /api/ask/stream`, SSE) — `<AiUse usesAi={true} />`,
 *      mode switch (`Rask`/`Grundig`), collapsible live step list, stop + `pagehide` keepalive,
 *      `holdBack()` marker buffering, verified `[[L1]]` local links, `[n]` evidence modal
 *      (`GET /api/ai/runs/:runId/refs/:n`), number-check status, ActionCard confirm/reject,
 *      and thumbs up/down feedback.
 *
 * Empty state displays the 5 most recent conversations (search, load, rename, delete) and
 * saved prompt templates (`/api/ai/prompts`). Degrades gracefully in Observer / Read-only mode
 * or when `[modules].ai === false`.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import {
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Edit3,
  MessageSquare,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AiUse } from "@/components/controls/AiMark";
import { TechDetailsModal } from "@/components/ui/tooltip-modal";
import {
  ASK_OPEN_EVENT,
  ShellDialogChannel,
  openPalette,
  openShortcutsModal,
  toggleSidebar,
} from "@/lib/palette/events";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import {
  createMarkerStreamBuffer,
  parseAnswerPieces,
  parseSseBuffer,
  type AskLinkEntry,
  type AskRefEntry,
} from "@/lib/ask/stream-kit";
import { detectIsMac, formatModKey, type SelectedRowSnapshot } from "@/lib/shortcuts";
import { useAskContext } from "@/contexts/AskContext";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { setTheme, toggleMotion, type Theme } from "@/lib/theme";

type AskMode = "fast" | "deep";

interface AskStepItem {
  label: string;
  status?: string;
  detail?: string;
}

interface AskActionCardData {
  approvalId: string;
  actionId: string;
  title: string;
  summary: string;
  confirm?: boolean;
  status: string;
  expiresAt?: string;
  resolved?: "approved" | "rejected";
  resultMessage?: string;
}

interface AskNumberCheck {
  verified: boolean;
  checkedCount: number;
  unverifiedNumbers?: string[];
  warnings?: string[];
}

interface AskTurnItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  usesAi: boolean;
  mode?: AskMode;
  runId?: string;
  messageId?: string;
  links?: Record<string, AskLinkEntry>;
  refs?: AskRefEntry[];
  steps?: AskStepItem[];
  actionCard?: AskActionCardData | null;
  numberCheck?: AskNumberCheck | null;
  canEscalateToAi?: boolean;
  sourceQuestion?: string;
  feedback?: "up" | "down" | null;
  streaming?: boolean;
  error?: string | null;
}

interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  messageCount?: number;
}

interface PromptTemplate {
  id: string;
  title: string;
  prompt: string;
  mode: AskMode;
  pinned?: boolean;
}

interface AskStatusPayload {
  askEnabled?: boolean;
  aiEnabled?: boolean;
  providerAvailable?: boolean;
  readOnly?: boolean;
  activeRunId?: string | null;
  quota?: {
    level: "none" | "warn80" | "crit95";
    message: string | null;
    maxPct: number | null;
  } | null;
}

interface RefModalState {
  open: boolean;
  loading: boolean;
  refId: number;
  title: string;
  href?: string | null;
  sourcePath?: string | null;
  excerpt: string;
  error?: string | null;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const mins = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
  if (mins < 2) return "nå";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}t`;
  return `${Math.floor(hrs / 24)}d`;
}

export default function AskPanel() {
  const router = useRouter();
  const isEnabled = useEnabledModules();
  const { observerMode, readOnly } = useObserverMode();
  const { getContextSnapshot } = useAskContext();

  const [open, setOpen] = useState(false);
  const [isMac, setIsMac] = useState(true);
  const [input, setInput] = useState("");
  const [mode, setMode] = useState<AskMode>("fast");
  const [attachContext, setAttachContext] = useState(false);
  const [contextRow, setContextRow] = useState<SelectedRowSnapshot | null>(null);
  const [contextPath, setContextPath] = useState<string>("/");
  const [contextTab, setContextTab] = useState<string | null>(null);

  const [status, setStatus] = useState<AskStatusPayload | null>(null);
  const [turns, setTurns] = useState<AskTurnItem[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [busyRules, setBusyRules] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [conflictRunId, setConflictRunId] = useState<string | null>(null);
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const [quotaBanner, setQuotaBanner] = useState<{
    level: "warn80" | "crit95";
    message: string;
  } | null>(null);

  // Conversations & prompt templates (empty state)
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [convSearch, setConvSearch] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [prompts, setPrompts] = useState<PromptTemplate[]>([]);
  const [showNewPrompt, setShowNewPrompt] = useState(false);
  const [newPromptTitle, setNewPromptTitle] = useState("");
  const [newPromptText, setNewPromptText] = useState("");

  // Source evidence [n] modal
  const [refModal, setRefModal] = useState<RefModalState | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const conversationIdRef = useRef<string | null>(null);

  activeRunIdRef.current = activeRunId;
  conversationIdRef.current = conversationId;

  useEffect(() => {
    setIsMac(detectIsMac());
  }, []);

  const askModuleEnabled = isEnabled({ module: "ask" });
  const aiModuleEnabled = isEnabled({ module: "ai" });
  const aiAllowed =
    askModuleEnabled &&
    aiModuleEnabled &&
    !observerMode &&
    !readOnly &&
    status?.aiEnabled !== false &&
    status?.providerAvailable !== false;

  const canMutate = !observerMode && !readOnly;

  const updateInput = useCallback((value: string) => {
    setInput(value);
    ShellDialogChannel.setDraftQuery("ask", value);
  }, []);

  const loadEmptyStateData = useCallback(
    async (searchTerm = "") => {
      try {
        const qs = new URLSearchParams({ limit: "5" });
        if (searchTerm.trim()) qs.set("search", searchTerm.trim());
        const [convRes, promptRes] = await Promise.all([
          fetch(`/api/ask/conversations?${qs.toString()}`, { cache: "no-store" }).catch(() => null),
          fetch("/api/ai/prompts", { cache: "no-store" }).catch(() => null),
        ]);
        if (convRes?.ok) {
          const data = await convRes.json();
          if (Array.isArray(data?.conversations)) {
            setConversations(data.conversations.slice(0, 5));
          }
        }
        if (promptRes?.ok) {
          const data = await promptRes.json();
          if (Array.isArray(data?.prompts)) {
            setPrompts(data.prompts);
          }
        }
      } catch {
        /* fail soft */
      }
    },
    [],
  );

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/ask/status", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as AskStatusPayload;
      setStatus(data);
      if (data.quota && (data.quota.level === "warn80" || data.quota.level === "crit95") && data.quota.message) {
        setQuotaBanner({ level: data.quota.level, message: data.quota.message });
      } else {
        setQuotaBanner(null);
      }
    } catch {
      /* fail soft */
    }
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
    ShellDialogChannel.close("ask");
  }, []);

  // Subscribe to ShellDialogChannel (mutual exclusion + query transfer + context capture)
  useEffect(() => {
    const applyOpen = (detail: {
      transferQuery?: string;
      withContext?: boolean;
      rowContext?: SelectedRowSnapshot | null;
      initialPrompt?: string;
    }) => {
      const snap = getContextSnapshot();
      setContextPath(snap.path);
      setContextTab(snap.tab);
      const nextRow = detail.rowContext ?? snap.selectedRow ?? null;
      setContextRow(nextRow);
      setAttachContext(Boolean(detail.withContext || detail.rowContext));

      if (detail.initialPrompt !== undefined) {
        updateInput(detail.initialPrompt);
      } else if (detail.transferQuery !== undefined) {
        updateInput(detail.transferQuery);
      }

      setConflictRunId(null);
      setOpen(true);
    };

    const unsub = ShellDialogChannel.subscribe((detail) => {
      if (detail.active === "ask") {
        applyOpen(detail);
      } else {
        setOpen(false);
      }
    });

    const onLegacy = (e: Event) => {
      const d = (e as CustomEvent).detail as
        | {
            transferQuery?: string;
            withContext?: boolean;
            rowContext?: SelectedRowSnapshot | null;
            initialPrompt?: string;
          }
        | undefined;
      if (ShellDialogChannel.getActive() !== "ask") {
        ShellDialogChannel.openAsk(d);
      }
    };
    window.addEventListener(ASK_OPEN_EVENT, onLegacy);

    return () => {
      unsub();
      window.removeEventListener(ASK_OPEN_EVENT, onLegacy);
    };
  }, [getContextSnapshot, updateInput]);

  // Fetch status, recent conversations & prompt templates on open
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    void loadStatus();
    void loadEmptyStateData(convSearch);
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 20);
    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, loadStatus, loadEmptyStateData, convSearch]);

  // Keepalive stop on pagehide if an AI run is still active (F-079)
  useEffect(() => {
    const onPageHide = () => {
      const runId = activeRunIdRef.current;
      if (!runId) return;
      try {
        void fetch("/api/ask/stop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId,
            conversationId: conversationIdRef.current,
          }),
          keepalive: true,
        });
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  // Scroll thread to bottom on new turns / stream tokens
  useEffect(() => {
    if (!open || turns.length === 0) return;
    threadEndRef.current?.scrollIntoView({ block: "end" });
  }, [turns, open]);

  const stopActiveRun = useCallback(async (targetRunId?: string | null) => {
    const rid = targetRunId ?? activeRunIdRef.current;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setStreaming(false);
    setActiveRunId(null);
    setConflictRunId(null);

    if (rid) {
      try {
        await fetch("/api/ask/stop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: rid,
            conversationId: conversationIdRef.current,
          }),
          keepalive: true,
        });
      } catch {
        /* ignore */
      }
    }
  }, []);

  const executeClientAction = useCallback(
    (clientAction: Record<string, unknown> | null | undefined) => {
      if (!clientAction || typeof clientAction !== "object") return;
      const type = String(clientAction.type ?? "");
      if (type === "navigate" && typeof clientAction.href === "string") {
        const safeHref = safeLocalUrl(clientAction.href, "/");
        closePanel();
        router.push(safeHref);
      } else if (type === "set_theme" && typeof clientAction.theme === "string") {
        setTheme(clientAction.theme as Theme);
      } else if (type === "toggle_motion") {
        toggleMotion();
      } else if (type === "toggle_sidebar") {
        toggleSidebar();
      } else if (type === "open_shortcuts") {
        openShortcutsModal();
      } else if (type === "open_palette") {
        openPalette(null);
      }
    },
    [closePanel, router],
  );

  // Layer 1: Deterministic rules (`POST /api/ask/rules` — "Uten AI")
  const submitRules = useCallback(
    async (rawQuestion?: string) => {
      const q = (rawQuestion ?? input).trim();
      if (!q || busyRules || streaming) return;

      const userTurnId = `u-${Date.now()}`;
      setTurns((prev) => [
        ...prev,
        { id: userTurnId, role: "user", content: q, usesAi: false },
      ]);
      updateInput("");
      setBusyRules(true);
      setConflictRunId(null);

      try {
        const body: Record<string, unknown> = {
          question: q,
          observer: observerMode,
        };
        if (attachContext) {
          body.path = contextPath;
          if (contextTab) body.tab = contextTab;
          if (contextRow) body.selectedRow = contextRow;
        }

        const res = await fetch("/api/ask/rules", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(observerMode ? { "X-LifeOS-Observer": "1" } : {}),
          },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null);

        if (!res.ok) {
          setTurns((prev) => [
            ...prev,
            {
              id: `e-${Date.now()}`,
              role: "assistant",
              content: typeof data?.message === "string" ? data.message : "Kunne ikke behandle forespørselen.",
              usesAi: false,
              error: typeof data?.code === "string" ? data.code : "error",
            },
          ]);
          return;
        }

        const assistantTurn: AskTurnItem = {
          id: `r-${data.runId ?? Date.now()}`,
          role: "assistant",
          content: String(data.answer ?? ""),
          usesAi: false,
          runId: typeof data.runId === "string" ? data.runId : undefined,
          links: data.links && typeof data.links === "object" ? data.links : {},
          refs: Array.isArray(data.refs) ? data.refs : [],
          actionCard: data.actionCard ?? null,
          canEscalateToAi: Boolean(data.canEscalateToAi) && aiAllowed,
          sourceQuestion: q,
        };

        setTurns((prev) => [...prev, assistantTurn]);
        if (data.clientAction) {
          executeClientAction(data.clientAction as Record<string, unknown>);
        }
      } catch {
        setTurns((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: "assistant",
            content: "Kunne ikke nå /api/ask/rules.",
            usesAi: false,
            error: "network_error",
          },
        ]);
      } finally {
        setBusyRules(false);
      }
    },
    [
      input,
      busyRules,
      streaming,
      updateInput,
      observerMode,
      attachContext,
      contextPath,
      contextTab,
      contextRow,
      aiAllowed,
      executeClientAction,
    ],
  );

  // Layer 2: Explicit AI escalation (`POST /api/ask/stream` SSE — "Bruker AI")
  const submitAiStream = useCallback(
    async (questionOverride?: string, appendUserTurn = true) => {
      const q = (questionOverride ?? input).trim();
      if (!q || !aiAllowed || streaming) return;

      const assistantTurnId = `ai-${Date.now()}`;
      setTurns((prev) => [
        ...prev,
        ...(appendUserTurn
          ? [{ id: `u-${Date.now()}`, role: "user" as const, content: q, usesAi: true, mode }]
          : []),
        {
          id: assistantTurnId,
          role: "assistant",
          content: "",
          usesAi: true,
          mode,
          links: {},
          refs: [],
          steps: [],
          streaming: true,
        },
      ]);

      if (!questionOverride) updateInput("");
      setStreaming(true);
      setConflictRunId(null);

      const controller = new AbortController();
      streamAbortRef.current = controller;
      const markerBuf = createMarkerStreamBuffer();

      const patchAssistant = (updater: (cur: AskTurnItem) => AskTurnItem) => {
        setTurns((prev) =>
          prev.map((item) => (item.id === assistantTurnId ? updater(item) : item)),
        );
      };

      try {
        const payload: Record<string, unknown> = {
          question: q,
          mode,
          escalate: true,
          ...(conversationIdRef.current ? { conversationId: conversationIdRef.current } : {}),
        };
        if (attachContext) {
          payload.path = contextPath;
          if (contextTab) payload.tab = contextTab;
          if (contextRow) payload.selectedRow = contextRow;
        }

        const res = await fetch("/api/ask/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => null);
          if (res.status === 409 && errJson?.stoppable && typeof errJson?.runId === "string") {
            setConflictRunId(errJson.runId);
          }
          patchAssistant((cur) => ({
            ...cur,
            streaming: false,
            content:
              typeof errJson?.message === "string"
                ? errJson.message
                : `AI-kall feilet (${res.status}).`,
            error: typeof errJson?.code === "string" ? errJson.code : `http_${res.status}`,
          }));
          setStreaming(false);
          return;
        }

        if (!res.body) {
          patchAssistant((cur) => ({
            ...cur,
            streaming: false,
            content: "Mottok ingen strøm fra serveren.",
            error: "empty_stream",
          }));
          setStreaming(false);
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let sseRest = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseRest += decoder.decode(value, { stream: true });
          const parsed = parseSseBuffer(sseRest);
          sseRest = parsed.rest;

          for (const ev of parsed.events) {
            if (ev.event === "run") {
              const rid = typeof ev.data.runId === "string" ? ev.data.runId : null;
              const cid = typeof ev.data.conversationId === "string" ? ev.data.conversationId : null;
              if (rid) setActiveRunId(rid);
              if (cid) setConversationId(cid);
              const qw = ev.data.quotaWarning as
                | { level?: string; message?: string }
                | null
                | undefined;
              if (qw && (qw.level === "warn80" || qw.level === "crit95") && qw.message) {
                setQuotaBanner({ level: qw.level, message: qw.message });
              }
              patchAssistant((cur) => ({
                ...cur,
                runId: rid ?? cur.runId,
              }));
            } else if (ev.event === "step") {
              const step: AskStepItem = {
                label: String(ev.data.label ?? "Steg"),
                status: typeof ev.data.status === "string" ? ev.data.status : undefined,
                detail: typeof ev.data.path === "string" ? ev.data.path : undefined,
              };
              patchAssistant((cur) => ({
                ...cur,
                steps: [...(cur.steps ?? []), step],
              }));
            } else if (ev.event === "links") {
              const incoming = ev.data.links;
              if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
                patchAssistant((cur) => ({
                  ...cur,
                  links: {
                    ...(cur.links ?? {}),
                    ...(incoming as Record<string, AskLinkEntry>),
                  },
                }));
              }
            } else if (ev.event === "text") {
              const delta = typeof ev.data.delta === "string" ? ev.data.delta : "";
              const safeEmit = markerBuf.push(delta);
              if (safeEmit) {
                patchAssistant((cur) => ({
                  ...cur,
                  content: cur.content + safeEmit,
                }));
              }
            } else if (ev.event === "actionCard") {
              patchAssistant((cur) => ({
                ...cur,
                actionCard: ev.data as unknown as AskActionCardData,
              }));
            } else if (ev.event === "done") {
              const tail = markerBuf.flush();
              const finalText = typeof ev.data.text === "string" ? ev.data.text : null;
              patchAssistant((cur) => ({
                ...cur,
                streaming: false,
                content: finalText !== null ? finalText : cur.content + tail,
                messageId: typeof ev.data.messageId === "string" ? ev.data.messageId : cur.messageId,
                links:
                  ev.data.links && typeof ev.data.links === "object"
                    ? (ev.data.links as Record<string, AskLinkEntry>)
                    : cur.links,
                refs: Array.isArray(ev.data.refs) ? (ev.data.refs as AskRefEntry[]) : cur.refs,
                numberCheck:
                  ev.data.numberCheck && typeof ev.data.numberCheck === "object"
                    ? (ev.data.numberCheck as AskNumberCheck)
                    : cur.numberCheck,
              }));
              void loadEmptyStateData(convSearch);
            } else if (ev.event === "failed") {
              const tail = markerBuf.flush();
              patchAssistant((cur) => ({
                ...cur,
                streaming: false,
                content: cur.content + tail || String(ev.data.message ?? "AI-svaret feilet."),
                error: String(ev.data.code ?? "failed"),
              }));
            }
          }
        }

        const leftover = markerBuf.flush();
        if (leftover) {
          patchAssistant((cur) => ({
            ...cur,
            content: cur.content + leftover,
            streaming: false,
          }));
        } else {
          patchAssistant((cur) => (cur.streaming ? { ...cur, streaming: false } : cur));
        }
      } catch (err) {
        const aborted = controller.signal.aborted;
        const leftover = markerBuf.flush();
        patchAssistant((cur) => ({
          ...cur,
          streaming: false,
          content: cur.content + leftover || (aborted ? "Kjøringen ble stoppet." : "Strømmen ble avbrutt."),
          error: aborted ? "aborted" : err instanceof Error ? err.message : "stream_error",
        }));
      } finally {
        streamAbortRef.current = null;
        setStreaming(false);
        setActiveRunId(null);
      }
    },
    [
      input,
      aiAllowed,
      streaming,
      mode,
      updateInput,
      attachContext,
      contextPath,
      contextTab,
      contextRow,
      loadEmptyStateData,
      convSearch,
    ],
  );

  // Confirm / Reject ActionCard (F-083)
  const handleConfirmDecision = useCallback(
    async (turnId: string, approvalId: string, decision: "approve" | "reject") => {
      if (!canMutate) return;
      try {
        const res = await fetch("/api/ask/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approvalId, decision }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          setTurns((prev) =>
            prev.map((t) =>
              t.id === turnId && t.actionCard
                ? {
                    ...t,
                    actionCard: {
                      ...t.actionCard,
                      resultMessage:
                        typeof data?.message === "string"
                          ? data.message
                          : "Kunne ikke behandle godkjenningen.",
                    },
                  }
                : t,
            ),
          );
          return;
        }
        const statusText =
          decision === "approve"
            ? String(data?.approval?.result?.message ?? "Bekreftet og utført.")
            : "Avvist.";
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.actionCard
              ? {
                  ...t,
                  actionCard: {
                    ...t.actionCard,
                    resolved: decision === "approve" ? "approved" : "rejected",
                    resultMessage: statusText,
                  },
                }
              : t,
          ),
        );
      } catch {
        /* ignore */
      }
    },
    [canMutate],
  );

  // Thumbs up / down feedback (F-084)
  const handleFeedback = useCallback(
    async (turn: AskTurnItem, vote: "up" | "down") => {
      if (!canMutate || !turn.runId) return;
      setTurns((prev) =>
        prev.map((t) => (t.id === turn.id ? { ...t, feedback: vote } : t)),
      );
      try {
        await fetch("/api/ask/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: turn.runId,
            messageId: turn.messageId ?? null,
            vote,
          }),
        });
      } catch {
        /* ignore */
      }
    },
    [canMutate],
  );

  // Open [n] source evidence modal (GET /api/ai/runs/:runId/refs/:n, F-081)
  const openSourceRef = useCallback(
    async (turn: AskTurnItem, refId: number) => {
      const cached = turn.refs?.find((r) => r.refId === refId);
      setRefModal({
        open: true,
        loading: Boolean(turn.runId),
        refId,
        title: cached?.title ?? `Kilde [${refId}]`,
        href: cached?.href ?? null,
        sourcePath: cached?.sourcePath ?? null,
        excerpt: cached?.excerpt ?? "",
        error: null,
      });

      if (!turn.runId) return;

      try {
        const res = await fetch(
          `/api/ai/runs/${encodeURIComponent(turn.runId)}/refs/${refId}`,
          { cache: "no-store" },
        );
        if (!res.ok) {
          setRefModal((prev) =>
            prev
              ? {
                  ...prev,
                  loading: false,
                  error: cached ? null : "Kildebeviset finnes ikke lenger i databasen.",
                }
              : null,
          );
          return;
        }
        const data = await res.json();
        const ref = data?.ref;
        if (ref) {
          setRefModal({
            open: true,
            loading: false,
            refId,
            title: String(ref.title ?? `Kilde [${refId}]`),
            href: typeof ref.href === "string" ? safeLocalUrl(ref.href, "") || null : null,
            sourcePath: typeof ref.sourcePath === "string" ? ref.sourcePath : null,
            excerpt: String(ref.excerpt ?? ""),
            error: null,
          });
        }
      } catch {
        setRefModal((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                error: cached ? null : "Kunne ikke hente kildebevis.",
              }
            : null,
        );
      }
    },
    [],
  );

  // Conversation management (load, rename, delete, F-082)
  const openConversation = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/ask/conversations/${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      const conv = data?.conversation;
      if (!conv) return;
      setConversationId(conv.id);
      const branch = Array.isArray(conv.activeBranch)
        ? conv.activeBranch
        : Array.isArray(conv.messages)
          ? conv.messages
          : [];
      const loaded: AskTurnItem[] = branch
        .filter((m: { role?: string }) => m.role === "user" || m.role === "assistant")
        .map((m: Record<string, unknown>) => ({
          id: String(m.id ?? Math.random()),
          role: m.role === "user" ? "user" : "assistant",
          content: String(m.content ?? ""),
          usesAi: Boolean(m.usesAi),
          mode: m.mode === "deep" ? "deep" : "fast",
          messageId: typeof m.id === "string" ? m.id : undefined,
          links: (m.links as Record<string, AskLinkEntry> | null) ?? {},
          refs: Array.isArray(m.refs) ? (m.refs as AskRefEntry[]) : [],
          numberCheck: (m.numberCheck as AskNumberCheck | null) ?? null,
        }));
      setTurns(loaded);
    } catch {
      /* ignore */
    }
  }, []);

  const submitRename = useCallback(
    async (id: string) => {
      const nextTitle = renameValue.trim();
      setRenamingId(null);
      if (!nextTitle || !canMutate) return;
      try {
        const res = await fetch(`/api/ask/conversations/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: nextTitle }),
        });
        if (res.ok) {
          setConversations((prev) =>
            prev.map((c) => (c.id === id ? { ...c, title: nextTitle } : c)),
          );
        }
      } catch {
        /* ignore */
      }
    },
    [renameValue, canMutate],
  );

  const removeConversation = useCallback(
    async (id: string) => {
      if (!canMutate) return;
      try {
        const res = await fetch(`/api/ask/conversations/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (res.ok) {
          setConversations((prev) => prev.filter((c) => c.id !== id));
          if (conversationId === id) {
            setConversationId(null);
            setTurns([]);
          }
        }
      } catch {
        /* ignore */
      }
    },
    [canMutate, conversationId],
  );

  // Prompt templates (create & delete, F-085)
  const savePromptTemplate = useCallback(async () => {
    const title = newPromptTitle.trim();
    const prompt = newPromptText.trim();
    if (!title || !prompt || !canMutate) return;
    try {
      const res = await fetch("/api/ai/prompts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, prompt, mode }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.prompt) {
          setPrompts((prev) => [data.prompt, ...prev]);
        }
        setNewPromptTitle("");
        setNewPromptText("");
        setShowNewPrompt(false);
      }
    } catch {
      /* ignore */
    }
  }, [newPromptTitle, newPromptText, canMutate, mode]);

  const removePromptTemplate = useCallback(
    async (id: string) => {
      if (!canMutate) return;
      try {
        const res = await fetch(`/api/ai/prompts/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (res.ok) {
          setPrompts((prev) => prev.filter((p) => p.id !== id));
        }
      } catch {
        /* ignore */
      }
    },
    [canMutate],
  );

  const startNewThread = useCallback(() => {
    if (streaming) void stopActiveRun();
    setConversationId(null);
    setTurns([]);
    setConflictRunId(null);
    inputRef.current?.focus();
  }, [streaming, stopActiveRun]);

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl/⌘+Enter escalates directly to AI stream (F-078)
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (aiAllowed) {
        void submitAiStream();
      } else {
        void submitRules();
      }
      return;
    }

    // Plain Enter submits rule-first query (Shift+Enter inserts newline)
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitRules();
    }
  };

  const modKey = formatModKey(isMac);
  const modSep = isMac ? "" : "+";
  const showEmptyHub = turns.length === 0 && input.trim().length === 0;

  const degradedReason = useMemo(() => {
    if (!askModuleEnabled) return "Spør-modulen er deaktivert i PULSE.toml.";
    if (observerMode) return "Observer-modus er på — kun deterministiske regelsvar («Uten AI») vises.";
    if (readOnly) return "Server-lesemodus er aktiv — kun skrivefrie regelsvar («Uten AI») er tilgjengelige.";
    if (!aiModuleEnabled || status?.aiEnabled === false) {
      return "AI-modulen er slått av — kun deterministiske regelsvar («Uten AI») er aktive.";
    }
    if (status?.providerAvailable === false) {
      return "AI-leverandør er utilgjengelig akkurat nå — regelsvar («Uten AI») virker som normalt.";
    }
    return null;
  }, [askModuleEnabled, observerMode, readOnly, aiModuleEnabled, status]);

  if (!open) return null;

  return (
    <>
      <div
        data-ask-panel
        className="ask-panel-backdrop print-hidden"
        onClick={closePanel}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Spør LifeOS"
          className="ask-panel-dialog"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[color:var(--border)] shrink-0">
            <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
              <Sparkles className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} />
              <h2 className="panel-title">Spør LifeOS</h2>
              <AiUse usesAi={streaming || turns.some((t) => t.role === "assistant" && t.usesAi)} />
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {turns.length > 0 && (
                <button
                  type="button"
                  onClick={startNewThread}
                  className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
                >
                  Ny samtale
                </button>
              )}
              <button
                type="button"
                onClick={() => openPalette(null, { transferQuery: input })}
                title={`Bytt til søkepalett (${modKey}${modSep}K)`}
                className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                {modKey}{modSep}K Søk
              </button>
              <button
                type="button"
                onClick={closePanel}
                aria-label="Lukk Spør-panel"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>
          </div>

          {/* Degraded / Quota notices */}
          {degradedReason && (
            <div className="ask-notice-bar" role="status">
              <span className="fig-key" style={{ color: "var(--muted)" }} aria-hidden />
              <span>{degradedReason}</span>
            </div>
          )}

          {quotaBanner && aiAllowed && (
            <div
              className="ask-quota-warn"
              data-level={quotaBanner.level}
              role="status"
            >
              <span
                className="fig-key"
                style={{
                  color: quotaBanner.level === "crit95" ? "var(--err)" : "var(--warn)",
                }}
                aria-hidden
              />
              <span>{quotaBanner.message}</span>
            </div>
          )}

          {/* Active context bar (F-080) */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-[color:var(--line-1)] mono text-[12px] text-ink-2 shrink-0">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={attachContext}
                onChange={(e) => setAttachContext(e.target.checked)}
                className="accent-[color:var(--primary)]"
              />
              <span>
                Kontekst: <span className="text-ink-1">{contextPath}</span>
                {contextTab ? ` · ${contextTab}` : ""}
                {contextRow ? ` · rad «${contextRow.label}»` : ""}
              </span>
            </label>

            {/* Mode switch: Rask / Grundig (F-084) */}
            {aiAllowed && (
              <div
                role="radiogroup"
                aria-label="Svarmåte"
                className="inline-flex items-center gap-1"
              >
                {(
                  [
                    { id: "fast", label: "Rask" },
                    { id: "deep", label: "Grundig" },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={mode === m.id}
                    onClick={() => setMode(m.id)}
                    className={cn(
                      "px-2 py-0.5 rounded-[8px] border mono text-[12px] cursor-pointer",
                      mode === m.id
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-transparent text-ink-3 hover:text-ink-1",
                    )}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Scrollable content: either Empty Hub (5 recent conversations + prompt templates) or Active Thread */}
          <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
            {showEmptyHub ? (
              <div className="flex flex-col gap-5">
                {/* Saved prompt templates (F-085) */}
                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="label-caps inline-flex items-center gap-1.5">
                      <Bookmark className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                      <span>Prompt-maler</span>
                    </span>
                    {canMutate && (
                      <button
                        type="button"
                        onClick={() => setShowNewPrompt((v) => !v)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>Ny mal</span>
                      </button>
                    )}
                  </div>

                  {showNewPrompt && canMutate && (
                    <div className="p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] flex flex-col gap-2">
                      <input
                        type="text"
                        value={newPromptTitle}
                        onChange={(e) => setNewPromptTitle(e.target.value)}
                        placeholder="Navn på mal (f.eks. Ukestatus)"
                        className="w-full px-2.5 py-1.5 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 outline-none focus:border-[color:var(--primary)]"
                      />
                      <textarea
                        rows={2}
                        value={newPromptText}
                        onChange={(e) => setNewPromptText(e.target.value)}
                        placeholder="Skriv spørsmålet som skal settes inn…"
                        className="w-full px-2.5 py-1.5 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 outline-none focus:border-[color:var(--primary)] resize-y"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowNewPrompt(false)}
                          className="px-2.5 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 cursor-pointer"
                        >
                          Avbryt
                        </button>
                        <button
                          type="button"
                          onClick={() => void savePromptTemplate()}
                          disabled={!newPromptTitle.trim() || !newPromptText.trim()}
                          className="px-2.5 py-1 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer disabled:opacity-45"
                        >
                          Lagre mal
                        </button>
                      </div>
                    </div>
                  )}

                  {prompts.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {prompts.map((tpl) => (
                        <div key={tpl.id} className="ask-prompt-chip">
                          <button
                            type="button"
                            onClick={() => {
                              updateInput(tpl.prompt);
                              setMode(tpl.mode);
                              inputRef.current?.focus();
                            }}
                            className="text-left text-[13px] text-ink-1 hover:underline cursor-pointer bg-transparent border-0 p-0"
                          >
                            {tpl.title}
                          </button>
                          {canMutate && (
                            <button
                              type="button"
                              onClick={() => void removePromptTemplate(tpl.id)}
                              aria-label={`Slett mal ${tpl.title}`}
                              className="inline-flex items-center justify-center text-ink-3 hover:text-ink-1 cursor-pointer bg-transparent border-0 p-0.5"
                            >
                              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[13px] text-ink-3">
                      Ingen lagrede prompt-maler ennå. Lagre ofte stilte spørsmål for 1-klikks gjenbruk.
                    </p>
                  )}
                </section>

                {/* 5 most recent conversations (search, open, rename, delete, F-082) */}
                <section className="flex flex-col gap-2 pt-4 border-t border-[color:var(--line-1)]">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="label-caps inline-flex items-center gap-1.5">
                      <MessageSquare className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                      <span>5 siste samtaler</span>
                    </span>
                    <div className="relative flex items-center">
                      <Search
                        className="w-3.5 h-3.5 text-ink-3 absolute left-2.5 pointer-events-none"
                        strokeWidth={1.5}
                      />
                      <input
                        type="search"
                        value={convSearch}
                        onChange={(e) => setConvSearch(e.target.value)}
                        placeholder="Filtrer samtaler…"
                        aria-label="Filtrer tidligere samtaler"
                        className="pl-7 pr-2.5 py-1 rounded-[8px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-1 placeholder:text-ink-3 outline-none focus:border-[color:var(--primary)]"
                      />
                    </div>
                  </div>

                  {conversations.length > 0 ? (
                    <div className="flex flex-col gap-1">
                      {conversations.map((conv) => {
                        const isRenaming = renamingId === conv.id;
                        return (
                          <div key={conv.id} className="ask-conv-row">
                            {isRenaming ? (
                              <form
                                className="flex items-center gap-1.5 flex-1 min-w-0"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void submitRename(conv.id);
                                }}
                              >
                                <input
                                  type="text"
                                  value={renameValue}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                  autoFocus
                                  aria-label="Nytt samtalenavn"
                                  className="flex-1 min-w-0 px-2 py-1 rounded-[6px] border border-[color:var(--primary)] bg-[color:var(--surface)] text-[13px] text-ink-1 outline-none"
                                />
                                <button
                                  type="submit"
                                  aria-label="Lagre navn"
                                  className="p-1 text-ink-1 cursor-pointer bg-transparent border-0"
                                >
                                  <Check className="w-4 h-4" strokeWidth={1.5} />
                                </button>
                              </form>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void openConversation(conv.id)}
                                className="flex-1 min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer"
                              >
                                <div className="text-[14px] text-ink-1 break-words">
                                  {conv.title}
                                </div>
                                <div className="mono text-[12px] text-ink-3">
                                  {formatShortTime(conv.updatedAt)}
                                  {typeof conv.messageCount === "number"
                                    ? ` · ${conv.messageCount} meldinger`
                                    : ""}
                                </div>
                              </button>
                            )}

                            {canMutate && !isRenaming && (
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRenamingId(conv.id);
                                    setRenameValue(conv.title);
                                  }}
                                  aria-label={`Gi nytt navn til ${conv.title}`}
                                  className="p-1.5 rounded-[8px] text-ink-3 hover:text-ink-1 hover:bg-[color:var(--primary-soft)] cursor-pointer bg-transparent border-0"
                                >
                                  <Edit3 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void removeConversation(conv.id)}
                                  aria-label={`Slett samtale ${conv.title}`}
                                  className="p-1.5 rounded-[8px] text-ink-3 hover:text-ink-1 hover:bg-[color:var(--primary-soft)] cursor-pointer bg-transparent border-0"
                                >
                                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-[13px] text-ink-3">
                      Ingen tidligere samtaler ennå. Spør om regler, navigasjon, eller data i LifeOS — regler kjøres alltid først uten AI.
                    </p>
                  )}
                </section>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {turns.map((turn) => {
                  if (turn.role === "user") {
                    return (
                      <div key={turn.id} className="ask-message is-user">
                        <div className="text-[14px] text-ink-1 whitespace-pre-wrap break-words">
                          {turn.content}
                        </div>
                      </div>
                    );
                  }

                  const pieces = parseAnswerPieces(turn.content, turn.links, turn.refs);
                  return (
                    <div key={turn.id} className="ask-message is-assistant">
                      {/* Provenance header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <AiUse usesAi={turn.usesAi} />
                          {turn.usesAi && turn.mode && (
                            <span className="mono text-[12px] text-ink-3">
                              {turn.mode === "deep" ? "Grundig" : "Rask"}
                            </span>
                          )}
                          {turn.numberCheck && (
                            <span
                              className="ask-numcheck-badge"
                              data-verified={turn.numberCheck.verified ? "true" : "false"}
                            >
                              <span
                                className="fig-key is-round"
                                style={{
                                  color: turn.numberCheck.verified ? "var(--ok)" : "var(--warn)",
                                }}
                                aria-hidden
                              />
                              <span>
                                {turn.numberCheck.verified
                                  ? `Tallkontroll OK (${turn.numberCheck.checkedCount})`
                                  : `Sjekk tall (${turn.numberCheck.unverifiedNumbers?.length ?? 0} uverifisert)`}
                              </span>
                            </span>
                          )}
                        </div>
                        {turn.streaming && (
                          <span className="mono text-[12px] text-ink-3">Strømmer…</span>
                        )}
                      </div>

                      {/* Collapsible live step list */}
                      {turn.steps && turn.steps.length > 0 && (
                        <div className="mb-2.5">
                          <button
                            type="button"
                            onClick={() => setStepsExpanded((v) => !v)}
                            aria-expanded={stepsExpanded}
                            className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-3 hover:text-ink-1 bg-transparent border-0 p-0 cursor-pointer"
                          >
                            {stepsExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.5} />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.5} />
                            )}
                            <span>{turn.steps.length} steg utført</span>
                          </button>
                          {stepsExpanded && (
                            <ul className="ask-step-list">
                              {turn.steps.map((s, idx) => (
                                <li key={idx} className="mono text-[12px] text-ink-2">
                                  {s.label}
                                  {s.detail ? ` (${s.detail})` : ""}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}

                      {/* Rendered answer with verified [[L1]] links & [n] evidence buttons */}
                      <div className="text-[14px] text-ink-1 leading-relaxed whitespace-pre-wrap break-words">
                        {pieces.length > 0 ? (
                          pieces.map((piece, idx) => {
                            if (piece.type === "text") {
                              return <span key={idx}>{piece.text}</span>;
                            }
                            if (piece.type === "link") {
                              return (
                                <button
                                  key={`${piece.id}-${idx}`}
                                  type="button"
                                  onClick={() => {
                                    closePanel();
                                    router.push(piece.href);
                                  }}
                                  className="ask-link-btn"
                                >
                                  <span>{piece.title}</span>
                                  <ArrowUpRight className="w-3 h-3" strokeWidth={1.5} aria-hidden />
                                </button>
                              );
                            }
                            return (
                              <button
                                key={`ref-${piece.refId}-${idx}`}
                                type="button"
                                onClick={() => void openSourceRef(turn, piece.refId)}
                                title={piece.label}
                                className="ask-ref-btn"
                              >
                                [{piece.refId}]
                              </button>
                            );
                          })
                        ) : turn.streaming ? (
                          <span className="text-ink-3">Tenker…</span>
                        ) : null}
                      </div>

                      {/* Number-check warnings list when unverified */}
                      {turn.numberCheck &&
                        !turn.numberCheck.verified &&
                        turn.numberCheck.warnings &&
                        turn.numberCheck.warnings.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-[color:var(--line-1)] mono text-[12px] text-ink-3">
                            {turn.numberCheck.warnings[0]}
                          </div>
                        )}

                      {/* ActionCard (Bekreft / Avvis, F-083) */}
                      {turn.actionCard && (
                        <div className="ask-action-card">
                          <div className="panel-title text-[14px]">{turn.actionCard.title}</div>
                          <p className="text-[13px] text-ink-2 mt-1 mb-2.5">
                            {turn.actionCard.summary}
                          </p>
                          {turn.actionCard.resolved ? (
                            <div className="mono text-[12px] text-ink-1">
                              {turn.actionCard.resultMessage ??
                                (turn.actionCard.resolved === "approved" ? "Bekreftet." : "Avvist.")}
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={!canMutate}
                                onClick={() =>
                                  void handleConfirmDecision(
                                    turn.id,
                                    turn.actionCard!.approvalId,
                                    "approve",
                                  )
                                }
                                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer disabled:opacity-45"
                              >
                                Bekreft
                              </button>
                              <button
                                type="button"
                                disabled={!canMutate}
                                onClick={() =>
                                  void handleConfirmDecision(
                                    turn.id,
                                    turn.actionCard!.approvalId,
                                    "reject",
                                  )
                                }
                                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 mono text-[12px] cursor-pointer disabled:opacity-45"
                              >
                                Avvis
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Footer row: explicit AI escalation CTA + feedback buttons */}
                      <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-2 border-t border-[color:var(--line-1)]">
                        <div>
                          {!turn.usesAi && turn.canEscalateToAi && aiAllowed && turn.sourceQuestion && (
                            <button
                              type="button"
                              disabled={streaming}
                              onClick={() => void submitAiStream(turn.sourceQuestion, false)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1 mono text-[12px] cursor-pointer hover:bg-[color:var(--primary)] hover:text-[color:var(--on-primary)] disabled:opacity-45"
                            >
                              <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} />
                              <span>Spør AI ({mode === "deep" ? "Grundig" : "Rask"})</span>
                            </button>
                          )}
                        </div>

                        {turn.runId && !turn.streaming && canMutate && (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              aria-label="Nyttig svar"
                              aria-pressed={turn.feedback === "up"}
                              onClick={() => void handleFeedback(turn, "up")}
                              className={cn(
                                "p-1.5 rounded-[8px] border cursor-pointer",
                                turn.feedback === "up"
                                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                                  : "border-transparent text-ink-3 hover:text-ink-1",
                              )}
                            >
                              <ThumbsUp className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              aria-label="Ikke nyttig svar"
                              aria-pressed={turn.feedback === "down"}
                              onClick={() => void handleFeedback(turn, "down")}
                              className={cn(
                                "p-1.5 rounded-[8px] border cursor-pointer",
                                turn.feedback === "down"
                                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                                  : "border-transparent text-ink-3 hover:text-ink-1",
                              )}
                            >
                              <ThumbsDown className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}

                {conflictRunId && (
                  <div className="ask-action-card flex items-center justify-between gap-3">
                    <span className="text-[13px] text-ink-2">
                      En annen AI-kjøring pågår allerede.
                    </span>
                    <button
                      type="button"
                      onClick={() => void stopActiveRun(conflictRunId)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] mono text-[12px] text-ink-1 cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>Stopp pågående</span>
                    </button>
                  </div>
                )}

                <div ref={threadEndRef} />
              </div>
            )}
          </div>

          {/* Input composer */}
          <div className="p-3.5 border-t border-[color:var(--border)] flex flex-col gap-2 shrink-0">
            <textarea
              ref={inputRef}
              rows={2}
              value={input}
              onChange={(e) => updateInput(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
              disabled={!askModuleEnabled}
              placeholder="Spør om noe i LifeOS, eller skriv en kommando (Enter = uten AI, ⌘/Ctrl+Enter = spør AI)…"
              aria-label="Spør LifeOS"
              className="w-full px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-transparent text-[14px] text-ink-1 placeholder:text-ink-3 outline-none focus:border-[color:var(--primary)] resize-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="mono text-[12px] text-ink-3">
                Enter: Uten AI · {modKey}{modSep}⏎: Spør AI
              </span>

              <div className="flex items-center gap-2">
                {streaming ? (
                  <button
                    type="button"
                    onClick={() => void stopActiveRun()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--err)] bg-transparent text-ink-1 mono text-[12px] cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Avbryt</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={!input.trim() || busyRules || !askModuleEnabled}
                      onClick={() => void submitRules()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 mono text-[12px] cursor-pointer disabled:opacity-45"
                    >
                      <CornerDownLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>{busyRules ? "Sjekker…" : "Uten AI"}</span>
                    </button>
                    {aiAllowed && (
                      <button
                        type="button"
                        disabled={!input.trim() || busyRules}
                        onClick={() => void submitAiStream()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer disabled:opacity-45"
                      >
                        <Send className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>Spør AI</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Source evidence [n] modal (F-081) */}
      <TechDetailsModal
        open={Boolean(refModal?.open)}
        onClose={() => setRefModal(null)}
        title={refModal?.title ?? "Kildebevis"}
        eyebrow={refModal ? `Kilde [${refModal.refId}]` : undefined}
        summary={
          refModal?.loading
            ? "Henter kildegrunnlag…"
            : refModal?.error
              ? refModal.error
              : refModal?.sourcePath
                ? `Kilde: ${refModal.sourcePath}`
                : undefined
        }
        footer={
          refModal?.href ? (
            <button
              type="button"
              onClick={() => {
                const target = safeLocalUrl(refModal.href, "/");
                setRefModal(null);
                closePanel();
                router.push(target);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer"
            >
              <span>Åpne kildeside</span>
              <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          ) : undefined
        }
      >
        {refModal?.excerpt ? (
          <pre className="p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] mono text-[12px] text-ink-1 whitespace-pre-wrap break-words">
            {refModal.excerpt}
          </pre>
        ) : !refModal?.loading && !refModal?.error ? (
          <p className="text-[13px] text-ink-3">Ingen utdrag tilgjengelig for denne kilden.</p>
        ) : null}
      </TechDetailsModal>
    </>
  );
}
