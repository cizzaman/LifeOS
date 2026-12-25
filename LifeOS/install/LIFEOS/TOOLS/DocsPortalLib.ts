/**
 * Shared library for the LifeOS Living Documentation Portal: manifest loading,
 * deterministic SHA-256 source fingerprinting, drift evaluation, state stamping,
 * and prose/integrity validation.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type PortalFigureKind =
  | "flow"
  | "day"
  | "steps"
  | "bars"
  | "levels"
  | "matrix"
  | "track";

export interface PortalPart {
  id: string;
  number: string;
  title: string;
  summary: string;
  chapters: string[];
}

export interface PortalManifest {
  version: number;
  title: string;
  subtitle: string;
  parts: PortalPart[];
}

export interface PortalSection {
  id: string;
  heading: string;
  body: string;
}

export interface PortalRule {
  id: string;
  title: string;
  detail: string;
}

export interface PortalCodeRef {
  label: string;
  path: string;
  note: string;
}

export interface PortalFigureSpec {
  kind: PortalFigureKind;
  id: string;
  caption: string;
}

export interface PortalChapter {
  id: string;
  number: string;
  partId: string;
  title: string;
  summary: string;
  sources: string[];
  pages: string[];
  sections: PortalSection[];
  rules: PortalRule[];
  code: PortalCodeRef[];
  docs: string[];
  terms: string[];
  figure?: PortalFigureSpec;
}

export interface GlossaryEntry {
  id: string;
  term: string;
  definition: string;
  chapterId?: string;
  related?: string[];
}

export interface PortalGlossary {
  version: number;
  entries: GlossaryEntry[];
}

export interface PortalStateRepoStats {
  chapters: number;
  sourceFiles: number;
  testFiles?: number;
  docFiles?: number;
  toolsCount?: number;
  commits?: number;
}

export interface PortalState {
  version: number;
  stampedAt: string | null;
  commit: string | null;
  chapters: Record<string, string>;
  repository?: PortalStateRepoStats;
}

export interface ResolvedPortalPaths {
  rootDir: string;
  lifeosDir: string;
  documentationDir: string;
  portalDir: string;
  manifestPath: string;
  glossaryPath: string;
  statePath: string;
  chaptersDir: string;
}

export interface FileFingerprint {
  path: string;
  sha256: string;
}

export interface ChapterFingerprintResult {
  sha256: string;
  files: FileFingerprint[];
  missing: string[];
}

export type ChapterDriftStatus = "fresh" | "drifted" | "missing_source";

export interface ChapterDriftEntry {
  id: string;
  number: string;
  title: string;
  status: ChapterDriftStatus;
  currentHash: string;
  stampedHash: string | null;
  missingSources: string[];
  sourceFileCount: number;
}

export interface PortalDriftReport {
  rootDir: string;
  portalDir: string;
  stampedAt: string | null;
  commit: string | null;
  totalChapters: number;
  freshChapters: number;
  driftedChapters: number;
  missingSourceChapters: number;
  summaryText: string;
  chapters: ChapterDriftEntry[];
  repository?: PortalStateRepoStats;
}

export interface StampPortalOptions {
  commit?: string;
  allowNoGit?: boolean;
  allowMissing?: boolean;
  now?: Date;
}

export interface LoadedPortalData {
  paths: ResolvedPortalPaths;
  manifest: PortalManifest;
  chapters: PortalChapter[];
  glossary: PortalGlossary;
  state: PortalState;
}

export interface PortalValidationIssue {
  scope: string;
  rule: string;
  message: string;
}

export const EXCLUDED_SOURCE_DIRS = new Set([
  "node_modules",
  ".next",
  "out",
  ".git",
  ".turbo",
  "dist",
  "build",
  "coverage",
  ".cache",
]);

const SKIPPED_RUNTIME_EXTS = new Set([".sqlite", ".sqlite-wal", ".sqlite-shm", ".db-wal", ".db-shm"]);
const VALID_FIGURE_KINDS = new Set<PortalFigureKind>([
  "flow",
  "day",
  "steps",
  "bars",
  "levels",
  "matrix",
  "track",
]);

const LIFEOS_REPO_PREFIX = "LifeOS/install/LIFEOS/";
const DASH_PUNCTUATION_RE = /\s[–—-]\s|[—–]/u;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[a-z]{2,}/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.split(sep).join("/").replace(/\\/g, "/");
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal + sep);
}

/**
 * Resolve default repository/LifeOS root relative to this library file when no
 * explicit rootDir is provided by the caller.
 */
