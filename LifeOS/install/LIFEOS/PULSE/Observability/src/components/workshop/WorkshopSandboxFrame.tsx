"use client";

/**
 * Opaque-Origin Workshop Block Sandbox Host (`F-124`, `F-128`).
 *
 * Security invariants:
 * - Renders every block in `<iframe sandbox="allow-scripts">` — NEVER `allow-same-origin`.
 * - Strict CSP inside srcDoc (`default-src 'none'; connect-src 'none'; ...`) + WebRTC removal.
 * - Per-instance channel token + strict `event.source === iframe.contentWindow` verification.
 * - Bridges `ctx.fetchData()` strictly to read-only `POST /api/workshop/:id/data` (max 12 sources/call).
 * - Collects runtime render reports + design-lint (`hex-colour`, `heavy-font`, `small-text`, `empty`, `overflow`)
 *   and forwards them so `POST /api/workshop/:id/reports` promotes `good_version` ONLY on 0 issues.
 * - In Safe Mode (`safeMode === true`, triggered by `?safe=1` or `Ctrl+Alt+Shift+R`),
 *   renders ZERO `<iframe>` elements and shows a clean recovery card instead.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, RotateCcw, ShieldAlert } from "lucide-react";
import { useTheme, type Theme } from "@/lib/theme";
import { Marker, Pill } from "@/components/ui/chrome";

// ── Shared Workshop Domain Types ─────────────────────────────────────────────

export type WorkshopContainerType = "row" | "column" | "stack";

export interface WorkshopBlockNode {
  id: string;
  type: "block";
  module: string;
  title?: string;
  size?: number;
  props?: Record<string, unknown>;
}

export interface WorkshopContainerNode {
  id: string;
  type: WorkshopContainerType;
  size?: number;
  children: WorkshopNode[];
}

export type WorkshopNode = WorkshopContainerNode | WorkshopBlockNode;

export interface WorkshopRecord {
  id: string;
  title: string;
  description: string | null;
  layout: WorkshopNode;
  revision: number;
  safeMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkshopModuleRecord {
  slug: string;
  name: string;
  description: string | null;
  readonly: boolean;
  activeVersion: number;
  goodVersion: number | null;
  recipeMd: string | null;
  defaultProps: Record<string, unknown> | null;
  clonedFrom: string | null;
  contentSha256: string;
  scriptUrl: string;
  goodScriptUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkshopRenderIssue {
  kind: string;
  message: string;
  selector?: string;
}

export interface WorkshopRenderReportPayload {
  blockId: string;
  moduleSlug: string;
  moduleVersion: number;
  ok: boolean;
  issues: WorkshopRenderIssue[];
  error: { message?: string; line?: number; column?: number } | null;
  snapshot: Record<string, unknown> | null;
}

export interface WorkshopRenderReportRecord extends WorkshopRenderReportPayload {
  id: number;
  workshopId: string;
  createdAt: string;
}

export interface WorkshopFilterState {
  period?: "7d" | "30d" | "90d" | "ytd";
  search?: string;
  selectedKey?: string;
}

export interface WorkshopLimits {
  MAX_TREE_DEPTH: number;
  MAX_NODES: number;
  MAX_BLOCKS: number;
  MAX_CHILDREN_PER_NODE: number;
  MAX_LAYOUT_BYTES: number;
  MAX_PROPS_BYTES: number;
  MAX_MODULE_BYTES: number;
  MAX_RECIPE_BYTES: number;
  MAX_DATA_SOURCES_PER_CALL: number;
  MAX_UNDO_STEPS: number;
  MAX_REPORTS_PER_REQUEST: number;
  MAX_REPORTS_RETAINED: number;
  REPORT_RETENTION_DAYS: number;
  EMERGENCY_RESET_SHORTCUT: string;
}

export interface WorkshopStarterTemplate {
  id: string;
  title: string;
  description: string;
  layout: WorkshopNode;
}

export interface CodeFinding {
  rule: string;
  severity: "error";
  line: number;
  message: string;
}

// ── Theme Variable Collection for Sandbox ────────────────────────────────────

const THEME_VAR_NAMES = [
  "--bg",
  "--surface",
  "--surface-subtle",
  "--ink",
  "--ink-1",
  "--ink-2",
  "--ink-3",
  "--muted",
  "--muted-2",
  "--border",
  "--border-strong",
  "--primary",
  "--primary-soft",
  "--on-primary",
  "--accent",
  "--ok",
  "--warn",
  "--err",
  "--red",
  "--viz-1",
  "--viz-2",
  "--viz-3",
  "--viz-4",
  "--viz-5",
  "--viz-6",
  "--viz-7",
  "--viz-8",
  "--viz-good",
  "--viz-bad",
  "--chart-grid",
  "--chart-axis",
  "--font-sans",
  "--font-display",
  "--font-mono",
] as const;

export function collectSandboxThemeVars(): Record<string, string> {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return {};
  }
  const cs = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};
  for (const name of THEME_VAR_NAMES) {
    const val = cs.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  // Map aliases read by PULSE/workshop/kit.js so kit.tone() matches all 6 canonical themes
  if (vars["--muted"]) vars["--ink-muted"] = vars["--muted"];
  if (vars["--ok"]) vars["--status-ok"] = vars["--ok"];
  if (vars["--warn"]) vars["--status-warn"] = vars["--warn"];
  if (vars["--err"]) vars["--status-err"] = vars["--err"];
  return vars;
}

function escapeInlineScriptJson(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isSafeSignedScriptUrl(url: string): boolean {
  return /^\/api\/workshop\/scripts\/[a-z0-9][a-z0-9-]{0,47}\/\d+\.js\?sig=[0-9a-f]{64}$/i.test(url);
}

function isSafeOrigin(origin: string): boolean {
  return /^https?:\/\/[a-zA-Z0-9._:-]+$/.test(origin);
}

/**
 * Builds the strict opaque-origin `srcDoc` HTML for a single sandboxed block.
 * Exported for deterministic verification of CSP, WebRTC removal, and zero same-origin privileges.
 */
