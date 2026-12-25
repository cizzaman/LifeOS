import { Database } from "bun:sqlite";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { resolvePulseStateDir } from "./crypto";

export const NETWORK_OR_FUSE_FS_TYPES = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "fuse",
  "9p",
  "sshfs",
]);

export const CORE_LIFEOS_DATABASES = [
  "wishes.sqlite",
  "ops.sqlite",
  "ai-studio.sqlite",
] as const;

export interface MountEntry {
  device: string;
  mountPoint: string;
  fsType: string;
}

export interface SqliteInspectionResult {
  path: string;
  name: string;
  exists: boolean;
  sizeBytes: number;
  journalMode: string | null;
  walOk: boolean;
  integrity: string | null;
  integrityOk: boolean;
  mountPoint: string | null;
  fsType: string | null;
  localFsOk: boolean;
  ok: boolean;
  issues: string[];
}

export interface SqliteAllInspectionResult {
  stateDir: string;
  ok: boolean;
  existingCount: number;
  missingCount: number;
  unhealthyCount: number;
  databases: SqliteInspectionResult[];
}

function unescapeMountField(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

export function parseProcMounts(content: string): MountEntry[] {
  const entries: MountEntry[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    entries.push({
      device: unescapeMountField(parts[0]!),
      mountPoint: unescapeMountField(parts[1]!),
      fsType: parts[2]!.toLowerCase(),
    });
  }
  return entries;
}

function readSystemMounts(): string | null {
  try {
    if (!existsSync("/proc/mounts")) return null;
    return readFileSync("/proc/mounts", "utf-8");
  } catch {
    return null;
  }
}

export function isUnsupportedFsType(fsType: string): boolean {
  const normalized = fsType.trim().toLowerCase();
  if (!normalized) return false;
  if (NETWORK_OR_FUSE_FS_TYPES.has(normalized)) return true;
  if (normalized.startsWith("fuse.")) return true;
  return false;
}

function resolveCheckablePath(targetPath: string): string {
  try {
    if (existsSync(targetPath)) {
      return realpathSync(targetPath);
    }
    const parent = dirname(targetPath);
    if (existsSync(parent)) {
      return join(realpathSync(parent), basename(targetPath));
    }
  } catch {
    // Fallback to lexical resolve below
  }
  return resolve(targetPath);
}

export function resolveMountForPath(
  targetPath: string,
  mounts: MountEntry[],
): MountEntry | null {
  const normalizedTarget = targetPath.replace(/\/+$/, "") || "/";
  let best: MountEntry | null = null;
  let bestLen = -1;

  for (const entry of mounts) {
    const mp = entry.mountPoint.replace(/\/+$/, "") || "/";
    const matches =
      mp === "/"
        ? normalizedTarget.startsWith("/")
        : normalizedTarget === mp || normalizedTarget.startsWith(`${mp}/`);
    if (matches && mp.length > bestLen) {
      best = entry;
      bestLen = mp.length;
    }
  }
  return best;
}

export function inspectSqliteFile(
  dbPath: string,
  mountsContent?: string,
): SqliteInspectionResult {
  const resolved = resolveCheckablePath(dbPath);
  const name = basename(resolved);
  const issues: string[] = [];

  const rawMounts = mountsContent !== undefined ? mountsContent : readSystemMounts();
  const mounts = rawMounts !== null ? parseProcMounts(rawMounts) : [];
  const mount = mounts.length > 0 ? resolveMountForPath(resolved, mounts) : null;
  const mountPoint = mount?.mountPoint ?? null;
  const fsType = mount?.fsType ?? null;
  const localFsOk = fsType ? !isUnsupportedFsType(fsType) : true;

  if (!localFsOk && fsType) {
    issues.push(
      `Database resides on unsupported network/FUSE filesystem (${fsType} at ${mountPoint ?? "unknown"})`,
    );
  }

  if (!existsSync(resolved)) {
    issues.push("Database file does not exist");
    return {
      path: resolved,
      name,
      exists: false,
      sizeBytes: 0,
      journalMode: null,
      walOk: false,
      integrity: null,
      integrityOk: false,
      mountPoint,
      fsType,
      localFsOk,
      ok: false,
      issues,
    };
  }

  let sizeBytes = 0;
  try {
    sizeBytes = statSync(resolved).size;
  } catch (err) {
    issues.push(`Failed to stat database file: ${err instanceof Error ? err.message : String(err)}`);
  }

  let journalMode: string | null = null;
  let walOk = false;
  let integrity: string | null = null;
  let integrityOk = false;

  let db: Database | null = null;
  try {
    db = new Database(resolved, { readonly: true });

    const jmRow = db.query("PRAGMA journal_mode;").get() as Record<string, unknown> | null;
    const rawJm = jmRow ? Object.values(jmRow)[0] : null;
    journalMode = typeof rawJm === "string" ? rawJm.toLowerCase() : null;
    walOk = journalMode === "wal";
    if (!walOk) {
      issues.push(`Expected journal_mode=wal, got ${journalMode ?? "unknown"}`);
    }

    const icRows = db.query("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
    const icValues = icRows
      .map((row) => String(Object.values(row)[0] ?? "").trim())
      .filter(Boolean);
    integrity = icValues.join("; ") || "unknown";
    integrityOk = icValues.length === 1 && icValues[0]!.toLowerCase() === "ok";
    if (!integrityOk) {
      issues.push(`SQLite integrity_check failed: ${integrity}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    integrity = `error: ${msg}`;
    issues.push(`Failed to inspect SQLite database: ${msg}`);
  } finally {
    db?.close();
  }

  const ok = localFsOk && walOk && integrityOk;
  return {
    path: resolved,
    name,
    exists: true,
    sizeBytes,
    journalMode,
    walOk,
    integrity,
    integrityOk,
    mountPoint,
    fsType,
    localFsOk,
    ok,
    issues,
  };
}

export function inspectAllLifeosDatabases(
  stateDir?: string,
  mountsContent?: string,
): SqliteAllInspectionResult {
  const dir = resolvePulseStateDir(stateDir);
  const candidates = new Set<string>(CORE_LIFEOS_DATABASES);

  if (existsSync(dir)) {
    try {
      for (const entry of readdirSync(dir)) {
        const ext = extname(entry).toLowerCase();
        if (ext === ".sqlite" || ext === ".db") {
          candidates.add(entry);
        }
      }
    } catch {
      // Directory unreadable; core DB checks below will report status
    }
  }

  const sortedNames = Array.from(candidates).sort();
  const databases = sortedNames.map((fileName) =>
    inspectSqliteFile(join(dir, fileName), mountsContent),
  );

  const existingCount = databases.filter((d) => d.exists).length;
  const missingCount = databases.length - existingCount;
  const unhealthyCount = databases.filter((d) => (d.exists ? !d.ok : !d.localFsOk)).length;
  const ok = unhealthyCount === 0;

  return {
    stateDir: dir,
    ok,
    existingCount,
    missingCount,
    unhealthyCount,
    databases,
  };
}