export function resolveDefaultPortalRoot(): string {
  // This file lives in <repo>/LifeOS/install/LIFEOS/TOOLS/DocsPortalLib.ts
  // or in an installed layout at ~/.claude/LIFEOS/TOOLS/DocsPortalLib.ts.
  const toolsDir = resolve(import.meta.dir);
  const lifeosCandidate = resolve(toolsDir, "..");
  const repoCandidate = resolve(toolsDir, "..", "..", "..", "..");

  if (existsSync(join(repoCandidate, "LifeOS", "install", "LIFEOS", "DOCUMENTATION", "portal", "manifest.json"))) {
    return repoCandidate;
  }
  if (existsSync(join(lifeosCandidate, "DOCUMENTATION", "portal", "manifest.json"))) {
    return lifeosCandidate;
  }
  return process.cwd();
}

/**
 * Locate the portal directory under either a git repository checkout
 * (`<root>/LifeOS/install/LIFEOS/DOCUMENTATION/portal`) or a direct LIFEOS
 * installation/test fixture (`<root>/DOCUMENTATION/portal`).
 */
export function resolvePortalPaths(rootDir?: string): ResolvedPortalPaths {
  const absRoot = resolve(rootDir ?? resolveDefaultPortalRoot());
  const repoLifeos = join(absRoot, "LifeOS", "install", "LIFEOS");
  const repoPortal = join(repoLifeos, "DOCUMENTATION", "portal");
  const directPortal = join(absRoot, "DOCUMENTATION", "portal");

  let lifeosDir: string;
  let portalDir: string;

  if (existsSync(join(repoPortal, "manifest.json")) || existsSync(repoPortal)) {
    lifeosDir = repoLifeos;
    portalDir = repoPortal;
  } else if (existsSync(join(directPortal, "manifest.json")) || existsSync(directPortal)) {
    lifeosDir = absRoot;
    portalDir = directPortal;
  } else if (existsSync(repoLifeos)) {
    lifeosDir = repoLifeos;
    portalDir = repoPortal;
  } else {
    lifeosDir = absRoot;
    portalDir = directPortal;
  }

  return {
    rootDir: absRoot,
    lifeosDir,
    documentationDir: join(lifeosDir, "DOCUMENTATION"),
    portalDir,
    manifestPath: join(portalDir, "manifest.json"),
    glossaryPath: join(portalDir, "glossary.json"),
    statePath: join(portalDir, "state.json"),
    chaptersDir: join(portalDir, "chapters"),
  };
}

function normalizeRelativeSource(raw: string): string | null {
  if (typeof raw !== "string") return null;
  if (raw.includes("\0")) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) return null;

  const posix = trimmed.replace(/\\/g, "/").replace(/\/+$/g, "");
  if (!posix) return null;
  const parts = posix.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return posix;
}

