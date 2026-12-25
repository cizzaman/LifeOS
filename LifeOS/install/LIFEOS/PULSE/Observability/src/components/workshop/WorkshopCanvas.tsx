"use client";

/**
 * Recursive Workshop Layout Tree Canvas (`F-123`, `F-127`, `F-128`).
 *
 * Renders `row`, `column`, `stack`, and `block` nodes with:
 * - Interactive pointer + keyboard resize handles between sibling nodes in `row` containers
 * - Drag-and-drop and up/down node reordering via `CommandRunner` (`move_node`)
 * - Fullscreen block zoom modal
 * - Inline block props & title editor (`set_props`)
 * - Safe Mode (`safeMode === true`) tree & module recovery view with ZERO `<iframe>` elements
 */

import { Fragment, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Columns,
  GripVertical,
  Layers,
  Maximize2,
  Plus,
  RotateCcw,
  Rows,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EmptyState,
  Marker,
  Pill,
  TabBar,
  TechDetailsModal,
} from "@/components/ui/chrome";
import {
  WorkshopSandboxFrame,
  type WorkshopBlockNode,
  type WorkshopContainerNode,
  type WorkshopContainerType,
  type WorkshopFilterState,
  type WorkshopModuleRecord,
  type WorkshopNode,
  type WorkshopRenderReportPayload,
} from "./WorkshopSandboxFrame";

export interface WorkshopCanvasProps {
  workshopId: string;
  layout: WorkshopNode;
  modules: Record<string, WorkshopModuleRecord>;
  allModules: WorkshopModuleRecord[];
  filters: WorkshopFilterState;
  safeMode: boolean;
  readOnly?: boolean;
  latestReports?: Record<string, WorkshopRenderReportPayload>;
  onCommand: (command: string, payload?: Record<string, unknown>) => Promise<void> | void;
  onEmitFilter: (next: Partial<WorkshopFilterState>) => void;
  onRenderReport: (report: WorkshopRenderReportPayload) => void;
  onEmergencySafeMode: () => void;
}

// ── Resize Handle for `row` Siblings ─────────────────────────────────────────

function RowResizeHandle({
  containerRef,
  leftIndex,
  sizes,
  onCommitSizes,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  leftIndex: number;
  sizes: number[];
  onCommitSizes: (nextSizes: number[]) => void;
}) {
  const [dragging, setDragging] = useState(false);

  const nudge = (deltaPct: number) => {
    const next = [...sizes];
    const left = next[leftIndex] ?? 50;
    const right = next[leftIndex + 1] ?? 50;
    const total = left + right;
    const newLeft = Math.max(10, Math.min(total - 10, Math.round((left + deltaPct) * 10) / 10));
    const newRight = Math.max(10, Math.round((total - newLeft) * 10) / 10);
    next[leftIndex] = newLeft;
    next[leftIndex + 1] = newRight;
    onCommitSizes(next);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    const el = containerRef.current;
    if (!el) return;
    e.preventDefault();
    const startX = e.clientX;
    const rectWidth = Math.max(120, el.getBoundingClientRect().width);
    const totalWeight = sizes.reduce((acc, s) => acc + s, 0) || 100;
    const initialLeft = sizes[leftIndex] ?? 50;
    const initialRight = sizes[leftIndex + 1] ?? 50;
    const pairTotal = initialLeft + initialRight;

    setDragging(true);
    let latestSizes = [...sizes];

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const deltaWeight = (dx / rectWidth) * totalWeight;
      const newLeft = Math.max(
        pairTotal * 0.15,
        Math.min(pairTotal * 0.85, Math.round((initialLeft + deltaWeight) * 10) / 10),
      );
      const newRight = Math.max(1, Math.round((pairTotal - newLeft) * 10) / 10);
      latestSizes = [...sizes];
      latestSizes[leftIndex] = Math.max(1, Math.min(100, newLeft));
      latestSizes[leftIndex + 1] = Math.max(1, Math.min(100, newRight));
    };

    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      onCommitSizes(latestSizes);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <button
      type="button"
      role="separator"
      aria-orientation="vertical"
      aria-label="Juster kolonnebredde (dra eller bruk venstre/høyre piltast)"
      onPointerDown={handlePointerDown}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          nudge(-5);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          nudge(5);
        }
      }}
      className={cn(
        "hidden md:flex items-center justify-center w-3 self-stretch rounded-[6px] border border-transparent cursor-col-resize shrink-0 print-hidden",
        dragging
          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
          : "hover:border-[color:var(--border-strong)] hover:bg-[color:var(--surface-subtle)]",
      )}
    >
      <GripVertical className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} aria-hidden />
    </button>
  );
}

