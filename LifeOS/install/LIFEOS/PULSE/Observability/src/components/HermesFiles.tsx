"use client";

/**
 * Hermes core files — read and edit the sidecar's brain from Pulse.
 *
 * The three planes are rendered as three panels because they are governed
 * differently, and a flat file list would hide that: `source` is the principal's
 * content and the real lever, `runtime` is the mounted install (mostly generated,
 * therefore read-only here), `code` ships publicly and refuses writes that carry
 * a home path or a credential.
 *
 * Generated files are shown, never edited. A hand edit to SOUL.md survives until
 * the next mount, so offering the edit would be offering an undo the operator
 * doesn't know is coming — the row links to its sources instead.
 *
 * Server contract: `LIFEOS/PULSE/modules/hermes.ts`.
 */

import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { localApiCall } from "@/lib/local-api";
import {
  Panel,
  PanelHeader,
  Pill,
  ColumnTip,
  InfoTip,
  TechDetailsModal,
} from "@/components/ui/chrome";
import {
  Lock, RefreshCw, Save, X, ChevronRight, ChevronDown, AlertTriangle,
} from "lucide-react";

// ── Types (mirror modules/hermes.ts) ──

type Plane = "runtime" | "source" | "code";

export interface HermesFileEntry {
  id: string;
  label: string;
  plane: Plane;
  language: string;
  role: string;
  displayPath: string;
  exists: boolean;
  sealed: boolean;
  editable: boolean;
  generatedBy: string | null;
  sourceIds: string[];
  bytes: number | null;
  lines: number | null;
  modified: string | null;
}

interface HermesOverview {
  health: {
    status: "absent" | "down" | "flapping" | "degraded" | "up";
    summary: string;
    installed: boolean;
  } | null;
  hermesHome: string;
  mount: { stale: boolean; detail: string; probed: boolean };
  files: HermesFileEntry[];
  planes: Record<Plane, string>;
}

// ── Guard friction (mirrors LIFEOS/HERMES/LogAnalysis.ts) ──

interface GuardFinding {
  kind: string;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  count: number;
  recommendation: string;
}

interface GuardLogAnalysis {
  available: boolean;
  windowDays: number;
  totalBlocks: number;
  lastTs: string | null;
  byClass: Record<string, number>;
  byDay: Array<{ day: string; total: number; taint: number; other: number }>;
  topRules: Array<{ rule: string; cls: string; count: number; lastTs: string }>;
  taintSources: Array<{ source: string; count: number; zeroShape: number }>;
  findings: GuardFinding[];
}

const SEVERITY_DIM: Record<string, "err" | "warn" | "neutral"> = { high: "err", medium: "warn", low: "neutral" };

/**
 * The guard's audit trail, analyzed — which blocks are protection and which are
 * friction. This panel is the improvement loop the principal asked for: every
 * refused call is classified, retry loops and zero-evidence taints surface as
 * findings, and each finding names its deterministic next step.
 */
