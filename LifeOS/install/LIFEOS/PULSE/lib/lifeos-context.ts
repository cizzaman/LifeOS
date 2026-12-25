/**
 * lifeos-context — the per-turn LifeOS context block for SDK-backed channels.
 *
 * Reads the four files that anchor situational awareness (DA identity,
 * principal identity, TELOS, projects) plus the two hot-layer memory files and
 * assembles a single markdown blob for the SDK system prompt. Extracted from
 * the retired Telegram module (2026-07-15) — the Siri bridge and any future
 * remote channel import it from here.
 */

import { join, resolve, sep } from "path"
import { existsSync, realpathSync } from "fs"
import { readFile } from "fs/promises"
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig"
import { read as readMemory, type ReadResult as MemoryReadResult } from "../../TOOLS/MemoryWriter"
import { getRelevantContext } from "../../TOOLS/MemoryRetriever"
import { homedir } from "node:os";
import {
  findManifestEntry,
  isKnownRoutePath,
  normalizeRoutePath,
  sectionForPath,
  searchAreaForPath,
  type SearchArea,
} from "./nav-manifest";
import { wrapUntrusted } from "./sanitize";
import { pendingProposals } from "./memory-proposals";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
const LIFEOS_DIR = join(HOME, ".claude", "LIFEOS")

// Ceiling on the per-turn LifeOS memory injection — fits DA + PRINCIPAL
// identity + TELOS + active sessions + the two _MEMORY.md hot-layer files
// (ISA ISC-29; worst case ~50k under ISC-30).
const CONTEXT_BLOCK_MAX_CHARS = 60_000

// DA display name from LifeosConfig ([da].name); "LifeOS" fallback (PR #1457).
const DA_NAME = ((): string => {
  try { const n = loadLifeosConfig().da.name; if (n && typeof n === "string" && n.length > 0) return n } catch { /* default */ }
  return "LifeOS"
})()

// Principal display name from LifeosConfig ([principal].name); generic fallback
// keeps a not-yet-configured install functional (public issue #1143).
const PRINCIPAL_NAME = ((): string => {
  try { const n = loadLifeosConfig().principal.name; if (n && typeof n === "string" && n.length > 0) return n } catch { /* default */ }
  return "Principal"
})()

function log(level: "info" | "warn" | "error", msg: string, data?: unknown) {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    level,
    component: "lifeos-context",
    msg,
    ...(data ? { data } : {}),
  }))
}

const CONTEXT_SOURCES: ReadonlyArray<{ rel: string; label: string }> = [
  { rel: "USER/DIGITAL_ASSISTANT/DA_IDENTITY.md", label: "DA_IDENTITY" },
  { rel: "USER/PRINCIPAL/PRINCIPAL_IDENTITY.md", label: "PRINCIPAL_IDENTITY" },
  { rel: "USER/TELOS/PRINCIPAL_TELOS.md", label: "PRINCIPAL_TELOS" },
  { rel: "USER/PROJECTS.md", label: "PROJECTS" },
]

// Hot-layer memory files — read via MemoryWriter.read() so frontmatter, comments,
// and malformed entries are stripped before injection. Mtimes participate in the
// 60s cache invalidation alongside CONTEXT_SOURCES so a fresh Reviewer write is
// visible on the next turn within the cache window (ISA ISC-31).
const MEMORY_SOURCES: ReadonlyArray<{ rel: string; title: string }> = [
  { rel: "USER/PRINCIPAL/PRINCIPAL_MEMORY.md", title: "PRINCIPAL MEMORY" },
  { rel: "USER/DIGITAL_ASSISTANT/DA_MEMORY.md", title: "DA MEMORY" },
]

const CONTEXT_CACHE_TTL_MS = 60_000
let cachedContext: { text: string; builtAt: number; mtimes: Record<string, number> } | null = null

/**
 * Format a hot-layer memory file for injection into the LifeOS CONTEXT block.
 * Header pattern per ISA ISC-25/26/27. Empty file renders the empty-but-ready
 * signal so the model sees the file exists and is wired up.
 */
