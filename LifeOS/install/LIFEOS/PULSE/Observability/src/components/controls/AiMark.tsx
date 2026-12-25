"use client";

/**
 * AI provenance and usage disclosure indicators (F-036).
 * - `AiUse`: filled 7px dot "Bruker AI" vs hollow 7px dot "Uten AI".
 * - `AiMark`: provenance badge (`draft` | `approved` | `generated`) with optional `by` / `at`.
 * - `AiBadge`: compact combined pill wrapper.
 */

import { cn } from "@/lib/utils";

export interface AiUseProps {
  usesAi: boolean;
  label?: string;
  className?: string;
}

export function AiUse({ usesAi, label, className }: AiUseProps) {
  const text = label ?? (usesAi ? "Bruker AI" : "Uten AI");
  return (
    <span
      className={cn("ai-use-badge", usesAi ? "is-ai" : "is-no-ai", className)}
      data-uses-ai={usesAi ? "true" : "false"}
    >
      <span
        aria-hidden="true"
        className={cn("ai-use-dot", usesAi ? "is-filled" : "is-hollow")}
      />
      <span>{text}</span>
    </span>
  );
}

export type AiMarkStatus = "draft" | "approved" | "generated";

export interface AiMarkProps {
  status: AiMarkStatus;
  by?: string;
  at?: string;
  className?: string;
}

const STATUS_META: Record<AiMarkStatus, { label: string; color: string; filled: boolean }> = {
  draft: { label: "AI-utkast", color: "var(--warn)", filled: false },
  approved: { label: "Godkjent", color: "var(--viz-good)", filled: true },
  generated: { label: "AI-generert", color: "var(--primary)", filled: true },
};

export function AiMark({ status, by, at, className }: AiMarkProps) {
  const meta = STATUS_META[status];
  const detailParts = [by, at].filter(Boolean);

  return (
    <span
      className={cn("ai-mark-badge", `is-${status}`, className)}
      data-ai-status={status}
    >
      <span
        aria-hidden="true"
        className="fig-key is-round"
        style={{
          color: meta.color,
          ...(meta.filled ? { background: meta.color } : { background: "transparent" }),
        }}
      />
      <span className="ai-mark-label">{meta.label}</span>
      {detailParts.length > 0 && (
        <span className="ai-mark-meta">{detailParts.join(" · ")}</span>
      )}
    </span>
  );
}

export interface AiBadgeProps {
  usesAi?: boolean;
  status?: AiMarkStatus;
  by?: string;
  at?: string;
  label?: string;
  className?: string;
}

export function AiBadge({ usesAi, status, by, at, label, className }: AiBadgeProps) {
  if (status) {
    return <AiMark status={status} by={by} at={at} className={className} />;
  }
  return <AiUse usesAi={Boolean(usesAi)} label={label} className={className} />;
}

export default AiMark;
