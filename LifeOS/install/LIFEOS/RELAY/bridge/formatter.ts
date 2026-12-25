import type { IncomingTapback } from "./types";

// ANSI CSI, OSC, and single-char escape codes
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

// Decorative terminal banners (box drawing, long equals/dash rules)
const BANNER_LINE_PATTERN = /^\s*[═─━┏┓┗┛┃╔╗╚╝║█▓▒░┌┐└┘│─*=#_-]{6,}\s*$/;

const THANKS_EXACT = new Set([
  "takk",
  "tusen takk",
  "takk skal du ha",
  "mange takk",
  "takker",
  "thanks",
  "thank you",
  "thx",
  "ty",
  "ok cool",
  "ok thanks",
  "ok takk",
  "okay thanks",
  "perfekt",
  "perfect",
  "flott",
  "supert",
  "topp",
  "knall",
  "strålende",
  "awesome",
  "great",
  "nice",
  "cool",
  "got it",
  "skjønner",
  "den er grei",
  "den er god",
  "fint",
  "bra",
  "❤️",
  "❤",
  "🙏",
]);

const STOP_EXACT = new Set([
  "stop",
  "stopp",
  "cancel",
  "avbryt",
  "abort",
  "kill",
  "stans",
  "stopp nå",
  "stop now",
]);

const STOP_PREFIXES = [
  /^stopp\s+(jobben|oppgaven|økten|okten|den|det|kjøringen|kjoringen|alt)\b/i,
  /^stop\s+(the\s+)?(job|task|session|run|it|everything|now)\b/i,
  /^avbryt\s+(jobben|oppgaven|økten|okten|den|det|alt)\b/i,
  /^cancel\s+(the\s+)?(job|task|session|run|it|everything)\b/i,
];

const APPROVE_EXACT = new Set([
  "ja",
  "j",
  "yes",
  "y",
  "yep",
  "yup",
  "ok",
  "okay",
  "kjør",
  "kjor",
  "kjør på",
  "kjor pa",
  "godkjenn",
  "godkjent",
  "approve",
  "approved",
  "go",
  "go ahead",
  "do it",
  "gjør det",
  "gjor det",
  "👍",
]);

const REJECT_EXACT = new Set([
  "nei",
  "n",
  "no",
  "nope",
  "nah",
  "avvis",
  "avslå",
  "avsla",
  "reject",
  "rejected",
  "deny",
  "ikke",
  "ikke gjør det",
  "ikke gjor det",
  "don't",
  "dont",
  "skip",
  "drop",
  "dropp det",
  "👎",
]);

function normalizeShortUtterance(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[!.,?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips all ANSI escape sequences and non-printable control characters
 * (preserving tabs and newlines).
 */
export function stripAnsi(text: string): string {
  return (
    text
      .replace(ANSI_PATTERN, "")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
  );
}

/**
 * Cleans CLI / Claude Code output so it reads cleanly in iMessage/SMS/Telegram:
 * removes ANSI escapes, drops wide box-drawing banners, trims excess blank lines.
 */
export function cleanClaudeOutput(raw: string): string {
  const withoutAnsi = stripAnsi(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = withoutAnsi.split("\n");
  const kept: string[] = [];

  for (const line of lines) {
    if (BANNER_LINE_PATTERN.test(line)) {
      continue;
    }
    // Drop pure LifeOS status-line / algorithm framing banners if emitted
    if (/^\s*\[(?:PreToolGuard|LifeOS|Algorithm|Hook)\]\s*$/i.test(line)) {
      continue;
    }
    kept.push(line.replace(/[ \t]+$/g, ""));
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Splits a long response cleanly for SMS, iMessage, or Telegram without
 * breaking mid-word or mid-paragraph whenever possible.
 */
export function splitForMessaging(text: string, maxLength = 1500): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLength) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining.trim());
      break;
    }

    const minSplit = Math.floor(maxLength * 0.4);
    let splitIdx = remaining.lastIndexOf("\n\n", maxLength);
    if (splitIdx < minSplit) {
      splitIdx = remaining.lastIndexOf("\n", maxLength);
    }
    if (splitIdx < minSplit) {
      // Try sentence boundary
      const window = remaining.slice(0, maxLength);
      const sentenceMatch = /[.!?]\s+(?=[^\s])/.exec(
        window.split("").reverse().join(""),
      );
      if (sentenceMatch) {
        const idxFromEnd = sentenceMatch.index;
        const candidate = maxLength - idxFromEnd;
        if (candidate >= minSplit && candidate <= maxLength) {
          splitIdx = candidate;
        }
      }
    }
    if (splitIdx < minSplit) {
      splitIdx = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitIdx < minSplit) {
      splitIdx = maxLength;
    }

    const chunk = remaining.slice(0, splitIdx).trim();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(splitIdx).trimStart();
  }

  return chunks;
}

/**
 * Detects acknowledgement / thanks messages where a ❤️ reaction is better
 * than firing up a new Claude session and sending another text message.
 */
export function isThanksMessage(text: string): boolean {
  const norm = normalizeShortUtterance(text);
  if (!norm) return false;
  if (THANKS_EXACT.has(norm)) return true;
  if (/^(takk|tusen takk|thanks|thank you|perfekt|flott|supert|topp|awesome|great)\b/i.test(norm)) {
    // Only treat short pure-gratitude replies as thanks (avoid swallowing follow-up instructions)
    const words = norm.split(" ");
    if (words.length <= 4 && !/\b(men|og|kan|vil|sjekk|fiks|lag|send|kjør|but|and|can|please|check|fix|run)\b/i.test(norm)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects stop / cancel commands that should immediately terminate a running session.
 */
export function isStopCommand(text: string): boolean {
  const norm = normalizeShortUtterance(text);
  if (!norm) return false;
  if (STOP_EXACT.has(norm)) return true;
  return STOP_PREFIXES.some((pattern) => pattern.test(norm));
}

/**
 * Parses an explicit approval or rejection from message text or tapback.
 */
export function parseApprovalReply(
  text: string,
  tapback?: IncomingTapback,
): "approve" | "reject" | null {
  if (tapback?.type === "approve") return "approve";
  if (tapback?.type === "reject") return "reject";

  const norm = normalizeShortUtterance(text);
  if (!norm) return null;
  if (APPROVE_EXACT.has(norm)) return "approve";
  if (REJECT_EXACT.has(norm)) return "reject";
  return null;
}

/**
 * Produces a concise spoken summary (1 to maxSentences sentences) suitable
 * for optional short voice replies.
 */
export function summarizeForVoice(text: string, maxSentences = 2): string {
  const stripped = cleanClaudeOutput(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_#>~[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) return "";

  const sentences = stripped
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return sentences.slice(0, Math.max(1, maxSentences)).join(" ").trim();
}