function formatMemoryBlock(title: string, r: MemoryReadResult): string {
  const header = `## ${title} [${r.count}/${r.cap_entries} entries · ${r.chars_used}/${r.cap_chars} chars]`
  if (r.count === 0) return `${header}\n(no entries yet)`
  return `${header}\n${r.entries.join("\n")}`
}

/**
 * Read the four files that anchor situational awareness — who the principal
 * is, who the DA is, what the principal's goals are, what's in flight today —
 * and assemble a single markdown blob for the SDK system prompt.
 *
 * Cached with a 60s TTL plus per-file mtime invalidation, so a busy session
 * doesn't pay 4 fs reads + assembly per turn but a freshly-edited TELOS or
 * PROJECTS entry takes effect on the very next message. Each file is read with
 * its own try/catch so a missing source degrades to a placeholder rather than
 * blowing up the whole turn.
 */
export async function buildLifeosContextBlock(query?: string): Promise<string> {
  const { stat } = await import("fs/promises")

  // Cheap mtime probe to decide if the cache is still valid. Both the four
  // identity/TELOS/projects sources AND the two hot-layer memory files
  // participate so a Reviewer-driven memory write invalidates the cache on the
  // next turn within the 60s window.
  const mtimes: Record<string, number> = {}
  const probeRels = [
    ...CONTEXT_SOURCES.map((s) => s.rel),
    ...MEMORY_SOURCES.map((s) => s.rel),
  ]
  await Promise.all(probeRels.map(async (rel) => {
    try {
      const st = await stat(join(LIFEOS_DIR, rel))
      mtimes[rel] = st.mtimeMs
    } catch {
      mtimes[rel] = 0
    }
  }))

  // When a query is provided, the relevant-memory injection makes the block
  // query-dependent — skip the static cache. The MemoryRetriever has its own
  // per-query cache that absorbs repeated calls within a turn cluster.
  if (cachedContext && !query) {
    const age = Date.now() - cachedContext.builtAt
    const mtimesUnchanged = Object.entries(mtimes)
      .every(([k, v]) => cachedContext!.mtimes[k] === v)
    if (age < CONTEXT_CACHE_TTL_MS && mtimesUnchanged) {
      return cachedContext.text
    }
  }

  const readSafe = async (rel: string, label: string): Promise<string> => {
    try {
      const raw = await readFile(join(LIFEOS_DIR, rel), "utf8")
      return raw.trim()
    } catch (err) {
      log("warn", "context-block: file unavailable", { rel, error: String(err).slice(0, 120) })
      return `(${label} unavailable on disk)`
    }
  }

  // PROJECTS.md is mostly a stable routing table; the volatile part is the
  // "Open Sessions to Resume" section. Inject only that slice — the rest of
  // the file is reachable via the SDK's Read tool on demand.
  const extractActiveSessions = (projectsBody: string): string => {
    const m = projectsBody.match(/##\s+Open Sessions to Resume[\s\S]*$/)
    return m ? m[0].trim() : "(no Open Sessions section found)"
  }

  const [daIdentity, principalIdentity, principalTelos, projectsBody] = await Promise.all(
    CONTEXT_SOURCES.map(({ rel, label }) => readSafe(rel, label)),
  )
  const activeSessions = extractActiveSessions(projectsBody)

  // Hot-layer memory reads. readMemory degrades gracefully on missing files
  // (returns zero-entry result, ISC-32) and silently drops malformed entries
  // at read time (ISC-19). Both files are validated by MemoryWriter at write
  // time too, so this is belt-and-suspenders, not the primary gate.
  const memoryBlocks = MEMORY_SOURCES.map(({ rel, title }) => {
    try {
      const r = readMemory(join(LIFEOS_DIR, rel))
      if ("code" in r) {
        log("warn", "context-block: memory read returned error", { rel, code: r.code })
        return `## ${title} [0/48 entries · 0/12288 chars]\n(no entries yet)`
      }
      return formatMemoryBlock(title, r)
    } catch (err) {
      log("warn", "context-block: memory read threw", { rel, error: String(err).slice(0, 120) })
      return `## ${title} [0/48 entries · 0/12288 chars]\n(no entries yet)`
    }
  })

  const today = new Date().toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "long", year: "numeric", month: "long", day: "numeric",
    hour: "numeric", minute: "2-digit",
  })

  // Per-turn relevant-memory retrieval (F6). Only runs when a query is given —
  // typically the latest user message in the active exchange. Pure BM25 over
  // the typed-item corpus (KNOWLEDGE + the two _MEMORY.md files); synchronous
  // and cheap. Returns empty string when nothing scores above threshold —
  // keeps the prompt free of irrelevant noise.
  let relevantMemoryBlock = ""
  if (query && query.trim().length > 0) {
    try {
      const ctx = getRelevantContext(query)
      relevantMemoryBlock = ctx.markdownBlock
    } catch (err) {
      log("warn", "context-block: relevant-memory retrieval failed", { error: String(err).slice(0, 120) })
    }
  }

  // Ordering rule (ISA ISC-24 + ISC-76): memory hot-layer blocks land AFTER
  // PRINCIPAL_IDENTITY, BEFORE PRINCIPAL_TELOS. The per-turn RELEVANT MEMORY
  // block lands immediately after the hot-layer, so the model sees:
  //   identity → durable memory → relevant retrieved memory → goals.
  let block = [
    "## LifeOS CONTEXT (refreshed every turn, do not narrate this header)",
    "",
    `**Today:** ${today} (America/Los_Angeles)`,
    "",
    `### About you (${DA_NAME})`,
    daIdentity,
    "",
    `### About ${PRINCIPAL_NAME}`,
    principalIdentity,
    "",
    memoryBlocks[0],
    "",
    memoryBlocks[1],
    ...(relevantMemoryBlock ? ["", relevantMemoryBlock] : []),
    "",
    `### ${PRINCIPAL_NAME}'s TELOS`,
    principalTelos,
    "",
    "### Active sessions / in-flight work",
    activeSessions,
  ].join("\n")

  // Trailing marker tells the model this is a hard cut — it can Read the
  // source files directly if it needs more.
  if (block.length > CONTEXT_BLOCK_MAX_CHARS) {
    block = block.slice(0, CONTEXT_BLOCK_MAX_CHARS - 200) +
      "\n\n…[context truncated to fit per-turn budget — Read the source files directly if you need more]"
  }

  // Only cache the query-free baseline. Query-driven blocks are per-turn.
  if (!query) {
    cachedContext = { text: block, builtAt: Date.now(), mtimes }
  }
  return block
}