function resolveCandidateSourceAbs(
  absRoot: string,
  normalizedRel: string,
): { absPath: string; displayRel: string } | null {
  const direct = resolve(absRoot, normalizedRel);
  if (existsSync(direct)) {
    return { absPath: direct, displayRel: normalizedRel };
  }

  // Installed LIFEOS root fallback: map `LifeOS/install/LIFEOS/...` to `<root>/...`
  // only when `<root>/LifeOS/install/LIFEOS` does not exist and `<root>/DOCUMENTATION/portal` does.
  if (
    normalizedRel.startsWith(LIFEOS_REPO_PREFIX) &&
    !existsSync(join(absRoot, "LifeOS", "install", "LIFEOS")) &&
    existsSync(join(absRoot, "DOCUMENTATION", "portal"))
  ) {
    const mappedRel = normalizedRel.slice(LIFEOS_REPO_PREFIX.length);
    const mappedAbs = resolve(absRoot, mappedRel);
    if (existsSync(mappedAbs)) {
      return { absPath: mappedAbs, displayRel: normalizedRel };
    }
  }

  return null;
}

function walkSourceTree(
  dirAbs: string,
  displayPrefix: string,
  realRoot: string,
  visitedDirs: Set<string>,
  collected: Map<string, string>,
): void {
  let realDir: string;
  try {
    realDir = realpathSync(dirAbs);
  } catch {
    return;
  }
  if (!isInsideRoot(realDir, realRoot)) return;
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  let entries: Dirent[];
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }

  // Sort entries deterministically before descending.
  entries.sort((a: Dirent, b: Dirent) => compareStrings(a.name, b.name));

  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const entryAbs = join(dirAbs, entry.name);
    const entryRel = displayPrefix ? `${displayPrefix}/${entry.name}` : entry.name;

    let lst;
    try {
      lst = lstatSync(entryAbs);
    } catch {
      continue;
    }

    if (lst.isSymbolicLink()) {
      // Strictly exclude any symlink resolving outside rootDir; also skip broken symlinks.
      try {
        const realTarget = realpathSync(entryAbs);
        if (!isInsideRoot(realTarget, realRoot)) {
          continue;
        }
        const targetStat = lstatSync(realTarget);
        if (targetStat.isDirectory()) {
          if (EXCLUDED_SOURCE_DIRS.has(entry.name)) continue;
          walkSourceTree(realTarget, entryRel, realRoot, visitedDirs, collected);
        } else if (targetStat.isFile()) {
          const lower = entry.name.toLowerCase();
          if (SKIPPED_RUNTIME_EXTS.has(extname(lower)) || lower.endsWith(".sqlite-wal") || lower.endsWith(".sqlite-shm")) {
            continue;
          }
          collected.set(entryRel, realTarget);
        }
      } catch {
        continue;
      }
      continue;
    }

    if (lst.isDirectory()) {
      if (EXCLUDED_SOURCE_DIRS.has(entry.name)) continue;
      walkSourceTree(entryAbs, entryRel, realRoot, visitedDirs, collected);
      continue;
    }

    if (lst.isFile()) {
      const lower = entry.name.toLowerCase();
      if (SKIPPED_RUNTIME_EXTS.has(extname(lower)) || lower.endsWith(".sqlite-wal") || lower.endsWith(".sqlite-shm")) {
        continue;
      }
      try {
        const realFile = realpathSync(entryAbs);
        if (!isInsideRoot(realFile, realRoot)) continue;
        collected.set(entryRel, realFile);
      } catch {
        continue;
      }
    }
  }
}

/**
 * Deterministically expand files and directories in `sources`, enforce strict
 * path and symlink isolation within `rootDir`, compute per-file SHA-256 hashes,
 * and combine them into one chapter SHA-256 fingerprint plus any `missing` paths.
 */
