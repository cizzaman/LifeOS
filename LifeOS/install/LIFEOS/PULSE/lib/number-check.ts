/**
 * Deterministic number, citation, and link verifier for AI answers (F-081).
 *
 * No LLM is involved: the same answer text and source corpus always produce
 * the exact same verification result.
 *
 * Responsibilities:
 *   1. Extract numeric figures from the answer (Norwegian/English decimals,
 *      thousand separators, currency, percentages, scales like k/tusen/mill/mrd).
 *   2. Exempt non-figure tokens: dates, standalone years (1900-2100), times,
 *      list markers, ordinals, citation marks [n], link markers [[L1]], and
 *      alphanumeric identifiers (e.g. F-081, v2, SHA-256).
 *   3. Compare each figure against source numbers (direct match, scale/decimal
 *      rounding match, or simple sum/difference/percentage derivations within
 *      1% relative tolerance).
 *   4. Verify all [[Lx]] link keys and [n] source references against registered
 *      sources/links, and produce a sanitized text with unknown [[Lx]] stripped.
 */

export interface NumberCheckSource {
  refId: number;
  label: string;
  text: string;
  numbers?: number[];
  href?: string;
}

export interface VerifyAnswerNumbersOptions {
  /** Allowed link IDs (e.g. ["L1", "L2"] or { L1: ... }). Defaults to L{refId} from sourceValues when omitted. */
  knownLinks?: Iterable<string> | Record<string, unknown>;
  /** Relative tolerance for direct and derived numeric comparisons. Default: 0.01 (1%). */
  toleranceRatio?: number;
}

export interface NumberCheckResult {
  verified: boolean;
  checkedCount: number;
  unverifiedNumbers: string[];
  invalidLinks: string[];
  invalidRefs: number[];
  warnings: string[];
  sanitizedText: string;
}

type NumberUnit = "bare" | "percent" | "points" | "currency";

interface ExtractedNumberToken {
  raw: string;
  start: number;
  end: number;
  /** -1 for explicit minus, +1 for explicit plus, 0 when unsigned */
  sign: -1 | 0 | 1;
  /** Unscaled magnitude as written (always >= 0) */
  mantissa: number;
  /** Signed scaled value */
  value: number;
  /** Alternate interpretation for ambiguous 1,234 (English thousands vs Norwegian 3-decimal) */
  altValue?: number;
  decimals: number;
  scale: number;
  unit: NumberUnit;
  plainInteger: boolean;
}

interface Span {
  start: number;
  end: number;
  reason: string;
}

const MONTHS_RE =
  "januar|februar|mars|april|mai|juni|juli|august|september|oktober|november|desember|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|okt|oct|nov|des|dec";