// ── Per-turn Ask Panel Context Capture & Injection Isolation (F-080) ─────────

export interface TurnContextInput {
  path?: string | null;
  tab?: string | null;
  selectedRow?: Record<string, unknown> | string | null;
  freshness?: Record<string, unknown> | null;
  enabledModules?: Record<string, boolean> | null;
  /** Optional root override for tests (defaults to ~/.claude/LIFEOS). */
  lifeosDir?: string;
  /** Optional pending-proposals path override for tests. */
  proposalsPath?: string;
}

export interface TurnContextResult {
  validPath: boolean;
  normalizedPath: string;
  rejectedPath: string | null;
  routeLabel: string | null;
  section: string | null;
  searchArea: SearchArea;
  tab: string | null;
  areaSummary: string;
  memorySummary: string;
  pendingProposalsCount: number;
  untrustedSelectedRowBlock: string | null;
  untrustedAreaSnippetBlock: string | null;
  contextMarkdown: string;
  warnings: string[];
}

const SENSITIVE_FIELD_RE =
  /token|secret|password|passwd|api_?key|cookie|authorization|credential|private_?key/i;
const FORBIDDEN_PATH_SEGMENT_RE =
  /(?:^|\/)(?:\.env(?:\.|$)|credentials|secrets|cache|\.git|\.ssh|\.gnupg)(?:\/|$)/i;
