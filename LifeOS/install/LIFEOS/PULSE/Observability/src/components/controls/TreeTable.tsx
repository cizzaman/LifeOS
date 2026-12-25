"use client";

/**
 * Hierarchical expandable tree table (F-033).
 * - Recursive rows indented via `--level` CSS custom property.
 * - "Utvid alle" / "Lukk alle" controls (hidden in print).
 * - `aria-expanded` + `aria-controls` on parent toggle buttons.
 * - Semantic row kinds: `group`, `item`, `subtotal`, `total`, `check`.
 * - Collapsed descendant rows stay in DOM as `.tree-row[hidden]` so `@media print`
 *   automatically expands the entire tree on paper/PDF.
 */

import { useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export type TreeRowKind = "group" | "item" | "subtotal" | "total" | "check";

export interface TreeTableNode<T = Record<string, unknown>> {
  id: string;
  label: ReactNode;
  kind?: TreeRowKind;
  data?: T;
  children?: readonly TreeTableNode<T>[];
  defaultExpanded?: boolean;
}

export interface TreeTableColumn<T = Record<string, unknown>> {
  id: string;
  label: string;
  align?: "left" | "right";
  render: (node: TreeTableNode<T>) => ReactNode;
  className?: string;
}

export interface TreeTableProps<T = Record<string, unknown>> {
  labelHeader?: string;
  columns: readonly TreeTableColumn<T>[];
  nodes: readonly TreeTableNode<T>[];
  defaultExpandAll?: boolean;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

interface FlattenedRow<T> {
  node: TreeTableNode<T>;
  level: number;
  hasChildren: boolean;
  childIds: string[];
  visible: boolean;
}

function collectExpandableIds<T>(
  nodes: readonly TreeTableNode<T>[],
  onlyDefault: boolean,
  out: Set<string> = new Set()
): Set<string> {
  for (const node of nodes) {
    const hasKids = Boolean(node.children && node.children.length > 0);
    if (hasKids) {
      if (!onlyDefault || node.defaultExpanded) {
        out.add(node.id);
      }
      collectExpandableIds(node.children!, onlyDefault, out);
    }
  }
  return out;
}

function flattenTree<T>(
  nodes: readonly TreeTableNode<T>[],
  expanded: ReadonlySet<string>,
  level = 0,
  parentVisible = true,
  out: FlattenedRow<T>[] = []
): FlattenedRow<T>[] {
  for (const node of nodes) {
    const children = node.children ?? [];
    const hasChildren = children.length > 0;
    const isExpanded = expanded.has(node.id);
    out.push({
      node,
      level,
      hasChildren,
      childIds: children.map((c) => c.id),
      visible: parentVisible,
    });
    if (hasChildren) {
      flattenTree(children, expanded, level + 1, parentVisible && isExpanded, out);
    }
  }
  return out;
}

export function TreeTable<T = Record<string, unknown>>({
  labelHeader = "Post",
  columns,
  nodes,
  defaultExpandAll = false,
  emptyLabel = "Ingen rader å vise",
  ariaLabel = "Hierarkisk tabell",
  className,
}: TreeTableProps<T>) {
  const idPrefix = useId();
  const allExpandable = useMemo(() => collectExpandableIds(nodes, false), [nodes]);
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    defaultExpandAll
      ? collectExpandableIds(nodes, false)
      : collectExpandableIds(nodes, true)
  );

  const flatRows = useMemo(() => flattenTree(nodes, expanded), [nodes, expanded]);

  const toggleNode = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandAll = () => setExpanded(new Set(allExpandable));
  const collapseAll = () => setExpanded(new Set());

  const rowDomId = (id: string) => `${idPrefix}-row-${id}`;

  return (
    <div className={cn("tree-table-wrap", className)}>
      {allExpandable.size > 0 && (
        <div className="tree-table-toolbar print-hidden">
          <button type="button" onClick={expandAll} className="tree-table-action-btn">
            Utvid alle
          </button>
          <button type="button" onClick={collapseAll} className="tree-table-action-btn">
            Lukk alle
          </button>
        </div>
      )}

      <div className="table-scroll">
        <table className="tree-table" aria-label={ariaLabel}>
          <thead>
            <tr>
              <th scope="col" className="tree-table-th">
                {labelHeader}
              </th>
              {columns.map((col) => (
                <th
                  key={col.id}
                  scope="col"
                  className={cn(
                    "tree-table-th",
                    col.align === "right" && "is-right",
                    col.className
                  )}
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {flatRows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + 1} className="data-table-empty">
                  {emptyLabel}
                </td>
              </tr>
            ) : (
              flatRows.map(({ node, level, hasChildren, childIds, visible }) => {
                const isExpanded = expanded.has(node.id);
                const kind = node.kind ?? (hasChildren ? "group" : "item");
                const controls = childIds.map(rowDomId).join(" ");

                return (
                  <tr
                    key={node.id}
                    id={rowDomId(node.id)}
                    hidden={!visible}
                    data-tree-kind={kind}
                    data-level={level}
                    className={cn("tree-row", `is-kind-${kind}`)}
                    style={{ "--level": level } as CSSProperties}
                  >
                    <td className="tree-table-label-cell">
                      <div className="tree-table-label-inner">
                        {hasChildren ? (
                          <button
                            type="button"
                            className="tree-toggle-btn print-hidden"
                            aria-expanded={isExpanded}
                            aria-controls={controls}
                            aria-label={isExpanded ? "Lukk gruppe" : "Utvid gruppe"}
                            onClick={() => toggleNode(node.id)}
                          >
                            <ChevronRight
                              className={cn("w-3.5 h-3.5", isExpanded && "rotate-90")}
                              strokeWidth={1.5}
                            />
                          </button>
                        ) : (
                          <span aria-hidden="true" className="tree-toggle-spacer" />
                        )}
                        <span className="tree-node-label">{node.label}</span>
                      </div>
                    </td>

                    {columns.map((col) => (
                      <td
                        key={col.id}
                        className={cn(
                          "tree-table-td",
                          col.align === "right" && "is-right tabular-nums",
                          col.className
                        )}
                      >
                        {col.render(node)}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default TreeTable;