function GuardFrictionPanel() {
  const { data } = useQuery<GuardLogAnalysis>({
    queryKey: ["hermes-log-analysis"],
    queryFn: () => localApiCall("/api/hermes/log-analysis?days=14"),
    refetchInterval: 120_000,
  });

  if (!data || !data.available) return null;

  const classes = Object.entries(data.byClass).sort(([, a], [, b]) => b - a);
  const maxDay = Math.max(1, ...data.byDay.map((d) => d.total));

  const inlineCode =
    "mono text-[12px] px-1.5 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1";

  return (
    <Panel>
      <PanelHeader
        title={
          <span className="inline-flex items-center gap-1.5">
            <span>Guard friction</span>
            <InfoTip
              size="sm"
              title="Guard friction"
              text="Classifies every refused tool call over the window to separate real protection from noisy rules or retry loops."
            />
          </span>
        }
        meta={<span className="whitespace-nowrap">{data.totalBlocks} blocks · {data.windowDays}d</span>}
      />
      <div className="text-[12px] text-ink-3 mb-3 leading-relaxed">
        Every tool call the guard refused, classified from <code className={inlineCode}>blocked.jsonl</code>. Findings
        below are deterministic — retry loops, zero-evidence taints, and rules hot enough to be misshapen.
      </div>

      <div className="flex items-center gap-2 flex-wrap mb-4">
        {classes.map(([cls, n]) => (
          <Pill key={cls} dim={cls === "taint" ? "warn" : cls === "credential" ? "ok" : "neutral"}>
            {cls} {n}
          </Pill>
        ))}
      </div>

      {data.byDay.length > 1 && (
        <div className="mb-4">
          <div className="flex items-end gap-[3px] h-16 border-b border-line-2">
            {data.byDay.map((d) => (
              <div key={d.day} className="flex-1 h-full flex flex-col justify-end" title={`${d.day}: ${d.total} (${d.taint} taint)`}>
                {d.taint > 0 && (
                  <div
                    style={{
                      height: `${(d.taint / maxDay) * 100}%`,
                      border: "1px solid var(--primary)",
                      background: "var(--primary-soft)",
                    }}
                  />
                )}
                {d.other > 0 && (
                  <div style={{ height: `${(d.other / maxDay) * 100}%`, border: "1px solid var(--border-strong)" }} />
                )}
              </div>
            ))}
          </div>
          <div className="flex items-center gap-4 mt-2 mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            <span className="flex items-center gap-1.5">
              <span className="fig-key" style={{ color: "var(--primary)" }} aria-hidden />
              taint
            </span>
            <span className="flex items-center gap-1.5">
              <span className="fig-key" aria-hidden />
              other
            </span>
          </div>
        </div>
      )}

      {data.findings.length === 0 ? (
        <div className="flex items-center gap-2 text-[12px] text-ink-2">
          <span className="fig-key" style={{ color: "var(--ok)" }} aria-hidden /> No friction findings in the window — remaining blocks look like real protection.
        </div>
      ) : (
        <div className="space-y-2">
          {data.findings.map((f) => (
            <div key={`${f.kind}-${f.title}`} className="p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]">
              <div className="flex items-center gap-2 flex-wrap">
                <Pill dim={SEVERITY_DIM[f.severity] ?? "neutral"}>{f.severity}</Pill>
                <span className="text-[13px] font-medium text-ink-1">{f.title}</span>
                <span className="text-[12px] text-ink-3 mono">×{f.count}</span>
              </div>
              <div className="mt-1 text-[13px] text-ink-2">{f.detail}</div>
              <div className="mt-1 text-[12px] text-ink-3 flex items-start gap-1.5">
                <ChevronRight className="w-3.5 h-3.5 mt-[2px] shrink-0" strokeWidth={1.5} />
                <span>{f.recommendation}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {data.topRules.length > 0 && (
        <details className="mt-4">
          <summary className="text-[12px] text-ink-3 hover:text-ink-1 cursor-pointer select-none">Top rules by hits</summary>
          <table className="mt-2 w-full text-[12px]">
            <thead>
              <tr className="border-b border-line-2 text-left label-caps text-ink-3">
                <th className="py-1.5 pr-3 font-normal">
                  <ColumnTip label="Rule" tip="Guard rule identifier that triggered the block." />
                </th>
                <th className="py-1.5 pr-3 font-normal">
                  <ColumnTip label="Class" tip="Block category (taint, credential, policy, etc.)." />
                </th>
                <th className="py-1.5 text-right font-normal">
                  <ColumnTip label="Hits" align="right" tip="Number of refused calls matching this rule in the window." />
                </th>
              </tr>
            </thead>
            <tbody>
              {data.topRules.map((r) => (
                <tr key={r.rule} className="border-t border-line-1">
                  <td className="py-1.5 pr-3 mono break-all text-ink-1">{r.rule}</td>
                  <td className="py-1.5 pr-3 text-ink-3 whitespace-nowrap">{r.cls}</td>
                  <td className="py-1.5 text-right mono text-ink-2">{r.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </Panel>
  );
}

const PLANE_META: Record<Plane, { title: string }> = {
  source: { title: "Source · what the soul is rendered from" },
  runtime: { title: "Runtime · the mounted install" },
  code: { title: "Code · install-generic, ships publicly" },
};

const PLANE_ORDER: Plane[] = ["source", "runtime", "code"];

function formatBytes(n: number | null): string {
  if (n === null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  const mins = Math.round((Date.now() - then) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 48) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

// ── One file row, expand-to-edit ──

function FileRow({
  file,
  open,
  onToggle,
  byId,
  onJump,
}: {
  file: HermesFileEntry;
  open: boolean;
  onToggle: () => void;
  byId: Map<string, HermesFileEntry>;
  onJump: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const { data, isLoading } = useQuery<{ content: string; meta: HermesFileEntry }>({
    queryKey: ["hermes-file", file.id],
    queryFn: () => localApiCall(`/api/hermes/file/${encodeURIComponent(file.id)}`),
    enabled: open && !file.sealed && file.exists,
    refetchOnWindowFocus: false,
  });

  // The draft is seeded once per open, from whatever the server last returned.
  // Re-seeding on every render would fight the operator's cursor.
  useEffect(() => {
    if (open && data && draft === null) setDraft(data.content);
    if (!open) {
      setDraft(null);
      setError(null);
      setSaved(false);
    }
  }, [open, data, draft]);

  const save = useMutation({
    mutationFn: (content: string) =>
      localApiCall(`/api/hermes/file/${encodeURIComponent(file.id)}`, {
        method: "PUT",
        body: JSON.stringify({ content }),
      }),
    onSuccess: () => {
      setError(null);
      setSaved(true);
      queryClient.invalidateQueries({ queryKey: ["hermes-file", file.id] });
      queryClient.invalidateQueries({ queryKey: ["hermes-overview"] });
      setTimeout(() => setSaved(false), 2500);
    },
    onError: (err: Error) => setError(err.message || "Save failed"),
  });

  const dirty = draft !== null && data !== undefined && draft !== data.content;
  const statusColor = !file.exists ? "var(--ink-3)" : file.sealed ? "var(--warn)" : file.editable ? "var(--ok)" : "var(--ink-2)";
  const inlineCode =
    "mono text-[12px] px-1.5 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1";

  return (
    <div className="border-b border-line-2 last:border-0">
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-center gap-3 py-2.5 px-1 text-left hover:bg-surface-3 rounded-[10px] transition-colors"
      >
        {open ? <ChevronDown className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} /> : <ChevronRight className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />}
        <span className="fig-key is-round" style={{ color: statusColor }} aria-hidden />
        <span className="text-[13px] mono text-ink-1 shrink-0">{file.label}</span>
        {file.sealed && (
          <span className="flex items-center gap-1 mono text-[12px] uppercase tracking-[0.06em] text-ink-3 shrink-0">
            <Lock className="w-3 h-3" strokeWidth={1.5} /> sealed
          </span>
        )}
        {file.generatedBy && !file.sealed && (
          <span className="mono text-[12px] uppercase tracking-[0.06em] text-ink-3 shrink-0">generated</span>
        )}
        <span className="text-[12px] text-ink-3 flex-1 min-w-0 break-words">{file.role}</span>
        <span className="text-[12px] mono text-ink-3 shrink-0 whitespace-nowrap w-16 text-right">
          {file.lines !== null ? `${file.lines} ln` : formatBytes(file.bytes)}
        </span>
        <span className="text-[12px] mono text-ink-3 shrink-0 whitespace-nowrap w-20 text-right">{formatWhen(file.modified)}</span>
      </button>

      {open && (
        <div className="pb-4 pl-7 pr-1 space-y-2.5">
          <div className="text-[12px] mono text-ink-3 break-all">{file.displayPath}</div>

          {!file.exists && <div className="text-[12px] text-ink-3">Not present on disk.</div>}

          {file.sealed && (
            <div className="text-[12px] text-ink-2 flex items-start gap-2">
              <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0 text-ink-3" strokeWidth={1.5} />
              <span>
                Credential material. Listed here so you know it exists, never read into the dashboard.
                Edit it in a terminal.
              </span>
            </div>
          )}

          {file.generatedBy && !file.sealed && (
            <div className="text-[12px] text-ink-2 flex items-start gap-2 leading-relaxed">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-ink-3" strokeWidth={1.5} />
              <span>
                Written by <code className={inlineCode}>{file.generatedBy}</code>. A hand edit here lasts until the next mount.
                {file.sourceIds.length > 0 && (
                  <>
                    {" "}Edit its sources:{" "}
                    {file.sourceIds.map((sid, i) => {
                      const src = byId.get(sid);
                      if (!src) return null;
                      return (
                        <span key={sid}>
                          {i > 0 && ", "}
                          <button
                            type="button"
                            onClick={() => onJump(sid)}
                            className="mono underline decoration-dotted hover:text-ink-1 cursor-pointer"
                          >
                            {src.label}
                          </button>
                        </span>
                      );
                    })}
                  </>
                )}
              </span>
            </div>
          )}

          {file.plane === "code" && file.editable && (
            <div className="text-[12px] text-ink-3">
              Ships publicly — a save carrying a home path or a credential is refused.
            </div>
          )}

          {!file.sealed && file.exists && (
            <>
              {isLoading && <div className="text-[12px] text-ink-3">Loading…</div>}
              {draft !== null && (
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  readOnly={!file.editable}
                  spellCheck={false}
                  className="w-full mono text-[12px] leading-[1.55] p-3 rounded-[10px] bg-transparent border border-[color:var(--border)] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                  style={{ minHeight: "22rem", resize: "vertical" }}
                />
              )}
              {error && (
                <div className="flex items-start gap-2 text-[12px] text-ink-1">
                  <span className="fig-key mt-[5px]" style={{ color: "var(--err)" }} aria-hidden />
                  <span>{error}</span>
                </div>
              )}
              {file.editable && draft !== null && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!dirty || save.isPending}
                    onClick={() => save.mutate(draft)}
                    className="flex items-center gap-1.5 text-[12px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Save className="w-3.5 h-3.5" strokeWidth={1.5} /> {save.isPending ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    disabled={!dirty}
                    onClick={() => data && setDraft(data.content)}
                    className="flex items-center gap-1.5 text-[12px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.5} /> Revert
                  </button>
                  {dirty && <span className="text-[12px] text-ink-3">unsaved</span>}
                  {saved && (
                    <span className="flex items-center gap-1.5 text-[12px] text-ink-2">
                      <span className="fig-key" style={{ color: "var(--ok)" }} aria-hidden /> saved · backup kept
                    </span>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── The tab ──

export default function HermesFiles() {
  const queryClient = useQueryClient();
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [remountResult, setRemountResult] = useState<string | null>(null);
  const [mountModalOpen, setMountModalOpen] = useState(false);

  const { data, isLoading } = useQuery<HermesOverview>({
    queryKey: ["hermes-overview"],
    queryFn: () => localApiCall("/api/hermes"),
    refetchInterval: 60_000,
  });

  const remount = useMutation({
    mutationFn: () => localApiCall<{ ok: boolean; output: string; error: string | null }>("/api/hermes/remount", { method: "POST" }),
    onSuccess: (r) => {
      setRemountResult(r.ok ? r.output : (r.error ?? "mount failed"));
      queryClient.invalidateQueries({ queryKey: ["hermes-overview"] });
      queryClient.invalidateQueries({ queryKey: ["hermes-file"] });
    },
    onError: (err: Error) => setRemountResult(err.message || "mount failed"),
  });

  if (isLoading) return <div className="text-[13px] text-ink-3">Loading Hermes core files…</div>;
  if (!data) return <div className="text-[13px] text-ink-3">Hermes file surface unavailable.</div>;

  const byId = new Map(data.files.map((f) => [f.id, f]));
  const inlineCode =
    "mono text-[12px] px-1.5 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1";

  function jump(id: string) {
    setOpenFile(id);
    // The panels are ordered source → runtime → code, so a jump from a generated
    // runtime file scrolls up. Without this the row opens off-screen.
    requestAnimationFrame(() => {
      document.getElementById(`hermes-file-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  return (
    <div className="space-y-6">
      {/* Mount state — the one thing that makes every other row trustworthy. */}
      <Panel>
        <PanelHeader
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>Mount</span>
              <InfoTip
                size="sm"
                title="Hermes mount state"
                text="Checks whether generated runtime files match their editable source files. Re-mount regenerates runtime files cleanly."
              />
            </span>
          }
          meta={<span className="break-all">{data.hermesHome}</span>}
          actions={
            <div className="flex items-center gap-2">
              {data.mount.detail && (
                <button
                  type="button"
                  onClick={() => setMountModalOpen(true)}
                  className="text-[12px] mono px-2.5 py-1.5 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] transition-colors cursor-pointer"
                >
                  Mount log
                </button>
              )}
              <button
                type="button"
                disabled={remount.isPending || !data.health?.installed}
                onClick={() => remount.mutate()}
                className="flex items-center gap-1.5 text-[12px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${remount.isPending ? "animate-spin" : ""}`} strokeWidth={1.5} />
                {remount.isPending ? "Mounting…" : "Re-mount"}
              </button>
            </div>
          }
        />
        <div className="flex items-center gap-3 flex-wrap">
          <Pill dim={data.mount.stale ? "warn" : data.mount.probed ? "ok" : "neutral"}>
            {data.mount.stale ? "stale" : data.mount.probed ? "current" : "unprobed"}
          </Pill>
          <span className="text-[13px] text-ink-2">
            {data.mount.stale ? (
              <>
                <code className={inlineCode}>SOUL.md</code> or <code className={inlineCode}>config.yaml</code> has drifted from its sources — re-mount to regenerate.
              </>
            ) : (
              "Generated files match their sources."
            )}
          </span>
        </div>
        {remountResult && (
          <pre className="mt-3 text-[12px] mono text-ink-2 whitespace-pre-wrap break-words p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]">
            {remountResult}
          </pre>
        )}
      </Panel>

      <TechDetailsModal
        open={mountModalOpen}
        onClose={() => setMountModalOpen(false)}
        title="Hermes Mount Details"
        eyebrow="Runtime Mount"
        summary={`Home directory: ${data.hermesHome}`}
        sections={
          data.mount.detail
            ? [
                {
                  heading: "Probe output",
                  body: "Latest comparison between generated runtime files and their source files.",
                  mono: data.mount.detail,
                },
              ]
            : undefined
        }
      />

      <GuardFrictionPanel />

      {PLANE_ORDER.map((plane) => {
        const files = data.files.filter((f) => f.plane === plane);
        if (files.length === 0) return null;
        const { title } = PLANE_META[plane];
        return (
          <Panel key={plane}>
            <PanelHeader title={title} meta={<span className="whitespace-nowrap">{files.length} files</span>} />
            <div className="text-[13px] text-ink-3 mb-3">{data.planes[plane]}</div>
            <div className="hidden sm:flex items-center gap-3 pb-2 px-1 border-b border-line-2 label-caps text-ink-3">
              <span className="w-[180px] shrink-0">
                <ColumnTip label="File" tip="File name and editability status (green editable, amber sealed, muted read-only)." />
              </span>
              <span className="flex-1 min-w-0">
                <ColumnTip label="Role" tip="How Hermes uses this file at runtime or during mount." />
              </span>
              <span className="w-16 text-right shrink-0">
                <ColumnTip label="Size" align="right" tip="Line count or byte size on disk." />
              </span>
              <span className="w-20 text-right shrink-0">
                <ColumnTip label="Modified" align="right" tip="Time since the file was last written." />
              </span>
            </div>
            <div>
              {files.map((f) => (
                <div key={f.id} id={`hermes-file-${f.id}`}>
                  <FileRow
                    file={f}
                    open={openFile === f.id}
                    onToggle={() => setOpenFile(openFile === f.id ? null : f.id)}
                    byId={byId}
                    onJump={jump}
                  />
                </div>
              ))}
            </div>
          </Panel>
        );
      })}

      <div className="text-[12px] text-ink-3">
        Every save keeps the previous bytes under <code className={inlineCode}>LIFEOS/MEMORY/STATE/hermes-edits/</code>.
      </div>
    </div>
  );
}