const FORBIDDEN_EXT_RE = /\.(?:env|token|key|pem|p12|pfx|secret|credentials|sqlite|db)$/i;
const EXTERNAL_OR_BAD_PATH_RE = /(?:^[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/|\\|\.\.|[\x00-\x1f\x7f])/;
const MAX_SELECTED_ROW_CHARS = 4_000;
const MAX_AREA_SNIPPET_CHARS = 2_000;

function stripSensitiveKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => stripSensitiveKeysDeep(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = stripSensitiveKeysDeep(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function sanitizeTabName(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.replace(/[^a-zA-Z0-9æøåÆØÅ _-]/g, "").trim().slice(0, 80);
  return cleaned || null;
}

async function readSafeAreaSnippet(
  lifeosRoot: string,
  relPath: string,
): Promise<string | null> {
  if (FORBIDDEN_PATH_SEGMENT_RE.test(relPath) || FORBIDDEN_EXT_RE.test(relPath)) {
    return null;
  }
  const absCandidate = resolve(lifeosRoot, relPath);
  if (!existsSync(absCandidate)) return null;
  try {
    const realRoot = realpathSync(lifeosRoot);
    const realFile = realpathSync(absCandidate);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
      return null;
    }
    const raw = await readFile(realFile, "utf8");
    const scrubbed = raw
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
      .replace(/((?:api_?key|token|secret|password)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
      .trim();
    if (!scrubbed) return null;
    return scrubbed.slice(0, MAX_AREA_SNIPPET_CHARS);
  } catch {
    return null;
  }
}

const AREA_PREVIEW_FILES: Partial<Record<SearchArea, string>> = {
  telos: "USER/TELOS/PRINCIPAL_TELOS.md",
  projects: "USER/PROJECTS.md",
  work: "USER/PROJECTS.md",
  memory: "USER/PRINCIPAL/PRINCIPAL_MEMORY.md",
};

/**
 * Capture sanitized, injection-isolated turn context for the Ask panel (F-080).
 *
 * Validates `path` against `nav-manifest.ts` (rejecting unknown, external, or
 * disabled-module paths) and wraps any selected-row or disk-file text with
 * `wrapUntrusted()` so data from tables or files can never mix with system
 * instructions.
 */
export async function buildTurnContext(input: TurnContextInput): Promise<TurnContextResult> {
  const warnings: string[] = [];
  const rawPath = typeof input.path === "string" ? input.path.trim() : "";
  let validPath = true;
  let normalizedPath = "/";
  let rejectedPath: string | null = null;

  if (rawPath.length > 0) {
    if (!rawPath.startsWith("/") || EXTERNAL_OR_BAD_PATH_RE.test(rawPath)) {
      validPath = false;
      rejectedPath = rawPath;
      warnings.push("Ugyldig eller ekstern sti avvist av nav-manifest.");
    } else {
      const clean = normalizeRoutePath(rawPath);
      if (!isKnownRoutePath(clean)) {
        validPath = false;
        rejectedPath = rawPath;
        warnings.push(`Ukjent rute '${clean}' avvist av nav-manifest.`);
      } else {
        const entry = findManifestEntry(clean);
        if (
          entry?.module &&
          input.enabledModules &&
          input.enabledModules[entry.module] === false
        ) {
          validPath = false;
          rejectedPath = rawPath;
          warnings.push(`Ruten '${clean}' tilhører en deaktivert modul (${entry.module}).`);
        } else {
          normalizedPath = clean;
        }
      }
    }
  }

  const entry = findManifestEntry(normalizedPath);
  const routeLabel = entry?.label ?? "Home";
  const section = sectionForPath(normalizedPath);
  const searchArea = searchAreaForPath(normalizedPath);
  const tab = sanitizeTabName(input.tab);

  const lifeosRoot = input.lifeosDir ?? LIFEOS_DIR;

  // Read-only memory and proposal counts (never leaks secrets)
  let memoryEntriesTotal = 0;
  for (const src of MEMORY_SOURCES) {
    try {
      const mem = readMemory(join(lifeosRoot, src.rel));
      if (!("code" in mem)) {
        memoryEntriesTotal += mem.count;
      }
    } catch {
      /* ignore missing memory files in test or fresh environments */
    }
  }

  let pendingProposalsCount = 0;
  try {
    pendingProposalsCount = pendingProposals(input.proposalsPath).length;
  } catch {
    pendingProposalsCount = 0;
  }

  const memorySummary =
    `Aktive minneoppføringer: ${memoryEntriesTotal}. Åpne minneforslag: ${pendingProposalsCount}.`;

  // Read-only area snippet wrapped as untrusted content
  let untrustedAreaSnippetBlock: string | null = null;
  const previewRel = AREA_PREVIEW_FILES[searchArea];
  if (validPath && previewRel) {
    const snippet = await readSafeAreaSnippet(lifeosRoot, previewRel);
    if (snippet) {
      untrustedAreaSnippetBlock = wrapUntrusted(snippet, "lifeos-area-file", normalizedPath);
    }
  }

  // Wrap selected row data strictly inside untrusted boundary tags
  let untrustedSelectedRowBlock: string | null = null;
  if (input.selectedRow !== null && input.selectedRow !== undefined) {
    const serialized =
      typeof input.selectedRow === "string"
        ? input.selectedRow
        : JSON.stringify(stripSensitiveKeysDeep(input.selectedRow), null, 2);
    const trimmed = serialized.trim().slice(0, MAX_SELECTED_ROW_CHARS);
    if (trimmed) {
      untrustedSelectedRowBlock = wrapUntrusted(trimmed, "selected-row", normalizedPath);
    }
  }

  // Compact freshness line (only safe scalar values)
  let freshnessLine = "";
  if (input.freshness && typeof input.freshness === "object") {
    const f = input.freshness as Record<string, unknown>;
    const pct = typeof f.overall_pct === "number" ? `${Math.round(f.overall_pct)}%` : null;
    const grade = typeof f.overall_grade === "string" ? f.overall_grade.slice(0, 12) : null;
    const updatedAt = typeof f.updatedAt === "string" ? f.updatedAt.slice(0, 40) : null;
    const parts = [
      pct ? `ferskhet ${pct}` : null,
      grade ? `grad ${grade}` : null,
      updatedAt ? `oppdatert ${updatedAt}` : null,
    ].filter(Boolean);
    if (parts.length > 0) {
      freshnessLine = `Datagrunnlag: ${parts.join(", ")}.`;
    }
  }

  const areaSummary = [
    `Aktiv side: ${routeLabel} (${normalizedPath}), seksjon: ${section}, søkeområde: ${searchArea}.`,
    tab ? `Aktiv fane: ${tab}.` : null,
    freshnessLine || null,
  ]
    .filter(Boolean)
    .join(" ");

  const markdownParts = [
    "## Aktiv visningskontekst",
    areaSummary,
    memorySummary,
  ];
  if (untrustedSelectedRowBlock) {
    markdownParts.push("", "### Markert rad (ubetrodd data)", untrustedSelectedRowBlock);
  }
  if (untrustedAreaSnippetBlock) {
    markdownParts.push("", "### Utdrag fra aktivt område (ubetrodd data)", untrustedAreaSnippetBlock);
  }

  return {
    validPath,
    normalizedPath,
    rejectedPath,
    routeLabel,
    section,
    searchArea,
    tab,
    areaSummary,
    memorySummary,
    pendingProposalsCount,
    untrustedSelectedRowBlock,
    untrustedAreaSnippetBlock,
    contextMarkdown: markdownParts.join("\n"),
    warnings,
  };
}
