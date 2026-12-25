/**
 * Streaming text buffer & answer piece parser for the global Ask panel (F-081).
 *
 * Pure, DOM-free primitives:
 *   - `holdBack(chunk)`: holds trailing partial `[[L1]]` / `[1]` markers across
 *     arbitrary SSE chunk boundaries so raw broken brackets never flash on screen.
 *   - `parseAnswerPieces(text, links, refs)`: splits answer prose into verified
 *     local link buttons (`safeLocalUrl`), `[n]` source evidence buttons, and text.
 *   - `parseSseBuffer(buffer)`: parses SSE `event:` / `data:` frames across chunks.
 */

import { safeLocalUrl } from "../palette/search-kit";

export interface AskLinkEntry {
  id: string;
  title: string;
  href: string;
  sourcePath?: string;
  excerpt?: string;
}

export interface AskRefEntry {
  refId: number;
  title: string;
  sourcePath?: string | null;
  href?: string | null;
  excerpt: string;
}

export type AnswerPiece =
  | { type: "text"; text: string }
  | { type: "link"; id: string; title: string; href: string }
  | { type: "ref"; refId: number; label: string; available: boolean };

export interface HoldBackResult {
  emit: string;
  held: string;
}

/**
 * Trailing partial marker pattern:
 *   - `[[` or `[[L` or `[[L1` or `[[L1]` (missing final `]`)
 *   - `[` or `[1` or `[1, ` or `[1, 2` (incomplete citation ref)
 */
const TRAILING_PARTIAL_MARKER_RE =
  /(?:\[\[(?:\s*[A-Za-z]\d*\s*\]?)?|\[\s*(?:\d{1,3}(?:\s*[,;]\s*\d{0,3})*\s*)?)$/;

/**
 * Splits `chunk` into `{ emit, held }` where `emit` is safe to render immediately
 * and `held` retains any trailing incomplete `[[Lx]]` or `[n]` marker to prepend
 * to the next incoming SSE delta.
 */
export function holdBack(chunk: string): HoldBackResult {
  if (!chunk) return { emit: "", held: "" };
  const match = chunk.match(TRAILING_PARTIAL_MARKER_RE);
  if (!match || match.index === undefined) {
    return { emit: chunk, held: "" };
  }
  return {
    emit: chunk.slice(0, match.index),
    held: chunk.slice(match.index),
  };
}

/** Stateful helper for feeding streaming chunks and flushing on stream end. */
export function createMarkerStreamBuffer() {
  let pending = "";
  return {
    push(delta: string): string {
      const combined = pending + delta;
      const { emit, held } = holdBack(combined);
      pending = held;
      return emit;
    },
    flush(): string {
      const rest = pending;
      pending = "";
      return rest;
    },
    peek(): string {
      return pending;
    },
  };
}

const TOKEN_RE =
  /\[\[\s*([A-Za-z]\d+)\s*\]\]|\[\s*(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)\s*\](?!\s*\()/g;

/**
 * Parses an answer string into ordered `text`, verified local `link`, and `ref`
 * pieces.
 *
 * Security invariants:
 *   - Only `[[Lx]]` keys present in `links` whose `href` passes `safeLocalUrl()`
 *     become clickable `{ type: "link" }` pieces.
 *   - Unknown `[[Lx]]` or unsafe external URLs never produce clickable links.
 *   - Markdown links like `[1](https://...)` are excluded by negative lookahead.
 */
export function parseAnswerPieces(
  text: string,
  links?: Readonly<Record<string, AskLinkEntry>> | null,
  refs?: readonly AskRefEntry[] | null,
): AnswerPiece[] {
  if (!text) return [];

  const normalizedLinks = new Map<string, AskLinkEntry>();
  if (links) {
    for (const [key, entry] of Object.entries(links)) {
      if (!entry || typeof entry.href !== "string") continue;
      normalizedLinks.set(key.trim().toUpperCase(), entry);
    }
  }

  const refById = new Map<number, AskRefEntry>();
  if (refs) {
    for (const r of refs) {
      if (r && typeof r.refId === "number") {
        refById.set(r.refId, r);
      }
    }
  }

  const pieces: AnswerPiece[] = [];
  const pushText = (t: string) => {
    if (!t) return;
    const prev = pieces[pieces.length - 1];
    if (prev && prev.type === "text") {
      prev.text += t;
    } else {
      pieces.push({ type: "text", text: t });
    }
  };

  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const end = TOKEN_RE.lastIndex;

    if (start > cursor) {
      pushText(text.slice(cursor, start));
    }

    const linkKey = match[1];
    const refRaw = match[2];

    if (linkKey) {
      const upperKey = linkKey.toUpperCase();
      const found = normalizedLinks.get(upperKey);
      if (found) {
        const safeHref = safeLocalUrl(found.href, "");
        if (safeHref) {
          pieces.push({
            type: "link",
            id: upperKey,
            title: found.title?.trim() || upperKey,
            href: safeHref,
          });
        } else {
          // Unsafe URL rejected: degrade safely to non-clickable label
          pushText(found.title?.trim() || "");
        }
      } else {
        // Unverified link marker stays plain text
        pushText(match[0]);
      }
    } else if (refRaw) {
      const nums = refRaw
        .split(/[,;]/)
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isInteger(n) && n >= 1);

      if (nums.length === 0) {
        pushText(match[0]);
      } else {
        nums.forEach((n, idx) => {
          if (idx > 0) pushText(" ");
          const known = refById.get(n);
          pieces.push({
            type: "ref",
            refId: n,
            label: known?.title ? `${n}: ${known.title}` : `Kilde ${n}`,
            available: refById.size === 0 ? true : refById.has(n),
          });
        });
      }
    }

    cursor = end;
  }

  if (cursor < text.length) {
    pushText(text.slice(cursor));
  }

  return pieces;
}

export interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

/**
 * Incrementally parses SSE frames from a text buffer, returning complete events
 * and the remaining incomplete trailing fragment.
 */
export function parseSseBuffer(buffer: string): {
  events: ParsedSseEvent[];
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: ParsedSseEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // comment / ping keepalive
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n");
    try {
      const parsed = JSON.parse(rawData);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        events.push({ event: eventName, data: parsed as Record<string, unknown> });
      }
    } catch {
      /* ignore malformed JSON frame */
    }
  }

  return { events, rest };
}
