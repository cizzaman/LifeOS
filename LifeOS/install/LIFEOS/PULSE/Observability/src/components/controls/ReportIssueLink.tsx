"use client";

/**
 * Restrained issue-report link for error panels and error pages (F-089).
 * Routes the user to `/wishes?fra=<sanitized-path>&type=feil&title=<short-error>`,
 * stripping control characters, query strings, fragments, and external hosts so no
 * private parameters leak into the prefilled wish URL.
 */

import Link from "next/link";
import { Flag } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ReportIssueHrefOptions {
  fromPath?: string;
  errorTitle?: string;
  wishType?: string;
}

export interface ReportIssueLinkProps extends ReportIssueHrefOptions {
  label?: string;
  className?: string;
}

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]+/g;

/** Sanitize a route path by stripping host/scheme, query strings, fragments, and control characters. */
export function sanitizeReportPath(rawPath?: string): string {
  if (!rawPath) return "/";
  let cleaned = rawPath.replace(CONTROL_CHARS_RE, "").trim();
  // Strip any accidental scheme + authority
  cleaned = cleaned.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  // Strip query strings and hash fragments so private parameters never leak
  const qIdx = cleaned.search(/[?#]/);
  if (qIdx !== -1) cleaned = cleaned.slice(0, qIdx);
  cleaned = cleaned.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");
  if (!cleaned.startsWith("/")) cleaned = `/${cleaned}`;
  if (cleaned.length > 1 && cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
  return cleaned || "/";
}

/** Sanitize short error title for URL prefilling (strips control chars and caps length). */
export function sanitizeReportTitle(rawTitle?: string, maxLen = 120): string {
  if (!rawTitle) return "";
  const singleLine = rawTitle
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, maxLen).trimEnd();
}

export function buildReportIssueHref(opts: ReportIssueHrefOptions): string {
  const fra = sanitizeReportPath(opts.fromPath);
  const type = (opts.wishType ?? "feil").replace(CONTROL_CHARS_RE, "").trim() || "feil";
  const title = sanitizeReportTitle(opts.errorTitle);

  const params = new URLSearchParams();
  params.set("fra", fra);
  params.set("type", type);
  if (title) params.set("title", title);
  return `/wishes?${params.toString()}`;
}

export function ReportIssueLink({
  fromPath,
  errorTitle,
  wishType = "feil",
  label = "Meld fra",
  className,
}: ReportIssueLinkProps) {
  const resolvedPath =
    fromPath ??
    (typeof window !== "undefined" ? window.location.pathname : "/");
  const href = buildReportIssueHref({
    fromPath: resolvedPath,
    errorTitle,
    wishType,
  });

  return (
    <Link href={href} className={cn("report-issue-link print-hidden", className)}>
      <Flag className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      <span>{label}</span>
    </Link>
  );
}

export default ReportIssueLink;
