"use client";

/**
 * In-app Notification Bell & popover list (F-100).
 *
 * - Hidden in Observer mode, server read-only mode, or when `[modules].notifications === false`.
 * - Fetches `GET /api/notifications?before=` with 60s background refresh.
 * - Unread count formatted up to `99+`.
 * - Marks read with `POST /api/notifications/read` using `keepalive: true` so
 *   navigation clicks never lose the read receipt.
 * - Strictly validates every destination URL via `safeLocalUrl()`.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Bell, CheckCheck, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { safeLocalUrl } from "@/lib/palette/search-kit";

interface NotificationItem {
  id: number;
  category: string;
  title: string;
  body: string | null;
  href: string;
  severity: "info" | "warn" | "error";
  source: string | null;
  read_at: string | null;
  created_at: string;
}

interface NotificationsResponse {
  items: NotificationItem[];
  unreadCount: number;
  nextCursor: number | null;
  hidden?: boolean;
}

function severityColor(sev: NotificationItem["severity"]): string {
  if (sev === "error") return "var(--err)";
  if (sev === "warn") return "var(--warn)";
  return "var(--primary)";
}

function formatAge(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const mins = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
  if (mins < 2) return "nå";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}t`;
  return `${Math.floor(hrs / 24)}d`;
}

function formatUnread(count: number): string {
  if (count > 99) return "99+";
  return String(Math.max(0, count));
}

export function NotificationBell({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  const router = useRouter();
  const isEnabled = useEnabledModules();
  const { observerMode, readOnly } = useObserverMode();

  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const hidden =
    observerMode || readOnly || !isEnabled({ module: "notifications" });

  useEffect(() => {
    setMounted(true);
  }, []);

  const fetchNotifications = useCallback(
    async (before?: number | null) => {
      if (hidden) return;
      try {
        const qs = before ? `?before=${before}` : "";
        const res = await fetch(`/api/notifications${qs}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as NotificationsResponse;
        if (data.hidden) {
          setItems([]);
          setUnreadCount(0);
          setNextCursor(null);
          return;
        }
        const safeItems = Array.isArray(data.items)
          ? data.items.map((item) => ({
              ...item,
              href: safeLocalUrl(item.href, "/"),
            }))
          : [];
        if (before) {
          setItems((prev) => {
            const seen = new Set(prev.map((i) => i.id));
            return [...prev, ...safeItems.filter((i) => !seen.has(i.id))];
          });
        } else {
          setItems(safeItems);
        }
        setUnreadCount(typeof data.unreadCount === "number" ? data.unreadCount : 0);
        setNextCursor(typeof data.nextCursor === "number" ? data.nextCursor : null);
      } catch {
        /* fail soft */
      }
    },
    [hidden],
  );

  useEffect(() => {
    if (hidden) {
      setOpen(false);
      setItems([]);
      setUnreadCount(0);
      return;
    }
    void fetchNotifications(null);
    const timer = window.setInterval(() => {
      void fetchNotifications(null);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [hidden, fetchNotifications]);

  useEffect(() => {
    if (open && !hidden) {
      void fetchNotifications(null);
    }
  }, [open, hidden, fetchNotifications]);

  const updatePos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = Math.min(340, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.right - popW, window.innerWidth - popW - 12));
    const preferredTop = rect.bottom + 8;
    const popH = popRef.current?.getBoundingClientRect().height ?? 320;
    const top =
      preferredTop + popH > window.innerHeight - 12 && rect.top - popH - 8 >= 12
        ? rect.top - popH - 8
        : Math.min(preferredTop, Math.max(12, window.innerHeight - popH - 12));
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open || !mounted) {
      setPos(null);
      return;
    }
    updatePos();
    const raf = window.requestAnimationFrame(updatePos);
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
    };
  }, [open, mounted, updatePos, items.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        btnRef.current &&
        !btnRef.current.contains(target) &&
        (!popRef.current || !popRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const markRead = useCallback(
    (payload: { ids?: number[]; all?: boolean }) => {
      try {
        void fetch("/api/notifications/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          keepalive: true,
        });
      } catch {
        /* ignore */
      }
      const nowIso = new Date().toISOString();
      if (payload.all) {
        setItems((prev) => prev.map((i) => ({ ...i, read_at: i.read_at ?? nowIso })));
        setUnreadCount(0);
      } else if (payload.ids && payload.ids.length > 0) {
        const idSet = new Set(payload.ids);
        let newlyRead = 0;
        setItems((prev) =>
          prev.map((i) => {
            if (idSet.has(i.id) && !i.read_at) {
              newlyRead += 1;
              return { ...i, read_at: nowIso };
            }
            return i;
          }),
        );
        setUnreadCount((c) => Math.max(0, c - newlyRead));
      }
    },
    [],
  );

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    await fetchNotifications(nextCursor);
    setLoadingMore(false);
  };

  if (hidden) return null;

  const hasError = items.some((i) => !i.read_at && i.severity === "error");

  return (
    <div className={cn("notification-bell-wrap print-hidden", className)}>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          unreadCount > 0 ? `Varsler (${unreadCount} uleste)` : "Varsler"
        }
        title={unreadCount > 0 ? `Varsler (${unreadCount} uleste)` : "Varsler"}
        className={cn(
          "notification-bell-btn",
          compact && "is-compact",
          open && "is-open",
        )}
      >
        <Bell className="w-4 h-4 shrink-0" strokeWidth={1.5} />
        {unreadCount > 0 && (
          <span
            className="notification-badge tabular-nums"
            data-severity={hasError ? "error" : "info"}
          >
            {formatUnread(unreadCount)}
          </span>
        )}
      </button>

      {open &&
        mounted &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label="Varsler"
            className="notification-popover print-hidden"
            style={{
              top: pos ? pos.top : -9999,
              left: pos ? pos.left : -9999,
              visibility: pos ? "visible" : "hidden",
            }}
          >
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-[color:var(--border)]">
              <span className="label-caps">
                Varsler{unreadCount > 0 ? ` (${formatUnread(unreadCount)})` : ""}
              </span>
              <div className="flex items-center gap-1">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => markRead({ all: true })}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer bg-transparent"
                  >
                    <CheckCheck className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Lest alle</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Lukk varsler"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] text-ink-3 hover:text-ink-1 bg-transparent border-0 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
              </div>
            </div>

            <div className="max-h-[340px] overflow-y-auto p-1.5 flex flex-col gap-1">
              {items.length === 0 ? (
                <div className="px-3 py-6 text-center text-[13px] text-ink-3">
                  Ingen varsler ennå.
                </div>
              ) : (
                items.map((item) => {
                  const isUnread = !item.read_at;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (isUnread) markRead({ ids: [item.id] });
                        setOpen(false);
                        router.push(safeLocalUrl(item.href, "/"));
                      }}
                      className={cn("notification-item", isUnread && "is-unread")}
                    >
                      <span
                        className="fig-key mt-1 shrink-0"
                        style={{ color: severityColor(item.severity) }}
                        aria-hidden
                      />
                      <span className="flex-1 min-w-0 flex flex-col gap-0.5 text-left">
                        <span className="text-[13px] text-ink-1 break-words leading-snug">
                          {item.title}
                        </span>
                        <span className="mono text-[12px] text-ink-3">
                          {item.category.replace(/_/g, " ")} · {formatAge(item.created_at)}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}

              {nextCursor !== null && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  className="w-full py-2 mt-1 rounded-[8px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 bg-transparent cursor-pointer"
                >
                  {loadingMore ? "Laster…" : "Last flere"}
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

export default NotificationBell;