export function computeChapterFingerprint(
  rootDir: string,
  sources: readonly string[],
): ChapterFingerprintResult {
  const absRoot = resolve(rootDir);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;

  const collected = new Map<string, string>();
  const missingSet = new Set<string>();
  const visitedDirs = new Set<string>();

  for (const rawSource of sources) {
    const normalized = normalizeRelativeSource(rawSource);
    if (!normalized) {
      missingSet.add(String(rawSource));
      continue;
    }

    const resolved = resolveCandidateSourceAbs(absRoot, normalized);
    if (!resolved) {
      missingSet.add(normalized);
      continue;
    }

    let lst;
    try {
      lst = lstatSync(resolved.absPath);
    } catch {
      missingSet.add(normalized);
      continue;
    }

    let realTarget: string;
    try {
      realTarget = realpathSync(resolved.absPath);
    } catch {
      missingSet.add(normalized);
      continue;
    }

    // Refuse any source (including symlinks) whose realpath escapes rootDir.
    if (!isInsideRoot(realTarget, realRoot)) {
      missingSet.add(normalized);
      continue;
    }

    const targetStat = lst.isSymbolicLink() ? lstatSync(realTarget) : lst;

    if (targetStat.isFile()) {
      collected.set(resolved.displayRel, realTarget);
    } else if (targetStat.isDirectory()) {
      walkSourceTree(realTarget, resolved.displayRel, realRoot, visitedDirs, collected);
    } else {
      missingSet.add(normalized);
    }
  }

  const sortedPaths = Array.from(collected.keys()).sort(compareStrings);
  const files: FileFingerprint[] = [];
  const manifestLines: string[] = [];

  for (const relPath of sortedPaths) {
    const absFile = collected.get(relPath)!;
    const content = readFileSync(absFile);
    const fileHash = createHash("sha256").update(content).digest("hex");
    files.push({ path: relPath, sha256: fileHash });
    manifestLines.push(`file ${relPath} ${fileHash}`);
  }

  const missing = Array.from(missingSet).sort(compareStrings);
  for (const miss of missing) {
    manifestLines.push(`missing ${miss}`);
  }

  const sha256 = createHash("sha256").update(manifestLines.join("\n")).digest("hex");
  return { sha256, files, missing };
}

export function listChapterFileIds(chaptersDir: string): string[] {
  if (!existsSync(chaptersDir)) return [];
  return readdirSync(chaptersDir, { withFileTypes: true })
    .filter((entry: Dirent) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry: Dirent) => entry.name.slice(0, -".json".length))
    .sort(compareStrings);
}

export function loadPortalState(statePath: string): PortalState {
  if (!existsSync(statePath)) {
    return {
      version: 1,
      stampedAt: null,
      commit: null,
      chapters: {},
    };
  }
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    const chaptersRaw =
      raw.chapters && typeof raw.chapters === "object" && !Array.isArray(raw.chapters)
        ? (raw.chapters as Record<string, unknown>)
        : {};
    const chapters: Record<string, string> = {};
    for (const [key, val] of Object.entries(chaptersRaw)) {
      if (typeof val === "string" && val.trim()) {
        chapters[key] = val.trim();
      }
    }
    return {
      version: typeof raw.version === "number" ? raw.version : 1,
      stampedAt: typeof raw.stampedAt === "string" ? raw.stampedAt : null,
      commit: typeof raw.commit === "string" ? raw.commit : null,
      chapters,
      repository:
        raw.repository && typeof raw.repository === "object"
          ? (raw.repository as PortalStateRepoStats)
          : undefined,
    };
  } catch {
    return {
      version: 1,
      stampedAt: null,
      commit: null,
      chapters: {},
    };
  }
}

export function loadPortalData(rootDir?: string): LoadedPortalData {
  const paths = resolvePortalPaths(rootDir);
  if (!existsSync(paths.manifestPath)) {
    throw new Error(`Documentation portal manifest not found at ${paths.manifestPath}`);
  }

  const manifest = JSON.parse(readFileSync(paths.manifestPath, "utf8")) as PortalManifest;
  const glossary: PortalGlossary = existsSync(paths.glossaryPath)
    ? (JSON.parse(readFileSync(paths.glossaryPath, "utf8")) as PortalGlossary)
    : { version: 1, entries: [] };

  const chapters: PortalChapter[] = [];
  for (const part of manifest.parts ?? []) {
    for (const chapterId of part.chapters ?? []) {
      const chapterPath = join(paths.chaptersDir, `${chapterId}.json`);
      if (!existsSync(chapterPath)) {
        throw new Error(`Chapter file missing for manifest entry '${chapterId}': ${chapterPath}`);
      }
      const chapter = JSON.parse(readFileSync(chapterPath, "utf8")) as PortalChapter;
      chapters.push(chapter);
    }
  }

  const state = loadPortalState(paths.statePath);
  return { paths, manifest, chapters, glossary, state };
}