const LINK_MARKER_RE = /\[\[\s*([A-Za-z]\d+)\s*\]\]/g;
const REF_MARKER_RE = /\[\s*(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)\s*\](?!\s*\()/g;

const GAP = "[ \\u00A0\\u2009\\u202F]";
const CURRENCY_BEFORE = `(?:kr\\.?|NOK|USD|EUR|\\$|€)${GAP}?`;
const NUMBER_CORE =
  `(?:` +
  `\\d{1,3}(?:${GAP}\\d{3})+(?:[,.]\\d+)?` +
  `|\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?` +
  `|\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?` +
  `|\\d+(?:[,.]\\d+)?` +
  `)`;
const SCALE_PART = `(?:mrd\\.?|milliard(?:er)?|mill\\.?|million(?:er)?|mln\\.?|tusen|bn\\b|k(?=${GAP}?(?:kr\\.?|NOK|USD|EUR|\\$|€|\\b)))`;
const CURRENCY_AFTER = `(?:kroner|krone|kr\\.?|NOK|USD|EUR|,-|\\$|€)`;
const UNIT_PART =
  `(?:` +
  `${GAP}?(?<points>%-?poeng|prosentpoeng|pp\\b)` +
  `|${GAP}?(?<percent>%|prosent\\b)` +
  `|${GAP}?(?<scale>${SCALE_PART})(?:${GAP}?(?<scaledCur>${CURRENCY_AFTER}))?` +
  `|${GAP}?(?<curAfter>${CURRENCY_AFTER})` +
  `)`;

const NUMBER_TOKEN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_/])` +
    `(?<curBefore>${CURRENCY_BEFORE})?` +
    `(?<sign>[+\\-\\u2212](?=\\d))?` +
    `(?<core>${NUMBER_CORE})` +
    `${UNIT_PART}?` +
    `(?![\\p{L}\\p{N}_/])`,
  "giu",
);

function normalizeLinkId(raw: string): string {
  const trimmed = raw.trim();
  const unwrapped = trimmed.replace(/^\[\[\s*/, "").replace(/\s*\]\]$/, "");
  return unwrapped.toUpperCase();
}

function collectKnownLinks(
  sourceValues: readonly NumberCheckSource[],
  knownLinks?: Iterable<string> | Record<string, unknown>,
): Set<string> {
  const out = new Set<string>();
  if (knownLinks !== undefined) {
    if (Symbol.iterator in Object(knownLinks)) {
      for (const id of knownLinks as Iterable<string>) {
        if (typeof id === "string" && id.trim()) {
          out.add(normalizeLinkId(id));
        }
      }
    } else {
      for (const key of Object.keys(knownLinks as Record<string, unknown>)) {
        if (key.trim()) {
          out.add(normalizeLinkId(key));
        }
      }
    }
    return out;
  }

  for (const src of sourceValues) {
    if (Number.isInteger(src.refId) && src.refId > 0) {
      out.add(`L${src.refId}`);
    }
  }
  return out;
}

function collectExemptSpans(text: string): Span[] {
  const spans: Span[] = [];
  const addRegex = (re: RegExp, reason: string, accept?: (m: RegExpExecArray) => boolean) => {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (!accept || accept(match)) {
        spans.push({ start: match.index, end: match.index + match[0].length, reason });
      }
    }
  };

  // Link markers [[L1]] and citation marks [1], [1, 2]
  addRegex(new RegExp(LINK_MARKER_RE.source, "g"), "link");
  addRegex(new RegExp(REF_MARKER_RE.source, "g"), "ref");

  // ISO dates: 2026-10-15, 2026-10
  addRegex(/(?<!\p{N})\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?(?!\p{N})/gu, "date");

  // Dot dates: 15.10.2026, 15.10.26, 15.10.
  addRegex(
    /(?<![\p{N},.])(\d{1,2})\.(\d{1,2})\.(?:\d{4}(?!\p{N})|\d{2}(?!\p{N}))?/gu,
    "date",
    (m) => {
      const day = Number(m[1]);
      const month = Number(m[2]);
      return day >= 1 && day <= 31 && month >= 1 && month <= 12;
    },
  );

  // Month dates: "15. oktober", "15 October"
  addRegex(new RegExp(`(?<![\\p{N},.])\\d{1,2}\\.?(?=\\s+(?:${MONTHS_RE})\\b)`, "giu"), "date");

  // Clock times: 09:30, 21:00, 14:05:10
  addRegex(/(?<!\p{N})(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?!\p{N})/gu, "time");

  // Ordinals: 1. kvartal, 2. halvår, 1. tertial
  addRegex(/(?<![\p{N},.])\d{1,2}\.(?=\s*(?:kvartal|halvår|tertial|quarter)\b)/giu, "ordinal");

  // List markers at start of line: "1. ", "2) "
  addRegex(/^[ \t]*\d{1,2}[.)](?=[ \t])/gmu, "list");

  // Code/identifier hyphens like F-081, SHA-256, O-008
  addRegex(/\b[A-Za-z]{1,8}-\d+(?:-\d+)?\b/g, "identifier");

  // Relative paths containing digits like /api/v1/tasks
  addRegex(/(?:\/[A-Za-z0-9._-]+){2,}/g, "path");

  spans.sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start < prev.end) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function overlapsAny(start: number, end: number, spans: readonly Span[]): boolean {
  for (const s of spans) {
    if (s.start >= end) break;
    if (start < s.end && end > s.start) return true;
  }
  return false;
}

function parseCoreNumber(core: string): {
  mantissa: number;
  decimals: number;
  altMantissa?: number;
  hasGrouping: boolean;
} {
  const spaceGapRe = /[ \u00A0\u2009\u202F]/g;

  // 1. Space-grouped thousands: "1 234 567" or "1 234,56" or "1 234.56"
  if (spaceGapRe.test(core)) {
    const compact = core.replace(spaceGapRe, "");
    const decMatch = compact.match(/[,.](\d+)$/);
    const decimals = decMatch ? decMatch[1]!.length : 0;
    const normalized = compact.replace(",", ".");
    return { mantissa: Number(normalized), decimals, hasGrouping: true };
  }

  // 2. Both '.' and ',' present: whichever comes last is the decimal separator
  if (core.includes(".") && core.includes(",")) {
    const lastDot = core.lastIndexOf(".");
    const lastComma = core.lastIndexOf(",");
    if (lastComma > lastDot) {
      // Norwegian/European: 1.234.567,89
      const compact = core.replace(/\./g, "").replace(",", ".");
      const decimals = core.length - lastComma - 1;
      return { mantissa: Number(compact), decimals, hasGrouping: true };
    }
    // English: 1,234,567.89
    const compact = core.replace(/,/g, "");
    const decimals = core.length - lastDot - 1;
    return { mantissa: Number(compact), decimals, hasGrouping: true };
  }

  // 3. Multiple dots: 1.234.567
  if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(core)) {
    return { mantissa: Number(core.replace(/\./g, "")), decimals: 0, hasGrouping: true };
  }

  // 4. Multiple commas: 1,234,567
  if (/^\d{1,3}(?:,\d{3}){2,}$/.test(core)) {
    return { mantissa: Number(core.replace(/,/g, "")), decimals: 0, hasGrouping: true };
  }

  // 5. Single comma followed by exactly 3 digits: ambiguous between English thousands (1,250) and Norwegian 3-decimal (1,250)
  if (/^\d{1,3},\d{3}$/.test(core)) {
    const asDecimal = Number(core.replace(",", "."));
    const asThousands = Number(core.replace(",", ""));
    return {
      mantissa: asThousands,
      altMantissa: asDecimal,
      decimals: 0,
      hasGrouping: true,
    };
  }

  // 6. Single dot followed by exactly 3 digits: ambiguous between Norwegian thousands (1.250) and English 3-decimal (1.250)
  if (/^\d{1,3}\.\d{3}$/.test(core)) {
    const asDecimal = Number(core);
    const asThousands = Number(core.replace(".", ""));
    return {
      mantissa: asDecimal,
      altMantissa: asThousands,
      decimals: 3,
      hasGrouping: false,
    };
  }

  // 7. Standard Norwegian decimal (12,5) or English decimal (12.5) or plain integer (42)
  const commaIdx = core.indexOf(",");
  if (commaIdx >= 0) {
    return {
      mantissa: Number(core.replace(",", ".")),
      decimals: core.length - commaIdx - 1,
      hasGrouping: false,
    };
  }
  const dotIdx = core.indexOf(".");
  if (dotIdx >= 0) {
    return {
      mantissa: Number(core),
      decimals: core.length - dotIdx - 1,
      hasGrouping: false,
    };
  }

  return { mantissa: Number(core), decimals: 0, hasGrouping: false };
}

function parseScale(rawScale: string | undefined): number {
  if (!rawScale) return 1;
  const lower = rawScale.toLowerCase();
  if (lower.startsWith("mrd") || lower.startsWith("milliard") || lower === "bn") {
    return 1_000_000_000;
  }
  if (lower.startsWith("mill") || lower.startsWith("mln")) {
    return 1_000_000;
  }
  if (lower === "tusen" || lower === "k") {
    return 1_000;
  }
  return 1;
}

export function extractNumberTokens(text: string): ExtractedNumberToken[] {
  if (!text) return [];
  const exempt = collectExemptSpans(text);
  const tokens: ExtractedNumberToken[] = [];

  NUMBER_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NUMBER_TOKEN_RE.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (overlapsAny(start, end, exempt)) continue;

    const groups = match.groups ?? {};
    const core = groups.core;
    if (!core) continue;

    const parsed = parseCoreNumber(core);
    if (!Number.isFinite(parsed.mantissa)) continue;

    const rawSign = groups.sign;
    const sign: -1 | 0 | 1 = !rawSign ? 0 : rawSign === "+" ? 1 : -1;
    const scale = parseScale(groups.scale);

    let unit: NumberUnit = "bare";
    if (groups.points) unit = "points";
    else if (groups.percent) unit = "percent";
    else if (groups.curBefore || groups.curAfter || groups.scaledCur || scale > 1) {
      unit = "currency";
    }

    const signedMultiplier = sign === -1 ? -1 : 1;
    const value = parsed.mantissa * scale * signedMultiplier;
    const altValue =
      parsed.altMantissa !== undefined ? parsed.altMantissa * scale * signedMultiplier : undefined;

    const plainInteger =
      sign === 0 && unit === "bare" && parsed.decimals === 0 && !parsed.hasGrouping && scale === 1;

    // Exempt standalone calendar years (1900-2100)
    if (plainInteger && value >= 1900 && value <= 2100) {
      continue;
    }

    tokens.push({
      raw: raw.trim(),
      start,
      end,
      sign,
      mantissa: parsed.mantissa,
      value,
      altValue,
      decimals: parsed.decimals,
      scale,
      unit,
      plainInteger,
    });
  }

  return tokens;
}

function collectSourceNumbers(sourceValues: readonly NumberCheckSource[]): {
  allValues: number[];
  byRefId: Map<number, number[]>;
} {
  const allValues: number[] = [];
  const byRefId = new Map<number, number[]>();

  for (const src of sourceValues) {
    const list: number[] = [];
    if (Array.isArray(src.numbers)) {
      for (const n of src.numbers) {
        if (typeof n === "number" && Number.isFinite(n)) {
          list.push(n);
          allValues.push(n);
        }
      }
    }
    if (typeof src.text === "string" && src.text.trim()) {
      for (const tok of extractNumberTokens(src.text)) {
        list.push(tok.value);
        allValues.push(tok.value);
        if (tok.altValue !== undefined) {
          list.push(tok.altValue);
          allValues.push(tok.altValue);
        }
      }
    }
    byRefId.set(src.refId, list);
  }

  return { allValues, byRefId };
}

function buildDerivedCandidates(values: readonly number[], includeRatios: boolean): number[] {
  // Deduplicate and bound to keep verification fast and deterministic
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    const key = Math.round(v * 1e6);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(v);
      if (unique.length >= 60) break;
    }
  }

  const derived: number[] = [...unique];

  // Pairwise sum and difference
  for (let i = 0; i < unique.length; i++) {
    const a = unique[i]!;
    for (let j = i + 1; j < unique.length; j++) {
      const b = unique[j]!;
      derived.push(a + b);
      derived.push(a - b);
      derived.push(b - a);
      if (includeRatios) {
        if (b !== 0) {
          derived.push((a / b) * 100);
          derived.push(((a - b) / b) * 100);
        }
        if (a !== 0) {
          derived.push((b / a) * 100);
          derived.push(((b - a) / a) * 100);
        }
      }
    }
  }

  // Total sum when 3+ distinct numbers are available
  if (unique.length >= 3) {
    let total = 0;
    for (const v of unique) total += v;
    derived.push(total);
  }

  return derived;
}

function matchesSingleValue(
  token: ExtractedNumberToken,
  candidate: number,
  toleranceRatio: number,
): boolean {
  if (!Number.isFinite(candidate)) return false;

  const checkAgainst = (tokenValue: number, tokenMantissa: number): boolean => {
    // Sign check when the answer wrote an explicit + or -
    if (token.sign === -1 && candidate > 0) return false;
    if (token.sign === 1 && candidate < 0) return false;

    const target = token.sign === 0 ? Math.abs(candidate) : candidate;
    const expected = token.sign === 0 ? Math.abs(tokenValue) : tokenValue;

    // 1. Exact or near-zero match
    if (Math.abs(expected - target) <= 1e-9) return true;

    // 2. Relative tolerance (default 1%)
    const denom = Math.max(Math.abs(target), Math.abs(expected));
    if (denom > 0 && Math.abs(expected - target) / denom <= toleranceRatio) {
      return true;
    }

    // 3. Rounding match at the exact precision and scale written in the answer
    // e.g., 1 234 567 -> "1,2 mill" (scale 1e6, decimals 1) or 12.4% -> "12%" (decimals 0)
    const scaledTarget = Math.abs(candidate) / token.scale;
    const factor = Math.pow(10, token.decimals);
    const rounded = Math.round((scaledTarget + Number.EPSILON) * factor) / factor;
    if (Math.abs(rounded - tokenMantissa) <= 1e-9) {
      return true;
    }

    return false;
  };

  if (checkAgainst(token.value, token.mantissa)) return true;
  if (token.altValue !== undefined) {
    const altMantissa = Math.abs(token.altValue) / token.scale;
    if (checkAgainst(token.altValue, altMantissa)) return true;
  }
  return false;
}

export function sanitizeAnswerLinks(
  answerText: string,
  knownLinkIds: Iterable<string>,
): { text: string; removed: string[]; valid: string[] } {
  const allowed = new Set<string>();
  for (const id of knownLinkIds) {
    if (typeof id === "string" && id.trim()) {
      allowed.add(normalizeLinkId(id));
    }
  }

  const removed: string[] = [];
  const valid: string[] = [];

  const text = answerText
    .replace(new RegExp(LINK_MARKER_RE.source, "g"), (full, rawId: string) => {
      const normalized = normalizeLinkId(rawId);
      if (allowed.has(normalized)) {
        if (!valid.includes(normalized)) valid.push(normalized);
        return `[[${normalized}]]`;
      }
      if (!removed.includes(normalized)) removed.push(normalized);
      return "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([.,;:!?])/g, "$1")
    .trim();

  return { text, removed, valid };
}

export function verifyAnswerNumbers(
  answerText: string,
  sourceValues: Array<NumberCheckSource>,
  options?: VerifyAnswerNumbersOptions,
): NumberCheckResult {
  const toleranceRatio = options?.toleranceRatio ?? 0.01;
  const knownLinks = collectKnownLinks(sourceValues, options?.knownLinks);
  const validRefIds = new Set<number>(
    sourceValues.map((s) => s.refId).filter((id) => Number.isInteger(id) && id > 0),
  );

  const warnings: string[] = [];

  // 1. Verify [[Lx]] link markers
  const linkSanitized = sanitizeAnswerLinks(answerText, knownLinks);
  const invalidLinks = linkSanitized.removed;
  for (const badLink of invalidLinks) {
    warnings.push(`Ukjent lenkereferanse [[${badLink}]] ble fjernet.`);
  }

  // 2. Verify [n] citation references
  const invalidRefs: number[] = [];
  const refRe = new RegExp(REF_MARKER_RE.source, "g");
  let refMatch: RegExpExecArray | null;
  while ((refMatch = refRe.exec(answerText)) !== null) {
    const inner = refMatch[1] ?? "";
    const parts = inner.split(/[,;]/);
    for (const p of parts) {
      const n = Number.parseInt(p.trim(), 10);
      if (!Number.isFinite(n)) continue;
      if (!validRefIds.has(n) && !invalidRefs.includes(n)) {
        invalidRefs.push(n);
        warnings.push(`Ukjent kildereferanse [${n}] finnes ikke i kildegrunnlaget.`);
      }
    }
  }

  // 3. Extract and verify numeric tokens
  const answerTokens = extractNumberTokens(answerText);
  const { allValues } = collectSourceNumbers(sourceValues);
  const derivedWithRatios = buildDerivedCandidates(allValues, true);
  const derivedBasic = buildDerivedCandidates(allValues, false);

  const unverifiedNumbers: string[] = [];

  for (const token of answerTokens) {
    const pool = token.unit === "percent" || token.unit === "points" ? derivedWithRatios : derivedBasic;
    const matched = pool.some((cand) => matchesSingleValue(token, cand, toleranceRatio));
    if (!matched) {
      unverifiedNumbers.push(token.raw);
    }
  }

  if (unverifiedNumbers.length > 0) {
    warnings.push(
      `Fant ${unverifiedNumbers.length} tall som ikke kunne verifiseres mot kildene: ${unverifiedNumbers.join(", ")}.`,
    );
  }

  const verified =
    unverifiedNumbers.length === 0 && invalidLinks.length === 0 && invalidRefs.length === 0;

  return {
    verified,
    checkedCount: answerTokens.length,
    unverifiedNumbers,
    invalidLinks,
    invalidRefs,
    warnings,
    sanitizedText: linkSanitized.text,
  };
}