// ── Block Props Editor Modal ─────────────────────────────────────────────────

function BlockPropsModal({
  block,
  onClose,
  onSave,
}: {
  block: WorkshopBlockNode | null;
  onClose: () => void;
  onSave: (title: string, props: Record<string, unknown>) => Promise<void>;
}) {
  const [title, setTitle] = useState(block?.title ?? "");
  const [propsJson, setPropsJson] = useState(
    JSON.stringify(block?.props ?? {}, null, 2),
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!block) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(propsJson);
    } catch {
      setError("Props må være gyldig JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Props må være et JSON-objekt.");
      return;
    }
    setSaving(true);
    try {
      await onSave(title.trim(), parsed as Record<string, unknown>);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke lagre props.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <TechDetailsModal
      open={Boolean(block)}
      onClose={onClose}
      eyebrow={`Blokk-egenskaper · ${block.module}`}
      title={block.title || block.id}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="label-caps text-ink-2">Blokktittel</span>
          <input
            type="text"
            maxLength={120}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={block.module}
            className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1"
          />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="label-caps text-ink-2">Props (JSON, maks 8 KB)</span>
          <textarea
            rows={10}
            value={propsJson}
            onChange={(e) => setPropsJson(e.target.value)}
            className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1"
          />
        </label>

        {error && (
          <div
            role="alert"
            className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
            style={{ borderLeft: "3px solid var(--err)" }}
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] mono text-[12px] uppercase text-ink-2 cursor-pointer"
          >
            Avbryt
          </button>
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer disabled:opacity-50"
          >
            {saving ? "Lagrer…" : "Lagre props"}
          </button>
        </div>
      </form>
    </TechDetailsModal>
  );
}

// ── Recursive Tree Node Renderer ─────────────────────────────────────────────

interface NodeRendererProps extends WorkshopCanvasProps {
  node: WorkshopNode;
  parentId: string | null;
  indexInParent: number;
  siblingCount: number;
  depth: number;
  draggedNodeId: string | null;
  onDragStartNode: (id: string | null) => void;
  onZoomBlock: (block: WorkshopBlockNode) => void;
  onEditBlockProps: (block: WorkshopBlockNode) => void;
}