/**
 * Evaluate live SHA-256 fingerprints for all portal chapters against `state.json`.
 */
export function evaluatePortalDrift(rootDir?: string): PortalDriftReport {
  const data = loadPortalData(rootDir);
  const entries: ChapterDriftEntry[] = [];

  let freshChapters = 0;
  let driftedChapters = 0;
  let missingSourceChapters = 0;

  for (const chapter of data.chapters) {
    const fp = computeChapterFingerprint(data.paths.rootDir, chapter.sources);
    const stampedHash = data.state.chapters[chapter.id] ?? null;

    let status: ChapterDriftStatus;
    if (fp.missing.length > 0) {
      status = "missing_source";
      missingSourceChapters++;
    } else if (!stampedHash || stampedHash !== fp.sha256) {
      status = "drifted";
      driftedChapters++;
    } else {
      status = "fresh";
      freshChapters++;
    }

    entries.push({
      id: chapter.id,
      number: chapter.number,
      title: chapter.title,
      status,
      currentHash: fp.sha256,
      stampedHash,
      missingSources: fp.missing,
      sourceFileCount: fp.files.length,
    });
  }

  const totalChapters = entries.length;
  const summaryText = `${freshChapters} av ${totalChapters} kapitler stemmer med koden`;

  return {
    rootDir: data.paths.rootDir,
    portalDir: data.paths.portalDir,
    stampedAt: data.state.stampedAt,
    commit: data.state.commit,
    totalChapters,
    freshChapters,
    driftedChapters,
    missingSourceChapters,
    summaryText,
    chapters: entries,
    repository: data.state.repository,
  };
}

