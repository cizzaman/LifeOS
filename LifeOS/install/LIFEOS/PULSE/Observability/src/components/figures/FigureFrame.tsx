"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface FigureFrameProps {
  id?: string;
  caption?: string;
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
}

export function FigureFrame({
  id,
  caption,
  ariaLabel,
  className,
  children,
}: FigureFrameProps) {
  return (
    <figure
      id={id}
      className={cn("doc-figure", className)}
      aria-label={ariaLabel}
    >
      {children}
      {caption ? (
        <figcaption className="doc-figure-caption">{caption}</figcaption>
      ) : null}
    </figure>
  );
}