export function buildSandboxSrcDoc(params: {
  origin: string;
  kitUrl: string;
  scriptUrl: string;
  channelToken: string;
  blockId: string;
  workshopId: string;
  moduleSlug: string;
  version: number;
  props: Record<string, unknown>;
  theme: Theme;
  themeVars: Record<string, string>;
  filters: WorkshopFilterState;
}): string {
  const safeOrigin = isSafeOrigin(params.origin) ? params.origin : "";
  const cspScriptSrc = safeOrigin ? `'unsafe-inline' ${safeOrigin}` : `'unsafe-inline'`;
  const csp = [
    "default-src 'none'",
    "connect-src 'none'",
    "img-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "style-src 'unsafe-inline'",
    `script-src ${cspScriptSrc}`,
  ].join("; ");

  const configJson = escapeInlineScriptJson({
    kitUrl: safeOrigin ? `${safeOrigin}${params.kitUrl}` : params.kitUrl,
    scriptUrl: safeOrigin ? `${safeOrigin}${params.scriptUrl}` : params.scriptUrl,
    token: params.channelToken,
    blockId: params.blockId,
    workshopId: params.workshopId,
    moduleSlug: params.moduleSlug,
    version: params.version,
    props: params.props,
    theme: params.theme,
    themeVars: params.themeVars,
    filters: params.filters,
  });

  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--surface);
      color: var(--ink);
      font-family: var(--font-sans, system-ui, sans-serif);
      font-size: 14px;
      font-weight: 400;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    #workshop-root {
      padding: 4px;
      min-height: 48px;
      width: 100%;
    }
    .wk-err {
      border: 1px solid var(--border);
      border-left: 3px solid var(--err, var(--red));
      border-radius: 10px;
      padding: 12px;
      font-family: var(--font-mono, monospace);
      font-size: 12px;
      font-weight: 400;
      color: var(--ink);
      background: var(--surface);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
  </style>
</head>
<body>
  <div id="workshop-root"></div>
  <script type="module">
    (function lockDownSandbox() {
      for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"]) {
        try { delete globalThis[name]; } catch {}
        try {
          Object.defineProperty(globalThis, name, {
            value: undefined,
            writable: false,
            configurable: false,
            enumerable: false,
          });
        } catch {}
      }
    })();

    const CFG = ${configJson};
    const rootEl = document.getElementById("workshop-root");
    const pendingData = new Map();
    let reqSeq = 0;
    let currentProps = CFG.props || {};
    let currentTheme = { theme: CFG.theme, vars: CFG.themeVars || {} };
    let currentFilters = CFG.filters || {};
    let loadedKit = null;
    let loadedBlock = null;

    function postToHost(payload) {
      window.parent.postMessage({ ...payload, token: CFG.token, blockId: CFG.blockId }, "*");
    }

    function applyThemeLocally(vars) {
      if (!vars || typeof vars !== "object") return;
      const st = document.documentElement.style;
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") {
          st.setProperty(k, v);
        }
      }
    }
    applyThemeLocally(currentTheme.vars);

    function showError(msg) {
      while (rootEl.firstChild) rootEl.removeChild(rootEl.firstChild);
      const box = document.createElement("div");
      box.className = "wk-err";
      box.textContent = String(msg || "Blokkfeil");
      rootEl.appendChild(box);
    }

    function sendResize() {
      const h = Math.max(64, Math.ceil(document.documentElement.scrollHeight));
      postToHost({ type: "workshop:resize", height: h });
    }

    window.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.altKey && e.shiftKey && String(e.key || "").toLowerCase() === "r") {
        e.preventDefault();
        postToHost({ type: "workshop:emergency-safe-mode" });
      }
    }, true);

    window.addEventListener("message", (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== "object" || msg.token !== CFG.token) return;
      if (msg.type === "workshop:data-response") {
        const entry = pendingData.get(msg.reqId);
        if (!entry) return;
        pendingData.delete(msg.reqId);
        if (msg.error) entry.reject(new Error(String(msg.error)));
        else entry.resolve(Array.isArray(msg.results) ? msg.results : []);
        return;
      }
      if (msg.type === "workshop:update") {
        let needsRender = false;
        if (msg.themeVars && typeof msg.themeVars === "object") {
          currentTheme = { theme: msg.theme || currentTheme.theme, vars: msg.themeVars };
          applyThemeLocally(msg.themeVars);
          if (loadedKit && typeof loadedKit.applyThemeVars === "function") {
            loadedKit.applyThemeVars(msg.themeVars);
          }
        }
        if (msg.filters && JSON.stringify(msg.filters) !== JSON.stringify(currentFilters)) {
          currentFilters = msg.filters;
          needsRender = true;
        }
        if (msg.props && JSON.stringify(msg.props) !== JSON.stringify(currentProps)) {
          currentProps = msg.props;
          needsRender = true;
        }
        if (needsRender && loadedBlock) {
          void renderBlock();
        }
      }
    });

    function createCtx() {
      return Object.freeze({
        blockId: CFG.blockId,
        workshopId: CFG.workshopId,
        moduleSlug: CFG.moduleSlug,
        version: CFG.version,
        props: Object.freeze({ ...currentProps }),
        theme: Object.freeze({ theme: currentTheme.theme, vars: Object.freeze({ ...currentTheme.vars }) }),
        filters: Object.freeze({ ...currentFilters }),
        fetchData(requests) {
          return new Promise((resolve, reject) => {
            const reqId = "req-" + (++reqSeq);
            const timer = setTimeout(() => {
              pendingData.delete(reqId);
              reject(new Error("Databro-tidsavbrudd"));
            }, 6000);
            pendingData.set(reqId, {
              resolve: (val) => { clearTimeout(timer); resolve(val); },
              reject: (err) => { clearTimeout(timer); reject(err); },
            });
            postToHost({ type: "workshop:data-request", reqId, requests });
          });
        },
        emitFilter(next) {
          if (next && typeof next === "object") {
            currentFilters = { ...currentFilters, ...next };
            postToHost({ type: "workshop:emit-filter", filters: next });
          }
        },
        async runCommand(command, payload) {
          const active = Boolean(navigator.userActivation && navigator.userActivation.isActive);
          postToHost({
            type: "workshop:run-command",
            command: String(command || ""),
            payload: payload && typeof payload === "object" ? payload : {},
            userActivated: active,
          });
        },
      });
    }

    async function renderBlock() {
      if (!loadedBlock || typeof loadedBlock.render !== "function") return;
      try {
        await loadedBlock.render(rootEl, createCtx());
        requestAnimationFrame(() => {
          const issues = loadedKit && typeof loadedKit.lintDomDesign === "function"
            ? loadedKit.lintDomDesign(rootEl)
            : [];
          const clean = issues.length === 0;
          postToHost({
            type: "workshop:render-report",
            report: {
              blockId: CFG.blockId,
              moduleSlug: CFG.moduleSlug,
              moduleVersion: CFG.version,
              ok: clean,
              issues,
              error: null,
              snapshot: {
                childCount: rootEl.childElementCount,
                scrollWidth: rootEl.scrollWidth,
                clientWidth: rootEl.clientWidth,
                scrollHeight: rootEl.scrollHeight,
              },
            },
          });
          sendResize();
        });
      } catch (err) {
        const msg = err && err.message ? String(err.message) : String(err);
        showError("Kjøretidsfeil i modul " + CFG.moduleSlug + " v" + CFG.version + ": " + msg);
        postToHost({
          type: "workshop:render-report",
          report: {
            blockId: CFG.blockId,
            moduleSlug: CFG.moduleSlug,
            moduleVersion: CFG.version,
            ok: false,
            issues: [{ kind: "script-error", message: msg }],
            error: { message: msg },
            snapshot: null,
          },
        });
        sendResize();
      }
    }

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => sendResize());
      ro.observe(rootEl);
    }

    window.addEventListener("error", (ev) => {
      const msg = ev && ev.message ? String(ev.message) : "Ukjent skriptfeil";
      showError(msg);
      postToHost({
        type: "workshop:render-report",
        report: {
          blockId: CFG.blockId,
          moduleSlug: CFG.moduleSlug,
          moduleVersion: CFG.version,
          ok: false,
          issues: [{ kind: "script-error", message: msg }],
          error: { message: msg, line: ev.lineno || undefined, column: ev.colno || undefined },
          snapshot: null,
        },
      });
    });

    (async function boot() {
      try {
        globalThis.__LIFEOS_WORKSHOP_SDK__ = Object.freeze({
          defineBlock(def) { return def; },
        });
        const kitMod = await import(CFG.kitUrl);
        loadedKit = kitMod.default || kitMod;
        if (loadedKit && typeof loadedKit.applyThemeVars === "function") {
          loadedKit.applyThemeVars(currentTheme.vars);
        }
        const blockMod = await import(CFG.scriptUrl);
        loadedBlock = blockMod.default || blockMod;
        await renderBlock();
      } catch (err) {
        const msg = err && err.message ? String(err.message) : String(err);
        showError("Kunne ikke laste modul " + CFG.moduleSlug + ": " + msg);
        postToHost({
          type: "workshop:render-report",
          report: {
            blockId: CFG.blockId,
            moduleSlug: CFG.moduleSlug,
            moduleVersion: CFG.version,
            ok: false,
            issues: [{ kind: "script-error", message: msg }],
            error: { message: msg },
            snapshot: null,
          },
        });
        sendResize();
      }
    })();
  </script>