function LayoutNodeView(props: NodeRendererProps) {
  const {
    node,
    parentId,
    indexInParent,
    siblingCount,
    depth,
    modules,
    allModules,
    filters,
    safeMode,
    readOnly = false,
    latestReports,
    draggedNodeId,
    onDragStartNode,
    onCommand,
    onEmitFilter,
    onRenderReport,
    onEmergencySafeMode,
    onZoomBlock,
    onEditBlockProps,
    workshopId,
  } = props;

  const rowRef = useRef<HTMLDivElement>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [activeStackTab, setActiveStackTab] = useState<string>("");

  // ── Leaf: Block Node ──
  if (node.type === "block") {
    const mod = modules[node.module] ?? allModules.find((m) => m.slug === node.module) ?? null;
    const report = latestReports?.[node.id];
    const hasIssues = Boolean(report && (!report.ok || report.issues.length > 0));
    const canRestore =
      Boolean(mod) && mod!.goodVersion !== null && mod!.activeVersion !== mod!.goodVersion;

    return (
      <article
        data-workshop-node-id={node.id}
        data-workshop-node-type="block"
        draggable={!readOnly}
        onDragStart={(e) => {
          if (readOnly) return;
          e.stopPropagation();
          onDragStartNode(node.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", node.id);
        }}
        onDragEnd={() => onDragStartNode(null)}
        onDragOver={(e) => {
          if (readOnly || !draggedNodeId || draggedNodeId === node.id || !parentId) return;
          e.preventDefault();
        }}
        onDrop={(e) => {
          if (readOnly || !draggedNodeId || draggedNodeId === node.id || !parentId) return;
          e.preventDefault();
          e.stopPropagation();
          const sourceId = draggedNodeId;
          onDragStartNode(null);
          void onCommand("move_node", {
            nodeId: sourceId,
            toParentId: parentId,
            toIndex: indexInParent,
          });
        }}
        className={cn(
          "bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-3 flex flex-col gap-2.5 min-w-0",
          draggedNodeId === node.id && "opacity-60",
        )}
        style={{
          boxShadow: "none",
          flexGrow: node.size ?? 1,
          flexBasis: "0%",
        }}
      >
        <header className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[color:var(--border)]">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {!readOnly && (
              <span
                title="Dra for å flytte blokk"
                className="text-ink-3 cursor-grab inline-flex items-center print-hidden"
              >
                <GripVertical className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
              </span>
            )}
            <Marker dim={hasIssues ? "warn" : report?.ok ? "ok" : "neutral"} />
            <span className="text-[14px] font-medium text-ink-1 break-words">
              {node.title || mod?.name || node.module}
            </span>
            <Pill dim="neutral">
              {node.module} v{mod?.activeVersion ?? 1}
            </Pill>
          </div>

          <div className="flex flex-wrap items-center gap-1 print-hidden">
            {!safeMode && (
              <button
                type="button"
                onClick={() => onZoomBlock(node)}
                aria-label={`Zoom blokk ${node.title || node.id}`}
                title="Fullskjerm-zoom"
                className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
              >
                <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            )}

            {!readOnly && canRestore && mod && (
              <button
                type="button"
                onClick={() => void onCommand("restore_good_version", { slug: mod.slug })}
                title={`Gjenopprett v${mod.goodVersion}`}
                aria-label={`Gjenopprett ${mod.slug} til v${mod.goodVersion}`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" strokeWidth={1.5} />
                <span>v{mod.goodVersion}</span>
              </button>
            )}

            {!readOnly && (
              <>
                <button
                  type="button"
                  onClick={() => onEditBlockProps(node)}
                  aria-label={`Rediger egenskaper for ${node.title || node.id}`}
                  title="Rediger props og tittel"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>

                {parentId && (
                  <>
                    <button
                      type="button"
                      disabled={indexInParent <= 0}
                      onClick={() =>
                        void onCommand("move_node", {
                          nodeId: node.id,
                          toParentId: parentId,
                          toIndex: indexInParent - 1,
                        })
                      }
                      aria-label="Flytt blokk opp"
                      title="Flytt tidligere"
                      className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] disabled:opacity-40 cursor-pointer"
                    >
                      <ArrowUp className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      disabled={indexInParent >= siblingCount - 1}
                      onClick={() =>
                        void onCommand("move_node", {
                          nodeId: node.id,
                          toParentId: parentId,
                          toIndex: indexInParent + 1,
                        })
                      }
                      aria-label="Flytt blokk ned"
                      title="Flytt senere"
                      className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] disabled:opacity-40 cursor-pointer"
                    >
                      <ArrowDown className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => void onCommand("remove_node", { nodeId: node.id })}
                  aria-label={`Fjern blokk ${node.title || node.id}`}
                  title="Fjern blokk"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
              </>
            )}
          </div>
        </header>

        <WorkshopSandboxFrame
          workshopId={workshopId}
          block={node}
          moduleRecord={mod}
          filters={filters}
          safeMode={safeMode}
          readOnly={readOnly}
          onEmitFilter={onEmitFilter}
          onRunCommand={(cmd, payload) => void onCommand(cmd, payload)}
          onRenderReport={onRenderReport}
          onRestoreGoodVersion={(slug) => void onCommand("restore_good_version", { slug })}
          onEmergencySafeMode={onEmergencySafeMode}
        />
      </article>
    );
  }

  // ── Container Node (`row` | `column` | `stack`) ──
  const container = node as WorkshopContainerNode;
  const children = container.children ?? [];
  const isRoot = parentId === null;
  const currentStackId =
    children.some((c) => c.id === activeStackTab) ? activeStackTab : children[0]?.id ?? "";

  const normalizedSizes = children.map((c) => (typeof c.size === "number" && c.size > 0 ? c.size : 1));
  const totalWeight = normalizedSizes.reduce((sum, s) => sum + s, 0) || 1;
  const pctSizes = normalizedSizes.map((s) => Math.max(1, Math.round((s / totalWeight) * 1000) / 10));

  const addContainer = (type: WorkshopContainerType) => {
    void onCommand("add_container", { parentId: container.id, type });
  };

  const addBlock = (moduleSlug: string) => {
    setAddMenuOpen(false);
    void onCommand("add_block", { parentId: container.id, module: moduleSlug });
  };

  return (
    <div
      data-workshop-node-id={container.id}
      data-workshop-node-type={container.type}
      onDragOver={(e) => {
        if (readOnly || !draggedNodeId || draggedNodeId === container.id) return;
        e.preventDefault();
      }}
      onDrop={(e) => {
        if (readOnly || !draggedNodeId || draggedNodeId === container.id) return;
        e.preventDefault();
        e.stopPropagation();
        const sourceId = draggedNodeId;
        onDragStartNode(null);
        void onCommand("move_node", { nodeId: sourceId, toParentId: container.id });
      }}
      className={cn(
        "flex flex-col gap-2.5 min-w-0",
        !isRoot && "rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-3",
      )}
      style={{
        flexGrow: container.size ?? 1,
        flexBasis: "0%",
      }}
    >
      {/* Container toolbar (shown for nested containers or in safe mode / edit controls) */}
      {(!readOnly || safeMode) && (
        <div className="flex flex-wrap items-center justify-between gap-2 print-hidden">
          <div className="flex flex-wrap items-center gap-1.5 mono text-[12px] text-ink-3">
            <span>
              {container.type === "row"
                ? "Rad"
                : container.type === "stack"
                  ? "Stabel"
                  : "Kolonne"}
            </span>
            <span>({container.id})</span>
            <span>· dybde {depth}</span>
          </div>

          {!readOnly && (
            <div className="flex flex-wrap items-center gap-1">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setAddMenuOpen((v) => !v)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Blokk</span>
                </button>
                {addMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full mt-1 z-[110] min-w-[230px] p-1.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] flex flex-col gap-1"
                    style={{ boxShadow: "none" }}
                  >
                    <div className="flex items-center justify-between px-2 py-1 border-b border-[color:var(--border)]">
                      <span className="mono text-[12px] text-ink-3">Velg modul</span>
                      <button
                        type="button"
                        onClick={() => setAddMenuOpen(false)}
                        aria-label="Lukk modulmeny"
                        className="text-ink-3 hover:text-ink-1 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                      </button>
                    </div>
                    {allModules.map((m) => (
                      <button
                        key={m.slug}
                        type="button"
                        role="menuitem"
                        onClick={() => addBlock(m.slug)}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-left mono text-[12px] text-ink-1 cursor-pointer"
                      >
                        <span className="break-words">{m.name}</span>
                        <span className="text-ink-3 shrink-0">{m.slug}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {depth < 5 && (
                <>
                  <button
                    type="button"
                    onClick={() => addContainer("row")}
                    title="Legg til rad-container"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                  >
                    <Columns className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Rad</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => addContainer("column")}
                    title="Legg til kolonne-container"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                  >
                    <Rows className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Kolonne</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => addContainer("stack")}
                    title="Legg til fane-stabel"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Stabel</span>
                  </button>
                </>
              )}

              {!isRoot && (
                <button
                  type="button"
                  onClick={() => void onCommand("remove_node", { nodeId: container.id })}
                  aria-label={`Fjern container ${container.id}`}
                  title="Fjern container"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Container children */}
      {children.length === 0 ? (
        <EmptyState
          inline
          title="Tom container"
          hint="Bruk «+ Blokk» for å legge inn en modul eller dra en eksisterende blokk hit."
        />
      ) : container.type === "stack" ? (
        <div className="flex flex-col gap-3 min-w-0">
          <TabBar
            tabs={children.map((c, idx) => ({
              id: c.id,
              label:
                c.type === "block"
                  ? c.title || modules[c.module]?.name || c.module
                  : `${c.type} #${idx + 1}`,
            }))}
            active={currentStackId}
            onChange={setActiveStackTab}
          />
          {children
            .filter((c) => c.id === currentStackId)
            .map((child, idx) => (
              <LayoutNodeView
                key={child.id}
                {...props}
                node={child}
                parentId={container.id}
                indexInParent={idx}
                siblingCount={children.length}
                depth={depth + 1}
              />
            ))}
        </div>
      ) : container.type === "row" ? (
        <div
          ref={rowRef}
          className="flex flex-col md:flex-row items-stretch gap-3 min-w-0"
        >
          {children.map((child, idx) => (
            <Fragment key={child.id}>
              <LayoutNodeView
                {...props}
                node={child}
                parentId={container.id}
                indexInParent={idx}
                siblingCount={children.length}
                depth={depth + 1}
              />
              {!readOnly && idx < children.length - 1 && (
                <RowResizeHandle
                  containerRef={rowRef}
                  leftIndex={idx}
                  sizes={pctSizes}
                  onCommitSizes={(nextSizes) =>
                    void onCommand("resize_split", {
                      parentId: container.id,
                      sizes: nextSizes,
                    })
                  }
                />
              )}
            </Fragment>
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-3 min-w-0">
          {children.map((child, idx) => (
            <LayoutNodeView
              key={child.id}
              {...props}
              node={child}
              parentId={container.id}
              indexInParent={idx}
              siblingCount={children.length}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main WorkshopCanvas Component ────────────────────────────────────────────

export function WorkshopCanvas(props: WorkshopCanvasProps) {
  const [draggedNodeId, setDraggedNodeId] = useState<string | null>(null);
  const [zoomBlock, setZoomBlock] = useState<WorkshopBlockNode | null>(null);
  const [editingBlock, setEditingBlock] = useState<WorkshopBlockNode | null>(null);

  return (
    <div className="flex flex-col gap-4 min-w-0" data-workshop-canvas-safe={props.safeMode ? "true" : "false"}>
      <LayoutNodeView
        {...props}
        node={props.layout}
        parentId={null}
        indexInParent={0}
        siblingCount={1}
        depth={1}
        draggedNodeId={draggedNodeId}
        onDragStartNode={setDraggedNodeId}
        onZoomBlock={setZoomBlock}
        onEditBlockProps={setEditingBlock}
      />

      {/* Fullscreen block zoom modal (never opens iframes in Safe Mode) */}
      <TechDetailsModal
        open={Boolean(zoomBlock)}
        onClose={() => setZoomBlock(null)}
        wide
        eyebrow={zoomBlock ? `Blokk-zoom · ${zoomBlock.module}` : undefined}
        title={zoomBlock?.title || zoomBlock?.module || "Blokk"}
      >
        {zoomBlock && (
          <WorkshopSandboxFrame
            workshopId={props.workshopId}
            block={zoomBlock}
            moduleRecord={
              props.modules[zoomBlock.module] ??
              props.allModules.find((m) => m.slug === zoomBlock.module) ??
              null
            }
            filters={props.filters}
            safeMode={props.safeMode}
            readOnly={props.readOnly}
            minHeight={380}
            onEmitFilter={props.onEmitFilter}
            onRunCommand={(cmd, payload) => void props.onCommand(cmd, payload)}
            onRenderReport={props.onRenderReport}
            onRestoreGoodVersion={(slug) =>
              void props.onCommand("restore_good_version", { slug })
            }
            onEmergencySafeMode={props.onEmergencySafeMode}
          />
        )}
      </TechDetailsModal>

      {/* Block props editor modal */}
      {!props.readOnly && editingBlock && (
        <BlockPropsModal
          key={editingBlock.id}
          block={editingBlock}
          onClose={() => setEditingBlock(null)}
          onSave={async (title, nextProps) => {
            await props.onCommand("set_props", {
              nodeId: editingBlock.id,
              title,
              props: nextProps,
              merge: false,
            });
          }}
        />
      )}
    </div>
  );
}

export default WorkshopCanvas;
