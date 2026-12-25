/**
 * XSS-safe plain-text and sober HTML email template renderer.
 *
 * All dynamic fields are escaped via `escapeHtml()`, headers are stripped of
 * CR/LF control characters, action URLs are validated (only `https://` or local
 * `/` paths), and templates contain zero scripts, iframes, or external trackers.
 */

export type MailTemplateKind =
  | "wish_notice"
  | "cron_alert"
  | "security_alert"
  | "automation_summary"
  | "system_notice"
  | "generic";

export interface MailTemplateDetail {
  label: string;
  value: string;
}

export interface MailTemplateInput {
  template: MailTemplateKind | string;
  subject: string;
  heading?: string;
  intro?: string;
  paragraphs?: string[];
  details?: MailTemplateDetail[];
  quotedLabel?: string;
  quotedText?: string;
  actionLabel?: string;
  actionUrl?: string;
  footerNote?: string;
}

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/** Strip CR/LF and ASCII control characters to prevent email header injection. */
export function sanitizeHeaderValue(value: string, maxLen = 200): string {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function sanitizeActionUrl(url?: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function renderMailTemplate(input: MailTemplateInput): RenderedMail {
  const subject = sanitizeHeaderValue(input.subject || "LifeOS Pulse Notification");
  const heading = (input.heading ?? subject).trim();
  const intro = input.intro?.trim() ?? "";
  const paragraphs = (input.paragraphs ?? []).map((p) => p.trim()).filter(Boolean);
  const details = (input.details ?? [])
    .map((d) => ({ label: d.label.trim(), value: d.value.trim() }))
    .filter((d) => d.label.length > 0 && d.value.length > 0);
  const quotedLabel = input.quotedLabel?.trim() || "Quoted content";
  const quotedText = input.quotedText?.trim() ?? "";
  const safeActionUrl = sanitizeActionUrl(input.actionUrl);
  const actionLabel = input.actionLabel?.trim() || "Open in LifeOS";
  const footerNote =
    input.footerNote?.trim() || "Sent by LifeOS Pulse. No tracking pixels or external assets.";

  // ── Plain-text rendering ──
  const textLines: string[] = [heading, ""];
  if (intro) {
    textLines.push(intro, "");
  }
  if (details.length > 0) {
    for (const d of details) {
      textLines.push(`${d.label}: ${d.value}`);
    }
    textLines.push("");
  }
  for (const p of paragraphs) {
    textLines.push(p, "");
  }
  if (quotedText) {
    textLines.push(`${quotedLabel}:`);
    for (const line of quotedText.split(/\r?\n/)) {
      textLines.push(`> ${line}`);
    }
    textLines.push("");
  }
  if (safeActionUrl) {
    textLines.push(`${actionLabel}: ${safeActionUrl}`, "");
  }
  textLines.push("---", footerNote);

  // ── Sober flat HTML rendering (zero scripts, zero external resources) ──
  const htmlParts: string[] = [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(subject)}</title>`,
    "</head>",
    '<body style="margin:0;padding:24px;background:#f0f5ec;color:#1c2119;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;font-size:14px;line-height:1.6;font-weight:400;">',
    '<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #d7e0d2;border-radius:10px;padding:24px;">',
    `<h1 style="margin:0 0 12px 0;font-size:18px;line-height:1.3;font-weight:500;color:#1c2119;">${escapeHtml(heading)}</h1>`,
  ];

  if (intro) {
    htmlParts.push(`<p style="margin:0 0 14px 0;color:#2c3329;">${escapeHtml(intro)}</p>`);
  }

  if (details.length > 0) {
    htmlParts.push(
      '<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 16px 0;border-top:1px solid #e2e8de;">',
    );
    for (const d of details) {
      htmlParts.push(
        "<tr>" +
          `<td style="padding:8px 12px 8px 0;border-bottom:1px solid #e2e8de;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#556050;width:36%;vertical-align:top;">${escapeHtml(d.label)}</td>` +
          `<td style="padding:8px 0;border-bottom:1px solid #e2e8de;font-size:13px;color:#1c2119;vertical-align:top;">${escapeHtml(d.value)}</td>` +
          "</tr>",
      );
    }
    htmlParts.push("</table>");
  }

  for (const p of paragraphs) {
    htmlParts.push(`<p style="margin:0 0 12px 0;color:#1c2119;">${escapeHtml(p)}</p>`);
  }

  if (quotedText) {
    htmlParts.push(
      `<div style="margin:14px 0;padding:12px 14px;background:#f6f9f4;border:1px solid #d7e0d2;border-left:3px solid #4a7c59;border-radius:6px;">` +
        `<div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#556050;margin-bottom:6px;">${escapeHtml(quotedLabel)}</div>` +
        `<div style="white-space:pre-wrap;font-size:13px;color:#1c2119;">${escapeHtml(quotedText)}</div>` +
        "</div>",
    );
  }

  if (safeActionUrl) {
    htmlParts.push(
      `<p style="margin:16px 0 0 0;"><a href="${escapeHtml(safeActionUrl)}" style="display:inline-block;padding:8px 14px;border:1px solid #1c2119;border-radius:8px;color:#1c2119;text-decoration:none;font-size:13px;font-weight:500;">${escapeHtml(actionLabel)}</a></p>`,
    );
  }

  htmlParts.push(
    `<hr style="border:none;border-top:1px solid #e2e8de;margin:20px 0 12px 0;">`,
    `<p style="margin:0;font-size:12px;color:#556050;">${escapeHtml(footerNote)}</p>`,
    "</div></body></html>",
  );

  return {
    subject,
    text: textLines.join("\n"),
    html: htmlParts.join(""),
  };
}