</body>
</html>`;
}

// ── WorkshopSandboxFrame Component ───────────────────────────────────────────

export interface WorkshopSandboxFrameProps {
  workshopId: string;
  block: WorkshopBlockNode;
  moduleRecord?: WorkshopModuleRecord | null;
  filters: WorkshopFilterState;
  safeMode: boolean;
  readOnly?: boolean;
  minHeight?: number;
  onEmitFilter?: (next: Partial<WorkshopFilterState>) => void;
  onRunCommand?: (command: string, payload: Record<string, unknown>) => void;
  onRenderReport?: (report: WorkshopRenderReportPayload) => void;
  onRestoreGoodVersion?: (slug: string) => void;
  onEmergencySafeMode?: () => void;
}

export function WorkshopSandboxFrame({
  workshopId,
  block,
  moduleRecord,
  filters,
  safeMode,
  readOnly = false,
  minHeight = 120,
  onEmitFilter,
  onRunCommand,
  onRenderReport,
  onRestoreGoodVersion,
  onEmergencySafeMode,
}: WorkshopSandboxFrameProps) {
  const theme = useTheme();
  const rawId = useId();
  const channelToken = useMemo(() => `wk-${block.id}-${rawId.replace(/[^a-zA-Z0-9]/g, "")}`, [block.id, rawId]);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const callTimestampsRef = useRef<number[]>([]);
  const [frameHeight, setFrameHeight] = useState(minHeight);
  const [latestIssues, setLatestIssues] = useState<WorkshopRenderIssue[]>([]);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const validScript = Boolean(moduleRecord && isSafeSignedScriptUrl(moduleRecord.scriptUrl));
  const scriptKey = validScript && moduleRecord
    ? `${moduleRecord.slug}@${moduleRecord.activeVersion}:${moduleRecord.contentSha256}`
    : "";

  const srcDoc = useMemo(() => {
    if (safeMode || !origin || !validScript || !moduleRecord) return "";
    return buildSandboxSrcDoc({
      origin,
      kitUrl: "/api/workshop/kit.js",
      scriptUrl: moduleRecord.scriptUrl,
      channelToken,
      blockId: block.id,
      workshopId,
      moduleSlug: moduleRecord.slug,
      version: moduleRecord.activeVersion,
      props: block.props ?? {},
      theme,
      themeVars: collectSandboxThemeVars(),
      filters,
    });
    // Re-generate srcDoc only when module script version, safeMode, origin, or block identity changes.
    // Live theme/filter/props updates flow via postMessage below to avoid unnecessary remounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeMode, origin, validScript, scriptKey, channelToken, block.id, workshopId]);

  // Push live theme, filter, and props updates into running iframe without remounting
  useEffect(() => {
    if (safeMode || !validScript) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: "workshop:update",
        token: channelToken,
        theme,
        themeVars: collectSandboxThemeVars(),
        filters,
        props: block.props ?? {},
      },
      "*",
    );
  }, [safeMode, validScript, theme, filters, block.props, channelToken]);

  // Parent-side postMessage bridge
  useEffect(() => {
    if (safeMode || !validScript) return;
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.token !== channelToken) return;

      if (data.type === "workshop:resize" && typeof data.height === "number") {
        const clamped = Math.max(minHeight, Math.min(1200, Math.ceil(data.height)));
        setFrameHeight(clamped);
        return;
      }

      if (data.type === "workshop:emergency-safe-mode") {
        onEmergencySafeMode?.();
        return;
      }

      if (data.type === "workshop:emit-filter" && data.filters && typeof data.filters === "object") {
        onEmitFilter?.(data.filters as Partial<WorkshopFilterState>);
        return;
      }

      if (data.type === "workshop:run-command") {
        if (data.userActivated === true && !readOnly && typeof data.command === "string") {
          onRunCommand?.(
            data.command,
            data.payload && typeof data.payload === "object"
              ? (data.payload as Record<string, unknown>)
              : {},
          );
        }
        return;
      }

      if (data.type === "workshop:render-report" && data.report && typeof data.report === "object") {
        const rep = data.report as WorkshopRenderReportPayload;
        setLatestIssues(Array.isArray(rep.issues) ? rep.issues : []);
        onRenderReport?.(rep);
        return;
      }

      if (data.type === "workshop:data-request" && typeof data.reqId === "string") {
        const reqId = data.reqId;
        const win = iframeRef.current?.contentWindow;
        const now = Date.now();
        callTimestampsRef.current = callTimestampsRef.current.filter((t) => now - t < 10_000);
        if (callTimestampsRef.current.length >= 20) {
          win?.postMessage(
            {
              type: "workshop:data-response",
              token: channelToken,
              reqId,
              error: "Rate-limit overskredet for blokkdatabro (maks 20 kall per 10s).",
            },
            "*",
          );
          return;
        }
        callTimestampsRef.current.push(now);

        const requests = Array.isArray(data.requests) ? data.requests.slice(0, 12) : [];
        void fetch(`/api/workshop/${encodeURIComponent(workshopId)}/data`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requests }),
        })
          .then(async (res) => {
            const json = (await res.json().catch(() => null)) as
              | { results?: unknown[]; message?: string }
              | null;
            if (!res.ok) {
              throw new Error(json?.message ?? `Databro feilet (HTTP ${res.status})`);
            }
            iframeRef.current?.contentWindow?.postMessage(
              {
                type: "workshop:data-response",
                token: channelToken,
                reqId,
                results: json?.results ?? [],
              },
              "*",
            );
          })
          .catch((err) => {
            iframeRef.current?.contentWindow?.postMessage(
              {
                type: "workshop:data-response",
                token: channelToken,
                reqId,
                error: err instanceof Error ? err.message : "Databrofeil",
              },
              "*",
            );
          });
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    safeMode,
    validScript,
    channelToken,
    workshopId,
    minHeight,
    readOnly,
    onEmitFilter,
    onRunCommand,
    onRenderReport,
    onEmergencySafeMode,
  ]);

  // SAFE MODE (`?safe=1`): strictly render ZERO <iframe> elements!
  if (safeMode) {
    const canRestore =
      Boolean(moduleRecord) &&
      moduleRecord!.goodVersion !== null &&
      moduleRecord!.activeVersion !== moduleRecord!.goodVersion;

    return (
      <div
        data-workshop-safe-block={block.id}
        className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-4 flex flex-col gap-2.5"
        style={{ borderLeft: "3px solid var(--warn)" }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} />
            <span className="text-[13px] font-medium text-ink-1">
              Trygg modus — sandkasse ikke lastet (0 iframes)
            </span>
          </div>
          {moduleRecord && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Pill dim="neutral">aktiv v{moduleRecord.activeVersion}</Pill>
              <Pill dim={moduleRecord.goodVersion !== null ? "ok" : "warn"}>
                godkjent {moduleRecord.goodVersion !== null ? `v${moduleRecord.goodVersion}` : "ingen"}
              </Pill>
            </div>
          )}
        </div>

        <div className="mono text-[12px] text-ink-2 break-words">
          Blokk: {block.id} · Modul: {block.module}
          {moduleRecord?.readonly ? " (skrivebeskyttet startmodul)" : " (egendefinert modul)"}
        </div>

        {block.props && Object.keys(block.props).length > 0 && (
          <pre className="p-2.5 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 whitespace-pre-wrap break-words">
            {JSON.stringify(block.props, null, 2)}
          </pre>
        )}

        {!readOnly && canRestore && onRestoreGoodVersion && moduleRecord && (
          <div>
            <button
              type="button"
              onClick={() => onRestoreGoodVersion(moduleRecord.slug)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer hover:opacity-90"
            >
              <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Gjenopprett siste fungerende versjon (v{moduleRecord.goodVersion})</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  // Missing or invalid signed script URL
  if (!validScript || !moduleRecord) {
    return (
      <div
        role="alert"
        className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-4 text-[13px] text-ink-2"
        style={{ borderLeft: "3px solid var(--err)" }}
      >
        <div className="flex items-center gap-2 text-ink-1 font-medium mb-1">
          <Marker dim="err" />
          <span>Signert modulskript mangler for «{block.module}»</span>
        </div>
        <p>Modulen kunne ikke verifiseres mot serverens signerte versjonsregister.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 min-w-0">
      {srcDoc ? (
        <iframe
          ref={iframeRef}
          key={scriptKey}
          title={block.title || `${moduleRecord.name} (${block.id})`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="w-full rounded-[8px] border-0 bg-[color:var(--surface)] block"
          style={{ height: `${frameHeight}px`, minHeight: `${minHeight}px` }}
        />
      ) : (
        <div className="mono text-[12px] text-ink-3 py-4">Forbereder sandkasse…</div>
      )}

      {/* Runtime design-lint issues reported by the sandbox (`F-128`) */}
      {latestIssues.length > 0 && (
        <div
          role="status"
          className="px-3 py-2 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-1"
          style={{ borderLeft: "3px solid var(--warn)" }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mono text-[12px] text-ink-1">
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} strokeWidth={1.5} />
              <span>Design-lint ({latestIssues.length} funn — good_version fremmes ikke)</span>
            </span>
            {!readOnly &&
              moduleRecord.goodVersion !== null &&
              moduleRecord.activeVersion !== moduleRecord.goodVersion &&
              onRestoreGoodVersion && (
                <button
                  type="button"
                  onClick={() => onRestoreGoodVersion(moduleRecord.slug)}
                  className="px-2 py-0.5 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                >
                  Gjenopprett v{moduleRecord.goodVersion}
                </button>
              )}
          </div>
          <ul className="mono text-[12px] text-ink-2 space-y-0.5 pl-4 list-disc">
            {latestIssues.slice(0, 5).map((iss, idx) => (
              <li key={idx} className="break-words">
                [{iss.kind}] {iss.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export default WorkshopSandboxFrame;
