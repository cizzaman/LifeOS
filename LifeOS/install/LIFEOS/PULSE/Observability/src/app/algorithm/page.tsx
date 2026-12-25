"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  FileText,
  RefreshCw,
  X,
} from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  TabBar,
  Pill,
  Marker,
  EmptyState,
  InfoTip,
  PipelineDiagram,
  dimStyle,
  type TabSpec,
  type PipelineStage,
} from "@/components/ui/chrome";
import Md from "@/components/Md";

/**
 * Algorithm tab — the complete thinking chain, visible, summarized, editable.
 * Data: /api/algorithm-tab, /api/algorithm-tab/file, /api/algorithm-tab/doctrine, /api/evals.
 */

type Stage = "context" | "doctrine" | "isa" | "run" | "ondemand";

interface ChainFile {
  id: string;
  name: string;
  rel: string;
  role: string;
  loaded: string;
  stage: Stage;
  editable: boolean;
  kind: "markdown" | "code";
  bytes: number;
  mtime: string | null;
  summary: { markdown: string; generated_at: string; stale: boolean } | null;
}
interface AlgoData {
  generated_at: string;
  version: string;
  claims: { total: number; hook: number; check: number; self: number };
  stages: Stage[];
  chain: ChainFile[];
  versions: { version: string; mtime: string }[];
  summary: { generated_at: string; level: string; stale: boolean; markdown: string } | null;
  generating: boolean;
  errors: Record<string, string> | null;
}
interface FilePayload {
  id: string;
  content: string;
  mtime: string;
  editable: boolean;
}

type TabId = "files" | "how";
const TABS: TabSpec<TabId>[] = [
  { id: "files", label: "Rules & Files" },
  { id: "how", label: "How It Works" },
];

const STAGE_META: Record<Stage, { label: string; desc: string }> = {
  context: { label: "Every turn", desc: "Loaded before the first token — standing context and the hooks that inject it." },
  doctrine: { label: "The Algorithm", desc: "The doctrine itself — versioned, never edited in place — and its full history." },
  isa: { label: "ISA system", desc: "Where 'done' gets written down, synced, committed, and rendered." },
  run: { label: "During a run", desc: "The live layer — nudges and gates that fire while work happens." },
  ondemand: { label: "On demand", desc: "Rule files pulled in when their trigger fires — never resident." },
};

const FLOW: { name: string; desc: string; files: string[] }[] = [
  { name: "Load", desc: "System prompt (constitutional, wins conflicts) + CLAUDE.md imports + hook-injected context and memory.", files: ["system-prompt", "claude-md", "load-context-hook", "load-memory-hook"] },
  { name: "Judge", desc: "Trivial turn or a run? Discovered from the work, never a rubric. A principal depth directive outranks judgment.", files: ["doctrine", "nudge-hook"] },
  { name: "Articulate", desc: "Done gets written down first: an ISA whose claims each name the probe that would falsify them, plus anti-claims.", files: ["isa-format", "isa-skill"] },
  { name: "Climb", desc: "Build against the ISA. Skills, agents, and research as needed; deterministic nudges fire as questions become answerable.", files: ["nudge-hook", "isasync-hook"] },
  { name: "Verify", desc: "No claim closes without tool evidence of the right modality. Hooks block mechanically; 'should work' is forbidden.", files: ["verification-gate", "verification-expanded", "checkpoint-hook"] },
  { name: "Learn", desc: "The run leaves a trail: ISA deltas, reflections, and learnings routed to where they structurally live.", files: ["self-healing", "changelog"] },
  { name: "Respond", desc: "The single output format — answer first, CHANGE/VERIFY evidence when work mutated things. Gated on Stop.", files: ["system-prompt", "format-gate", "stop-gates"] },
];

const pillButton = "mono text-[12px] px-2.5 py-1 rounded-[10px] transition-opacity hover:opacity-80 cursor-pointer";
const REFRESH_MS = 60_000;