function isGitRepository(rootDir: string): boolean {
  if (existsSync(join(rootDir, ".git"))) return true;
  try {
    const res = Bun.spawnSync(["git", "-C", rootDir, "rev-parse", "--is-inside-work-tree"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return res.exitCode === 0 && new TextDecoder().decode(res.stdout).trim() === "true";
  } catch {
    return false;
  }
}

function readGitHeadCommit(rootDir: string): string | null {
  try {
    const res = Bun.spawnSync(["git", "-C", rootDir, "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) return null;
    const sha = new TextDecoder().decode(res.stdout).trim();
    return COMMIT_SHA_RE.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

function readGitCommitCount(rootDir: string, commit: string): number | undefined {
  try {
    const res = Bun.spawnSync(["git", "-C", rootDir, "rev-list", "--count", commit], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) return undefined;
    const count = Number(new TextDecoder().decode(res.stdout).trim());
    return Number.isFinite(count) && count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

function countFilesMatching(dir: string, predicate: (filename: string) => boolean): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_SOURCE_DIRS.has(entry.name)) continue;
        stack.push(join(current, entry.name));
      } else if (entry.isFile() && predicate(entry.name)) {
        count++;
      }
    }
  }
  return count;
}

/**
 * Stamp fresh SHA-256 chapter fingerprints, git commit SHA, and repository stats
 * into `DOCUMENTATION/portal/state.json`. Refuses outside a git repository
 * unless `opts.allowNoGit === true`.
 */
export function stampPortalState(
  rootDir?: string,
  opts?: StampPortalOptions,
): PortalState {
  const data = loadPortalData(rootDir);
  const absRoot = data.paths.rootDir;
  const inGit = isGitRepository(absRoot);

  if (!inGit && !opts?.allowNoGit) {
    throw new Error(
      "Cannot stamp documentation portal outside a git repository. Run from a git checkout or pass --allow-no-git in tests.",
    );
  }

  let commit: string | null = null;
  if (opts?.commit !== undefined && opts.commit.trim() !== "") {
    const candidate = opts.commit.trim();
    if (!COMMIT_SHA_RE.test(candidate)) {
      throw new Error(`Invalid commit SHA '${candidate}': expected 7 to 40 hex characters.`);
    }
    commit = candidate.toLowerCase();
  } else if (inGit) {
    commit = readGitHeadCommit(absRoot);
    if (!commit && !opts?.allowNoGit) {
      throw new Error("Could not resolve git HEAD commit SHA.");
    }
  }

  const chapterHashes: Record<string, string> = {};
  const uniqueSourceFiles = new Set<string>();
  const missingProblems: string[] = [];

  for (const chapter of data.chapters) {
    const fp = computeChapterFingerprint(absRoot, chapter.sources);
    if (fp.missing.length > 0 && !opts?.allowMissing) {
      missingProblems.push(`${chapter.id}: ${fp.missing.join(", ")}`);
    }
    chapterHashes[chapter.id] = fp.sha256;
    for (const f of fp.files) {
      uniqueSourceFiles.add(f.path);
    }
  }

  if (missingProblems.length > 0) {
    throw new Error(
      `Refusing to stamp portal state with missing source paths: ${missingProblems.join("; ")}`,
    );
  }

  const testFiles = countFilesMatching(data.paths.lifeosDir, (name) =>
    /\.test\.[tj]sx?$/.test(name),
  );
  const docFiles = countFilesMatching(data.paths.documentationDir, (name) =>
    name.endsWith(".md"),
  );
  const toolsDir = join(data.paths.lifeosDir, "TOOLS");
  const toolsCount = existsSync(toolsDir)
    ? readdirSync(toolsDir, { withFileTypes: true }).filter(
        (e: Dirent) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"),
      ).length
    : 0;
  const commits = inGit && commit ? readGitCommitCount(absRoot, commit) : undefined;

  const repository: PortalStateRepoStats = {
    chapters: data.chapters.length,
    sourceFiles: uniqueSourceFiles.size,
    ...(testFiles > 0 ? { testFiles } : {}),
    ...(docFiles > 0 ? { docFiles } : {}),
    ...(toolsCount > 0 ? { toolsCount } : {}),
    ...(commits !== undefined ? { commits } : {}),
  };

  const state: PortalState = {
    version: 1,
    stampedAt: (opts?.now ?? new Date()).toISOString(),
    commit,
    chapters: chapterHashes,
    repository,
  };

  mkdirSync(dirname(data.paths.statePath), { recursive: true });
  const tmpPath = `${data.paths.statePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmpPath, data.paths.statePath);

  return state;
}

function collectProseStrings(value: unknown, out: Array<{ path: string; text: string }>, prefix = ""): void {
  if (typeof value === "string") {
    out.push({ path: prefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectProseStrings(value[i], out, `${prefix}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectProseStrings(v, out, prefix ? `${prefix}.${k}` : k);
    }
  }
}

export function checkProseValue(scope: string, text: string): PortalValidationIssue[] {
  const issues: PortalValidationIssue[] = [];
  if (DASH_PUNCTUATION_RE.test(text)) {
    issues.push({
      scope,
      rule: "no-dash-punctuation",
      message: `Disallowed dash punctuation found: "${text.slice(0, 120)}"`,
    });
  }
  if (text.includes("**")) {
    issues.push({
      scope,
      rule: "no-raw-markdown-bold",
      message: `Disallowed raw Markdown bold '**' found: "${text.slice(0, 120)}"`,
    });
  }
  if (EMAIL_RE.test(text)) {
    issues.push({
      scope,
      rule: "no-email-address",
      message: `Disallowed email address found in portal content`,
    });
  }
  const backticks = (text.match(/`/g) ?? []).length;
  if (backticks % 2 !== 0) {
    issues.push({
      scope,
      rule: "balanced-backticks",
      message: `Unbalanced backticks found: "${text.slice(0, 120)}"`,
    });
  }
  return issues;
}

/**
 * Resolve a wiki slug (matching `PULSE/modules/wiki.ts` naming) to a file under `DOCUMENTATION/`.
 */
export function resolveWikiDocSlugPath(documentationDir: string, slug: string): string | null {
  if (!slug || slug.includes("..") || slug.includes("/") || slug.includes("\\")) return null;
  if (slug.includes("__")) {
    const [group, ...rest] = slug.split("__");
    const name = rest.join("__");
    if (!group || !name) return null;
    const candidate = join(documentationDir, group, `${name}.md`);
    return existsSync(candidate) ? candidate : null;
  }
  const direct = join(documentationDir, `${slug}.md`);
  return existsSync(direct) ? direct : null;
}

/**
 * Validate manifest 1:1 correspondence with chapter files, references (`sources`,
 * `code`, `pages`, `docs`, `terms`), figure kinds, and strict prose rules.
 */
export function validatePortalIntegrity(
  rootDir?: string,
  knownRoutes?: ReadonlySet<string> | readonly string[],
): PortalValidationIssue[] {
  const issues: PortalValidationIssue[] = [];
  const data = loadPortalData(rootDir);
  const routeSet = knownRoutes
    ? knownRoutes instanceof Set
      ? knownRoutes
      : new Set(knownRoutes)
    : null;

  const manifestIds: string[] = [];
  const partIds = new Set<string>();
  const seenIds = new Set<string>();

  for (const part of data.manifest.parts) {
    partIds.add(part.id);
    for (const id of part.chapters) {
      if (seenIds.has(id)) {
        issues.push({
          scope: `manifest:${id}`,
          rule: "unique-chapter-id",
          message: `Duplicate chapter '${id}' in manifest.json`,
        });
      }
      seenIds.add(id);
      manifestIds.push(id);
    }
  }

  const fileIds = listChapterFileIds(data.paths.chaptersDir);
  const fileSet = new Set(fileIds);
  for (const id of manifestIds) {
    if (!fileSet.has(id)) {
      issues.push({
        scope: `manifest:${id}`,
        rule: "manifest-chapter-file-exists",
        message: `Manifest references chapter '${id}' without matching chapters/${id}.json`,
      });
    }
  }
  for (const fileId of fileIds) {
    if (!seenIds.has(fileId)) {
      issues.push({
        scope: `chapters/${fileId}.json`,
        rule: "no-orphan-chapter-file",
        message: `Chapter file chapters/${fileId}.json is not listed in manifest.json`,
      });
    }
  }

  const glossaryIds = new Set<string>();
  for (const entry of data.glossary.entries) {
    if (glossaryIds.has(entry.id)) {
      issues.push({
        scope: `glossary:${entry.id}`,
        rule: "unique-glossary-id",
        message: `Duplicate glossary entry id '${entry.id}'`,
      });
    }
    glossaryIds.add(entry.id);
  }

  // Prose checks on manifest and glossary
  const manifestStrings: Array<{ path: string; text: string }> = [];
  collectProseStrings(data.manifest, manifestStrings, "manifest");
  for (const item of manifestStrings) {
    issues.push(...checkProseValue(item.path, item.text));
  }

  const glossaryStrings: Array<{ path: string; text: string }> = [];
  collectProseStrings(data.glossary, glossaryStrings, "glossary");
  for (const item of glossaryStrings) {
    issues.push(...checkProseValue(item.path, item.text));
  }

  const absRoot = data.paths.rootDir;
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;

  data.chapters.forEach((chapter, idx) => {
    const scope = `chapter:${chapter.id}`;
    const expectedNum = String(idx + 1).padStart(2, "0");
    if (chapter.number !== expectedNum) {
      issues.push({
        scope,
        rule: "sequential-number",
        message: `Expected chapter number '${expectedNum}', got '${chapter.number}'`,
      });
    }
    if (!partIds.has(chapter.partId)) {
      issues.push({
        scope,
        rule: "valid-part-id",
        message: `Unknown partId '${chapter.partId}'`,
      });
    }
    if (!chapter.title.trim() || !chapter.summary.trim()) {
      issues.push({
        scope,
        rule: "required-fields",
        message: "Chapter title and summary must not be empty",
      });
    }
    if (!Array.isArray(chapter.sections) || chapter.sections.length === 0) {
      issues.push({ scope, rule: "required-sections", message: "Chapter must have sections" });
    }
    if (!Array.isArray(chapter.sources) || chapter.sources.length === 0) {
      issues.push({ scope, rule: "required-sources", message: "Chapter must declare sources" });
    }

    // Verify all sources exist inside root
    const fp = computeChapterFingerprint(absRoot, chapter.sources);
    for (const missing of fp.missing) {
      issues.push({
        scope,
        rule: "source-exists",
        message: `Source '${missing}' does not exist inside root`,
      });
    }

    // Verify all code[].path exist inside root
    for (const ref of chapter.code ?? []) {
      const normalized = normalizeRelativeSource(ref.path);
      const resolved = normalized ? resolveCandidateSourceAbs(absRoot, normalized) : null;
      if (!resolved) {
        issues.push({
          scope,
          rule: "code-path-exists",
          message: `Code reference '${ref.path}' does not exist`,
        });
      } else {
        try {
          const realFile = realpathSync(resolved.absPath);
          if (!isInsideRoot(realFile, realRoot)) {
            issues.push({
              scope,
              rule: "code-path-inside-root",
              message: `Code reference '${ref.path}' resolves outside root`,
            });
          }
        } catch {
          issues.push({
            scope,
            rule: "code-path-exists",
            message: `Code reference '${ref.path}' cannot be resolved`,
          });
        }
      }
    }

    // Verify pages against nav-manifest
    if (routeSet) {
      for (const page of chapter.pages ?? []) {
        if (!routeSet.has(page)) {
          issues.push({
            scope,
            rule: "page-route-exists",
            message: `Page route '${page}' is not in nav-manifest`,
          });
        }
      }
    }

    // Verify terms exist in glossary.json
    for (const termId of chapter.terms ?? []) {
      if (!glossaryIds.has(termId)) {
        issues.push({
          scope,
          rule: "glossary-term-exists",
          message: `Term '${termId}' is missing from glossary.json`,
        });
      }
    }

    // Verify docs wiki slugs exist under DOCUMENTATION/
    for (const slug of chapter.docs ?? []) {
      if (!resolveWikiDocSlugPath(data.paths.documentationDir, slug)) {
        issues.push({
          scope,
          rule: "wiki-doc-exists",
          message: `Wiki doc slug '${slug}' does not match any markdown file under DOCUMENTATION/`,
        });
      }
    }

    // Verify figure kind
    if (chapter.figure && !VALID_FIGURE_KINDS.has(chapter.figure.kind)) {
      issues.push({
        scope,
        rule: "valid-figure-kind",
        message: `Unknown figure kind '${String(chapter.figure.kind)}'`,
      });
    }

    // Prose quality checks across all chapter strings (skip raw source/code path fields if needed,
    // though none of our paths contain forbidden punctuation anyway)
    const chapterStrings: Array<{ path: string; text: string }> = [];
    collectProseStrings(chapter, chapterStrings, scope);
    for (const item of chapterStrings) {
      issues.push(...checkProseValue(item.path, item.text));
    }
  });

  // Verify state.json only references chapters that exist in manifest
  for (const stateChapterId of Object.keys(data.state.chapters)) {
    if (!seenIds.has(stateChapterId)) {
      issues.push({
        scope: `state:${stateChapterId}`,
        rule: "state-chapter-exists",
        message: `state.json references unknown chapter '${stateChapterId}'`,
      });
    }
  }

  return issues;
}

export function formatRelativePathPosix(fromDir: string, absPath: string): string {
  return toPosix(relative(fromDir, absPath));
}
