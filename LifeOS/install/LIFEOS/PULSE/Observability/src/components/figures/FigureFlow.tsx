"use client";

import { useId, type CSSProperties } from "react";
import { TONE_VAR, useVizTipProps, type FigureTone, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export interface FlowLane {
  id: string;
  label: string;
  x: number;
  y?: number;
  w: number;
  h: number;
}

export interface FlowNode {
  id: string;
  label: string;
  sub?: string | string[];
  value?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tone?: FigureTone;
  mono?: boolean;
  laneId?: string;
  href?: string;
  tip?: VizTipData;
}

export type FlowSide = "left" | "right" | "top" | "bottom";

export interface FlowEdge {
  from: string;
  to: string;
  fromSide?: FlowSide;
  toSide?: FlowSide;
  label?: string;
  dashed?: boolean;
  tone?: FigureTone;
}

export interface FlowCustomPath {
  d: string;
  dashed?: boolean;
  tone?: FigureTone;
  arrow?: boolean;
  label?: string;
  lx?: number;
  ly?: number;
}

export interface FigureFlowProps {
  id?: string;
  width?: number;
  height: number;
  lanes?: FlowLane[];
  nodes: FlowNode[];
  edges?: FlowEdge[];
  paths?: FlowCustomPath[];
  mobileSummary?: string;
  caption?: string;
  ariaLabel: string;
  className?: string;
}

export interface FlowGeometryIssue {
  kind:
    | "invalid-dimensions"
    | "out-of-bounds"
    | "node-overlap"
    | "lane-out-of-bounds"
    | "missing-edge-node";
  message: string;
  nodeIds?: string[];
}

export interface FlowGeometryValidation {
  ok: boolean;
  issues: FlowGeometryIssue[];
}

/**
 * Pure geometry check confirming all lanes and nodes stay inside the SVG viewBox
 * without overlapping each other and that all edges reference valid nodes.
 */
export function validateFlowGeometry(
  props: Pick<FigureFlowProps, "width" | "height" | "lanes" | "nodes" | "edges">
): FlowGeometryValidation {
  const width = props.width ?? 960;
  const height = props.height;
  const issues: FlowGeometryIssue[] = [];

  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    issues.push({
      kind: "invalid-dimensions",
      message: `Flow viewBox dimensions must be positive (got ${width}×${height}).`,
    });
  }

  const nodeById = new Map<string, FlowNode>();
  for (const node of props.nodes) {
    nodeById.set(node.id, node);
    if (node.w <= 0 || node.h <= 0) {
      issues.push({
        kind: "invalid-dimensions",
        message: `Node "${node.id}" has non-positive size (${node.w}×${node.h}).`,
        nodeIds: [node.id],
      });
    }
    if (
      node.x < 0 ||
      node.y < 0 ||
      node.x + node.w > width ||
      node.y + node.h > height
    ) {
      issues.push({
        kind: "out-of-bounds",
        message: `Node "${node.id}" extends outside viewBox (${width}×${height}).`,
        nodeIds: [node.id],
      });
    }
  }

  for (let i = 0; i < props.nodes.length; i++) {
    const a = props.nodes[i];
    for (let j = i + 1; j < props.nodes.length; j++) {
      const b = props.nodes[j];
      const overlaps =
        a.x < b.x + b.w &&
        a.x + a.w > b.x &&
        a.y < b.y + b.h &&
        a.y + a.h > b.y;
      if (overlaps) {
        issues.push({
          kind: "node-overlap",
          message: `Nodes "${a.id}" and "${b.id}" overlap.`,
          nodeIds: [a.id, b.id],
        });
      }
    }
  }

  for (const lane of props.lanes ?? []) {
    const ly = lane.y ?? 10;
    if (
      lane.w <= 0 ||
      lane.h <= 0 ||
      lane.x < 0 ||
      ly < 0 ||
      lane.x + lane.w > width ||
      ly + lane.h > height
    ) {
      issues.push({
        kind: "lane-out-of-bounds",
        message: `Lane "${lane.id}" extends outside viewBox (${width}×${height}).`,
      });
    }
  }

  for (const edge of props.edges ?? []) {
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) {
      issues.push({
        kind: "missing-edge-node",
        message: `Edge "${edge.from}" -> "${edge.to}" references a missing node.`,
        nodeIds: [edge.from, edge.to],
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://")
  ) {
    return trimmed;
  }
  return undefined;
}

function defaultSides(from: FlowNode, to: FlowNode): { fromSide: FlowSide; toSide: FlowSide } {
  const fcx = from.x + from.w / 2;
  const fcy = from.y + from.h / 2;
  const tcx = to.x + to.w / 2;
  const tcy = to.y + to.h / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { fromSide: "right", toSide: "left" }
      : { fromSide: "left", toSide: "right" };
  }
  return dy >= 0
    ? { fromSide: "bottom", toSide: "top" }
    : { fromSide: "top", toSide: "bottom" };
}

function anchorPoint(node: FlowNode, side: FlowSide): { x: number; y: number } {
  switch (side) {
    case "left":
      return { x: node.x, y: node.y + node.h / 2 };
    case "right":
      return { x: node.x + node.w, y: node.y + node.h / 2 };
    case "top":
      return { x: node.x + node.w / 2, y: node.y };
    case "bottom":
      return { x: node.x + node.w / 2, y: node.y + node.h };
  }
}

function sideNormal(side: FlowSide): { nx: number; ny: number } {
  switch (side) {
    case "left":
      return { nx: -1, ny: 0 };
    case "right":
      return { nx: 1, ny: 0 };
    case "top":
      return { nx: 0, ny: -1 };
    case "bottom":
      return { nx: 0, ny: 1 };
  }
}

function computeBezier(
  from: FlowNode,
  to: FlowNode,
  fromSide?: FlowSide,
  toSide?: FlowSide
): { d: string; mx: number; my: number } {
  const auto = defaultSides(from, to);
  const fSide = fromSide ?? auto.fromSide;
  const tSide = toSide ?? auto.toSide;
  const p1 = anchorPoint(from, fSide);
  const p2 = anchorPoint(to, tSide);
  const n1 = sideNormal(fSide);
  const n2 = sideNormal(tSide);
  const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const handle = Math.max(24, Math.min(84, dist * 0.38));

  const cx1 = p1.x + n1.nx * handle;
  const cy1 = p1.y + n1.ny * handle;
  const cx2 = p2.x + n2.nx * handle;
  const cy2 = p2.y + n2.ny * handle;

  // Cubic Bezier midpoint at t = 0.5
  const mx = 0.125 * p1.x + 0.375 * cx1 + 0.375 * cx2 + 0.125 * p2.x;
  const my = 0.125 * p1.y + 0.375 * cy1 + 0.375 * cy2 + 0.125 * p2.y;

  return {
    d: `M ${p1.x} ${p1.y} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${p2.x} ${p2.y}`,
    mx,
    my,
  };
}

interface FlowNodeBoxProps {
  node: FlowNode;
}

function FlowNodeBox({ node }: FlowNodeBoxProps) {
  const tipProps = useVizTipProps(node.tip);
  const toneColor = TONE_VAR[node.tone ?? "muted"];
  const subLines = node.sub
    ? Array.isArray(node.sub)
      ? node.sub
      : [node.sub]
    : [];
  const href = safeHref(node.href);

  const lines: Array<{ text: string; kind: "label" | "sub" | "value" }> = [
    { text: node.label, kind: "label" },
    ...subLines.map((s) => ({ text: s, kind: "sub" as const })),
    ...(node.value ? [{ text: node.value, kind: "value" as const }] : []),
  ];

  const lineStep = 16;
  const totalTextHeight = lines.length * lineStep;
  const startY = node.y + (node.h - totalTextHeight) / 2 + 12;
  const cx = node.x + node.w / 2;

  const box = (
    <g
      className={`doc-flow-node${href ? " is-link" : ""}${node.tip ? " has-tip" : ""}`}
      style={{ "--tone": toneColor } as CSSProperties}
      tabIndex={!href && node.tip ? 0 : undefined}
      role={href ? undefined : "group"}
      aria-label={[node.label, ...subLines, node.value].filter(Boolean).join(" — ")}
      {...tipProps}
    >
      <rect
        className="doc-flow-node-rect"
        x={node.x}
        y={node.y}
        width={node.w}
        height={node.h}
        rx={8}
      />
      {lines.map((line, idx) => {
        const y = startY + idx * lineStep;
        const cls =
          line.kind === "label"
            ? node.mono
              ? "doc-flow-node-label is-mono"
              : "doc-flow-node-label"
            : line.kind === "value"
              ? "doc-flow-node-value"
              : "doc-flow-node-sub";
        return (
          <text key={idx} x={cx} y={y} textAnchor="middle" className={cls}>
            {line.text}
          </text>
        );
      })}
    </g>
  );

  if (href) {
    return (
      <a href={href} className="doc-flow-node-link">
        {box}
      </a>
    );
  }
  return box;
}

export function FigureFlow({
  id,
  width = 960,
  height,
  lanes = [],
  nodes,
  edges = [],
  paths = [],
  mobileSummary,
  caption,
  ariaLabel,
  className,
}: FigureFlowProps) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "");

  if (nodes.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen noder i flytdiagrammet.
        </div>
      </FigureFrame>
    );
  }

  const nodeById = new Map<string, FlowNode>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  // Collect distinct arrow tones for Layer 0 <defs>
  const toneSet = new Set<FigureTone>(["muted"]);
  for (const edge of edges) {
    toneSet.add(edge.tone ?? "muted");
  }
  for (const p of paths) {
    if (p.arrow !== false) {
      toneSet.add(p.tone ?? "muted");
    }
  }
  const markerId = (tone: FigureTone) => `flow-arrow-${uid}-${tone}`;

  // Precompute edges and collect Layer 4 label tags
  const tags: Array<{ key: string; text: string; x: number; y: number }> = [];
  const renderedEdges = edges
    .map((edge, idx) => {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      if (!from || !to) return null;
      const geom = computeBezier(from, to, edge.fromSide, edge.toSide);
      const edgeTone = edge.tone ?? "muted";
      if (edge.label) {
        tags.push({
          key: `edge-${idx}`,
          text: edge.label,
          x: geom.mx,
          y: geom.my,
        });
      }
      return { edge, geom, edgeTone, idx };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  for (let i = 0; i < paths.length; i++) {
    const p = paths[i];
    if (p.label && p.lx != null && p.ly != null) {
      tags.push({
        key: `path-${i}`,
        text: p.label,
        x: p.lx,
        y: p.ly,
      });
    }
  }

  // Group nodes for mobile semantic list
  const outgoingByNode = new Map<string, Array<{ targetLabel: string; label?: string }>>();
  for (const edge of edges) {
    const target = nodeById.get(edge.to);
    if (!target) continue;
    const list = outgoingByNode.get(edge.from) ?? [];
    list.push({ targetLabel: target.label, label: edge.label });
    outgoingByNode.set(edge.from, list);
  }

  const laneGroups: Array<{ id: string; label: string; items: FlowNode[] }> = [];
  if (lanes.length > 0) {
    const assigned = new Set<string>();
    for (const lane of lanes) {
      const ly = lane.y ?? 10;
      const items = nodes.filter((n) => {
        if (n.laneId) return n.laneId === lane.id;
        const cx = n.x + n.w / 2;
        const cy = n.y + n.h / 2;
        return cx >= lane.x && cx <= lane.x + lane.w && cy >= ly && cy <= ly + lane.h;
      });
      for (const item of items) assigned.add(item.id);
      if (items.length > 0) {
        laneGroups.push({ id: lane.id, label: lane.label, items });
      }
    }
    const leftovers = nodes.filter((n) => !assigned.has(n.id));
    if (leftovers.length > 0) {
      laneGroups.push({ id: "__other", label: "Øvrige", items: leftovers });
    }
  } else {
    laneGroups.push({ id: "__all", label: ariaLabel, items: nodes });
  }

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      {/* Desktop & Print SVG with 4 explicit Z-layers */}
      <svg
        className="doc-flow-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
      >
        {/* Layer 0: Arrowhead markers scoped with useId() */}
        <defs>
          {Array.from(toneSet).map((tone) => (
            <marker
              key={tone}
              id={markerId(tone)}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={TONE_VAR[tone]} />
            </marker>
          ))}
        </defs>

        {/* Layer 1: Lanes */}
        <g className="doc-flow-layer-lanes" aria-hidden="true">
          {lanes.map((lane) => {
            const ly = lane.y ?? 10;
            return (
              <g key={lane.id} className="doc-flow-lane">
                <rect
                  x={lane.x}
                  y={ly}
                  width={lane.w}
                  height={lane.h}
                  rx={10}
                  className="doc-flow-lane-rect"
                />
                <text
                  x={lane.x + 12}
                  y={ly + 19}
                  className="doc-flow-lane-label"
                >
                  {lane.label}
                </text>
              </g>
            );
          })}
        </g>

        {/* Layer 2: Edges and custom orthogonal paths */}
        <g className="doc-flow-layer-edges" aria-hidden="true">
          {renderedEdges.map(({ edge, geom, edgeTone, idx }) => (
            <path
              key={`edge-${edge.from}-${edge.to}-${idx}`}
              d={geom.d}
              fill="none"
              stroke={TONE_VAR[edgeTone]}
              strokeWidth={1.25}
              strokeDasharray={edge.dashed ? "5 4" : undefined}
              markerEnd={`url(#${markerId(edgeTone)})`}
              className="doc-flow-edge"
            />
          ))}
          {paths.map((p, idx) => {
            const pTone = p.tone ?? "muted";
            return (
              <path
                key={`path-${idx}`}
                d={p.d}
                fill="none"
                stroke={TONE_VAR[pTone]}
                strokeWidth={1.25}
                strokeDasharray={p.dashed ? "5 4" : undefined}
                markerEnd={
                  p.arrow === false ? undefined : `url(#${markerId(pTone)})`
                }
                className="doc-flow-edge"
              />
            );
          })}
        </g>

        {/* Layer 3: Nodes */}
        <g className="doc-flow-layer-nodes">
          {nodes.map((node) => (
            <FlowNodeBox key={node.id} node={node} />
          ))}
        </g>

        {/* Layer 4: Label pills drawn last so no edge crosses text */}
        {tags.length > 0 ? (
          <g className="doc-flow-layer-tags" aria-hidden="true">
            {tags.map((tag) => {
              const pillW = Math.max(40, tag.text.length * 7.6 + 16);
              const pillH = 22;
              const px = Math.max(2, Math.min(width - pillW - 2, tag.x - pillW / 2));
              const py = Math.max(2, Math.min(height - pillH - 2, tag.y - pillH / 2));
              return (
                <g key={tag.key} className="doc-flow-tag">
                  <rect
                    x={px}
                    y={py}
                    width={pillW}
                    height={pillH}
                    rx={4}
                    className="doc-flow-tag-bg"
                  />
                  <text
                    x={px + pillW / 2}
                    y={py + 15}
                    textAnchor="middle"
                    className="doc-flow-tag-text"
                  >
                    {tag.text}
                  </text>
                </g>
              );
            })}
          </g>
        ) : null}
      </svg>

      {/* Semantic mobile fallback (<= 720px; hidden in @media print) */}
      <div className="doc-flow-list" aria-label={ariaLabel}>
        {mobileSummary ? (
          <p className="doc-flow-list-summary">{mobileSummary}</p>
        ) : null}
        {laneGroups.map((group) => (
          <section key={group.id} className="doc-flow-lane-card">
            {lanes.length > 0 ? (
              <div className="doc-flow-lane-card-head">{group.label}</div>
            ) : null}
            <ul className="doc-flow-lane-nodes">
              {group.items.map((node) => {
                const subLines = node.sub
                  ? Array.isArray(node.sub)
                    ? node.sub
                    : [node.sub]
                  : [];
                const outs = outgoingByNode.get(node.id) ?? [];
                const href = safeHref(node.href);
                const toneColor = TONE_VAR[node.tone ?? "muted"];
                return (
                  <li key={node.id} className="doc-flow-list-item">
                    <div className="doc-flow-list-item-head">
                      <span
                        className="fig-key"
                        aria-hidden="true"
                        style={{ color: toneColor }}
                      />
                      {href ? (
                        <a href={href} className="doc-flow-list-link">
                          {node.label}
                        </a>
                      ) : (
                        <span className="doc-flow-list-label">{node.label}</span>
                      )}
                      {node.value ? (
                        <span className="doc-flow-list-value">{node.value}</span>
                      ) : null}
                    </div>
                    {subLines.length > 0 ? (
                      <div className="doc-flow-list-sub">
                        {subLines.join(" · ")}
                      </div>
                    ) : null}
                    {outs.length > 0 ? (
                      <ul className="doc-flow-list-edges">
                        {outs.map((o, idx) => (
                          <li key={idx} className="doc-flow-list-edge">
                            <span aria-hidden="true">→</span> {o.targetLabel}
                            {o.label ? (
                              <span className="doc-flow-list-edge-tag">
                                ({o.label})
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </FigureFrame>
  );
}