function ago(ts: string | null | undefined): string {
  if (!ts) return "—";
  const then = new Date(ts).getTime();
  if (Number.isNaN(then)) return "—";
  const s = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
const kb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)}k` : `${n}`);

export default function AlgorithmPage() {
  const [data, setData] = useState<AlgoData | null>(null);
  const [evals, setEvals] = useState<{ suite: string; passed: boolean; pass_to_k: number; cases: unknown[] }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>("files");

  // files state
  const [selectedId, setSelectedId] = useState<string>("doctrine");
  const [file, setFile] = useState<FilePayload | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [rawView, setRawView] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // doctrine-specific state
  const [doctrineVersion, setDoctrineVersion] = useState<string | null>(null);
  const [docBump, setDocBump] = useState<"patch" | "feature">("patch");
  const [docNote, setDocNote] = useState("");

  const [regenerating, setRegenerating] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  const load = useCallback(() => {
    fetch("/api/algorithm-tab")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => { setData(d); setError(null); })
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    const loadEvals = () =>
      fetch("/api/evals")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => setEvals(d?.suites ?? []))
        .catch(() => {});
    loadEvals();
    const t = setInterval(loadEvals, REFRESH_MS);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const h = window.location.hash.replace("#", "");
    if (h === "how") setTab("how");
    else if (h) { setSelectedId(h); setTab("files"); }
  }, []);

  const switchTab = (t: TabId) => {
    setTab(t);
    window.history.replaceState(null, "", t === "files" ? window.location.pathname : "#how");
  };

  const isDoctrine = selectedId === "doctrine";

  const loadFile = useCallback((id: string, version?: string | null) => {
    setFileLoading(true);
    const qs = version ? `?id=${id}&version=${version}` : `?id=${id}`;
    return fetch(`/api/algorithm-tab/file${qs}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .finally(() => setFileLoading(false));
  }, []);

  useEffect(() => {
    if (tab !== "files") return;
    setEditing(false);
    setSaveMsg(null);
    loadFile(selectedId, isDoctrine ? doctrineVersion : null)
      .then(setFile)
      .catch((e) => setSaveMsg(String(e?.message ?? e)));
  }, [tab, selectedId, doctrineVersion, isDoctrine, loadFile]);

  const selectedSpec = useMemo(() => data?.chain.find((c) => c.id === selectedId) ?? null, [data, selectedId]);

  const selectFile = (id: string) => {
    if (id !== "doctrine") setDoctrineVersion(null);
    setSelectedId(id);
    setTab("files");
    window.history.replaceState(null, "", `#${id}`);
  };

  const saveInPlace = async () => {
    if (!file) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const r = await fetch("/api/algorithm-tab/file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: selectedId, content: draft, expectedMtime: file.mtime }),
      });
      const out = await r.json();
      if (!r.ok) { setSaveMsg(out.error ?? `HTTP ${r.status}`); return; }
      setSaveMsg(`Saved · commit ${out.commit?.detail ?? "n/a"}`);
      setEditing(false);
      const fresh = await loadFile(selectedId);
      setFile(fresh);
      load();
    } catch (e: unknown) {
      setSaveMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveDoctrine = async () => {
    setSaving(true);
    setSaveMsg(null);
    try {
      const r = await fetch("/api/algorithm-tab/doctrine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: draft, bump: docBump, note: docNote }),
      });
      const out = await r.json();
      if (!r.ok) { setSaveMsg(out.error ?? `HTTP ${r.status}`); return; }
      setSaveMsg(`v${out.previous} → v${out.version} · ${out.commit?.committed ? `commit ${out.commit.detail}` : out.commit?.detail}`);
      setEditing(false);
      setDocNote("");
      setDoctrineVersion(null);
      const fresh = await loadFile("doctrine");
      setFile(fresh);
      load();
    } catch (e: unknown) {
      setSaveMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const regenerate = async () => {
    setRegenerating(true);
    try {
      const r = await fetch("/api/algorithm-tab/summary/regenerate", { method: "POST" });
      if (!r.ok && r.status !== 202) {
        const out = await r.json().catch(() => ({}));
        setError(out.error ?? `regenerate failed: HTTP ${r.status}`);
        setRegenerating(false);
        return;
      }
      const startedAt = Date.now();
      const poll = setInterval(async () => {
        try {
          const d = await fetch("/api/algorithm-tab").then((x) => x.json());
          setData(d);
          if (!d.generating || Date.now() - startedAt > 15 * 60_000) {
            clearInterval(poll);
            pollRef.current = null;
            setRegenerating(false);
          }
        } catch { /* keep polling */ }
      }, 5000);
      pollRef.current = poll;
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
      setRegenerating(false);
    }
  };

  const editorClass =
    "w-full h-[65vh] bg-transparent border border-line-2 rounded-[10px] p-4 text-[13px] leading-relaxed text-ink-1 mono resize-y focus:outline-none focus:border-[color:var(--primary)]";

  const nextPatch = data?.version.replace(/\.(\d+)$/, (_, p) => `.${Number(p) + 1}`);
  const nextFeature = data?.version.replace(/^(\d+)\.(\d+)\..*$/, (_, a, f) => `${a}.${Number(f) + 1}.0`);

  const pipelineStages: PipelineStage[] = useMemo(
    () =>
      FLOW.map((step, i) => ({
        id: step.name.toLowerCase(),
        label: `${i + 1}. ${step.name}`,
        count: step.files.filter((fid) => data?.chain.some((c) => c.id === fid)).length,
        status: i === 4 ? "active" : "ok",
        tip: step.desc,
      })),
    [data]
  );

  return (
    <PageShell className="max-w-[1400px]">
      <PageHeader
        art="algorithm"
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span>Algorithm</span>
            {data && <Pill>v{data.version}</Pill>}
            {data?.generating && (
              <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-3 normal-case tracking-normal">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} /> refreshing explanations…
              </span>
            )}
          </span>
        }
        subtitle="Inspect and edit the rules, hooks, and doctrine that guide how LifeOS thinks."
        help="Browse every file in the thinking chain with auto-generated plain-language summaries, or view the step-by-step execution loop."
        techTitle="Algorithm Chain & Versioning"
        techEyebrow="Thinking Chain"
        techSections={[
          {
            heading: "Auto-Updating Explanations",
            body: "Whenever any file in the thinking chain changes, the server automatically regenerates per-file cards and the plain-language overview so documentation stays current.",
          },
          {
            heading: "Doctrine Versioning Workflow",
            body: "Doctrine edits never overwrite prior history in place — saving writes a new frozen v{next}.md, prepends the changelog entry, updates LATEST, and git-commits all three.",
          },
          {
            heading: "Safe In-Place Edits",
            body: "Markdown files commit to their own repo on save; hook scripts are TypeScript syntax-checked server-side before reaching disk. All writes are mtime conflict-guarded (HTTP 409).",
          },
          {
            heading: "API Surface",
            body: "All editable paths are whitelisted server-side.",
            mono: "GET /api/algorithm-tab\nGET/POST /api/algorithm-tab/file\nPOST /api/algorithm-tab/doctrine\nGET /api/evals",
          },
        ]}
      />

      <TabBar
        tabs={TABS}
        active={tab}
        onChange={switchTab}
        right={
          <div className="flex items-center gap-2 mono text-[12px] text-ink-3">
            <Marker dim={error ? "err" : "ok"} />
            <span className="whitespace-nowrap">
              {error ? "offline" : data ? `updated ${ago(data.generated_at)}` : "loading…"}
            </span>
          </div>
        }
      />

      {error && (
        <div className="flex items-center gap-2 text-ink-2 text-[14px]">
          <Marker dim="err" /> Couldn&apos;t reach the Algorithm API: {error}
        </div>
      )}
      {!data && !error && <div className="text-ink-3 text-[13px]">Loading…</div>}

      {/* ════ RULES & FILES — the primary surface ════ */}
      {data && tab === "files" && (
        <div className="grid lg:grid-cols-[320px_1fr] gap-4 items-start">
          {/* ── the chain, grouped ── */}
          <div className="flex flex-col gap-3">
            {data.stages.map((stage) => {
              const files = data.chain.filter((c) => c.stage === stage);
              if (!files.length) return null;
              const meta = STAGE_META[stage];
              return (
                <div key={stage}>
                  <div className="mb-1.5 px-1 flex items-center gap-1.5">
                    <span className="label-caps">{meta.label}</span>
                    <InfoTip size="sm" title={meta.label} text={meta.desc} label={`About ${meta.label}`} />
                  </div>
                  <Panel className="p-1.5 max-sm:p-1.5 flex flex-col gap-0.5">
                    {files.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => selectFile(f.id)}
                        className={`flex items-center gap-2 text-left px-2.5 py-2 rounded-[10px] border text-[13px] transition-colors cursor-pointer ${
                          selectedId === f.id
                            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                            : "border-transparent text-ink-2 hover:text-ink-1"
                        }`}
                      >
                        {f.kind === "code" ? (
                          <Braces className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                        ) : (
                          <FileText className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                        )}
                        <span className="flex-1 min-w-0 break-words">{f.name}</span>
                        <span className="mono text-[12px] text-ink-3 shrink-0">{kb(f.bytes)}B</span>
                      </button>
                    ))}
                  </Panel>
                </div>
              );
            })}
            <p className="text-[12px] text-ink-3 px-1 leading-relaxed">
              Every file is editable. Hook code is syntax-checked before saving, and doctrine edits cut a new frozen version.
            </p>
          </div>

          {/* ── viewer / editor ── */}
          <div className="flex flex-col gap-3 min-w-0">
            {selectedSpec && (
              <>
                {/* per-file understanding card */}
                <Panel>
                  <PanelHeader
                    title={`${selectedSpec.name} — what this does`}
                    meta={selectedSpec.summary ? `generated ${ago(selectedSpec.summary.generated_at)}` : undefined}
                    actions={
                      selectedSpec.summary?.stale ? (
                        <span className="inline-flex items-center gap-1.5">
                          <Pill dim="warn">refreshing</Pill>
                          <InfoTip
                            size="sm"
                            title="Refreshing summary"
                            text="This file changed since its summary was written. The server regenerates it on the next pass."
                            label="About refreshing summary"
                          />
                        </span>
                      ) : undefined
                    }
                  />
                  <div className="text-[12px] text-ink-3 mb-2 leading-relaxed">
                    {selectedSpec.role} <span className="text-ink-2">Loads: {selectedSpec.loaded}.</span>
                  </div>
                  {selectedSpec.summary ? (
                    <div className="text-[13px] leading-relaxed text-ink-1">
                      <Md content={selectedSpec.summary.markdown} />
                    </div>
                  ) : (
                    <div className="text-[12px] text-ink-3 flex items-center gap-2">
                      <RefreshCw className={`w-3.5 h-3.5 ${data.generating ? "animate-spin" : ""}`} strokeWidth={1.5} />
                      {data.generating
                        ? "writing this file's summary…"
                        : "summary not generated yet — it will appear on the next refresh pass"}
                    </div>
                  )}
                </Panel>

                {/* doctrine version chips */}
                {isDoctrine && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="label-caps mr-1">Versions</span>
                    <InfoTip
                      size="sm"
                      title="Frozen Doctrine Versions"
                      text="Every doctrine edit creates an immutable version snapshot. Select the current version to edit."
                      label="About doctrine versions"
                      className="mr-1"
                    />
                    {data.versions.slice(0, 12).map((v) => {
                      const isCurrent = v.version === data.version;
                      const isViewing = doctrineVersion ? v.version === doctrineVersion : isCurrent;
                      return (
                        <button
                          key={v.version}
                          type="button"
                          onClick={() => setDoctrineVersion(isCurrent ? null : v.version)}
                          className="mono text-[12px] px-2.5 py-0.5 rounded-[10px] transition-colors cursor-pointer"
                          style={dimStyle("neutral", isViewing)}
                        >
                          v{v.version}
                          {isCurrent ? " · current" : ""}
                        </button>
                      );
                    })}
                  </div>
                )}

                <Panel>
                  <PanelHeader
                    title={
                      isDoctrine
                        ? doctrineVersion
                          ? `The Algorithm v${doctrineVersion} — frozen snapshot`
                          : `The Algorithm v${data.version} — live doctrine`
                        : selectedSpec.name
                    }
                    meta={file ? `${selectedSpec.rel} · disk ${ago(file.mtime)}` : selectedSpec.rel}
                    actions={
                      <div className="flex flex-wrap items-center gap-2">
                        {selectedSpec.kind === "markdown" && !editing && (
                          <button
                            type="button"
                            onClick={() => setRawView(!rawView)}
                            className={pillButton}
                            style={dimStyle("neutral", rawView)}
                          >
                            {rawView ? "rendered" : "raw"}
                          </button>
                        )}
                        {!editing && (!isDoctrine || !doctrineVersion) && (
                          <button
                            type="button"
                            onClick={() => {
                              setDraft(file?.content ?? "");
                              setEditing(true);
                              setSaveMsg(null);
                            }}
                            disabled={!file}
                            className={`${pillButton} disabled:opacity-50`}
                            style={dimStyle("neutral", true)}
                          >
                            {isDoctrine ? "edit → new version" : "edit"}
                          </button>
                        )}
                      </div>
                    }
                  />

                  {isDoctrine && doctrineVersion && (
                    <div className="text-[12px] text-ink-3 mb-3">
                      Tagged versions are immutable — this is history, not the live file. Select v{data.version} to edit.
                    </div>
                  )}

                  {saveMsg && (
                    <div className="text-[12px] mb-3 flex items-center gap-2 text-ink-2">
                      <Marker dim={saveMsg.startsWith("Saved") || saveMsg.startsWith("v") ? "ok" : "warn"} />
                      <span className="min-w-0 break-words">{saveMsg}</span>
                    </div>
                  )}

                  {fileLoading && <div className="text-ink-3 text-[13px]">Loading…</div>}

                  {!editing && file && (
                    selectedSpec.kind === "code" || rawView ? (
                      <pre className="text-[12px] leading-relaxed text-ink-2 mono whitespace-pre-wrap border border-line-2 rounded-[10px] p-4 overflow-x-auto max-h-[70vh] overflow-y-auto">
                        {file.content}
                      </pre>
                    ) : (
                      <div className="max-h-[70vh] overflow-y-auto pr-2">
                        <Md content={file.content} />
                      </div>
                    )
                  )}

                  {editing && (
                    <div className="flex flex-col gap-3">
                      <textarea
                        className={editorClass}
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        spellCheck={false}
                      />
                      {isDoctrine ? (
                        <>
                          <div className="flex flex-wrap items-center gap-3">
                            <div className="flex items-center gap-1.5">
                              {(["patch", "feature"] as const).map((b) => (
                                <button
                                  key={b}
                                  type="button"
                                  onClick={() => setDocBump(b)}
                                  className={pillButton}
                                  style={dimStyle("neutral", docBump === b)}
                                >
                                  {b} → v{b === "patch" ? nextPatch : nextFeature}
                                </button>
                              ))}
                            </div>
                            <input
                              value={docNote}
                              onChange={(e) => setDocNote(e.target.value)}
                              placeholder="Changelog note — what changed and why (required)"
                              className="flex-1 min-w-[min(280px,100%)] bg-transparent border border-line-2 rounded-[10px] px-3 py-1.5 text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                            />
                            <button
                              type="button"
                              onClick={saveDoctrine}
                              disabled={saving || docNote.trim().length < 10}
                              className="mono text-[12px] px-3 py-1.5 rounded-[10px] transition-opacity hover:opacity-80 disabled:opacity-40 cursor-pointer"
                              style={dimStyle("neutral", true)}
                            >
                              {saving ? "cutting version…" : "save as new version"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditing(false)}
                              className="flex items-center gap-1 mono text-[12px] px-2.5 py-1.5 rounded-[10px] text-ink-3 hover:text-ink-1 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" strokeWidth={1.5} /> cancel
                            </button>
                          </div>
                          <p className="text-[12px] text-ink-3">
                            Saving writes a new frozen version file, prepends the changelog, updates LATEST, and commits all three.
                          </p>
                        </>
                      ) : (
                        <div className="flex items-center gap-3 flex-wrap">
                          <button
                            type="button"
                            onClick={saveInPlace}
                            disabled={saving}
                            className="mono text-[12px] px-3 py-1.5 rounded-[10px] transition-opacity hover:opacity-80 disabled:opacity-40 cursor-pointer"
                            style={dimStyle("neutral", true)}
                          >
                            {saving ? "saving…" : "save & commit"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditing(false)}
                            className="flex items-center gap-1 mono text-[12px] px-2.5 py-1.5 rounded-[10px] text-ink-3 hover:text-ink-1 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" strokeWidth={1.5} /> cancel
                          </button>
                          <span className="text-[12px] text-ink-3">
                            {selectedSpec.kind === "code"
                              ? "Syntax-checked server-side and conflict-guarded before saving."
                              : "Conflict-guarded against concurrent edits on disk."}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </Panel>
              </>
            )}
          </div>
        </div>
      )}

      {/* ════ HOW IT WORKS ════ */}
      {data && tab === "how" && (
        <>
          <Panel>
            <PanelHeader
              title="How this system thinks — plain language, always current"
              meta={data.summary ? `generated ${ago(data.summary.generated_at)} from the live files` : undefined}
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  {data.summary?.stale && (
                    <span className="inline-flex items-center gap-1.5">
                      <Pill dim="warn">refreshing</Pill>
                      <InfoTip
                        size="sm"
                        title="Auto-regenerating"
                        text="A chain file changed — the server is regenerating this plain-language overview automatically."
                        label="About auto-refresh"
                      />
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={regenerate}
                    disabled={regenerating || data.generating}
                    className={`inline-flex items-center gap-1.5 ${pillButton} disabled:opacity-50`}
                    style={dimStyle("neutral", true)}
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 text-ink-3 ${regenerating || data.generating ? "animate-spin" : ""}`}
                      strokeWidth={1.5}
                    />
                    {regenerating || data.generating ? "regenerating…" : "force regenerate"}
                  </button>
                </div>
              }
            />
            {data.summary ? (
              <Md content={data.summary.markdown} />
            ) : (
              <EmptyState
                title="Writing the explanation…"
                hint="The server generates this automatically from the live chain files. If it hasn't appeared in a few minutes, click force regenerate."
              />
            )}
          </Panel>

          <Panel className="flex flex-col gap-4">
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-1.5">
                  <span>The Execution Loop</span>
                  <InfoTip
                    size="sm"
                    title="Dynamic Execution Loop"
                    text="Trivial turns skip straight from Judge to Respond with zero ceremony; complex work climbs through all 7 stages."
                    label="About the execution loop"
                  />
                </span>
              }
              meta="Click any file chip below to open it in Rules & Files"
              className="mb-0"
            />
            <PipelineDiagram stages={pipelineStages} />
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 pt-2 border-t border-line-1">
              {FLOW.map((step, i) => (
                <div key={step.name} className="rounded-[10px] border border-line-2 p-3.5 flex flex-col">
                  <div className="label-caps text-ink-1">
                    <span className="text-ink-3">{i + 1}</span> · {step.name}
                  </div>
                  <div className="text-[13px] text-ink-2 mt-1.5 leading-relaxed flex-1">{step.desc}</div>
                  <div className="flex flex-wrap gap-1.5 mt-3">
                    {step.files.map((fid) => {
                      const f = data.chain.find((c) => c.id === fid);
                      return f ? (
                        <button
                          key={fid}
                          type="button"
                          onClick={() => selectFile(fid)}
                          className="mono text-[12px] px-2 py-0.5 rounded-[10px] border border-line-2 text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] transition-colors cursor-pointer"
                        >
                          {f.name}
                        </button>
                      ) : null;
                    })}
                  </div>
                </div>
              ))}
            </div>
          </Panel>

          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
            <StatTile
              label="Claims"
              value={data.claims.total}
              sub="what must be true when a run completes"
              tip="Total verification claims defined across the active Algorithm doctrine."
            />
            <StatTile
              label="Hook"
              value={data.claims.hook}
              dim="ok"
              sub="teeth that block mechanically"
              tip="Claims enforced deterministically by lifecycle hooks without relying on model compliance."
            />
            <StatTile
              label="Check"
              value={data.claims.check}
              dim="blue"
              sub="gates the run executes and records"
              tip="Claims verified via explicit tool checks recorded during the run."
            />
            <StatTile
              label="Self"
              value={data.claims.self}
              sub="honest self-attestation, watched for decay"
              tip="Claims verified through self-attestation and monitored over time for drift."
            />
            <StatTile
              label="Versions"
              value={data.versions.length >= 20 ? "20+" : data.versions.length}
              sub={`current v${data.version} · frozen history`}
              tip="Number of immutable doctrine snapshots stored in version history."
            />
          </div>

          {evals && evals.length > 0 && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <h2 className="label-caps text-ink-1">Evals — Verification Suites</h2>
                <InfoTip
                  size="sm"
                  title="Verification Suites (pass^k)"
                  text="pass^k measures consistency across k repeated trials for behavioral regression suites. Config changes trigger disposition checks automatically."
                  label="About verification suites"
                />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                {evals.map((s) => (
                  <Panel key={s.suite} className="p-4">
                    <div className="label-caps mb-2 break-all">{s.suite}</div>
                    <div className="stat-value text-ink-1">
                      {Math.round((s.pass_to_k ?? 0) * 100)}%
                    </div>
                    <div className="flex items-center gap-2 text-[12px] text-ink-3 mt-2">
                      <Marker dim={s.passed ? "ok" : "err"} />
                      <span>
                        pass^k · {s.passed ? "passing" : "regressed"} · {s.cases?.length ?? 0} cases
                      </span>
                    </div>
                  </Panel>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {data?.errors && (
        <div className="text-[12px] text-ink-3">degraded probes: {Object.keys(data.errors).join(", ")}</div>
      )}
    </PageShell>
  );
}
