/**
 * Services Pulse module — read-only surface over user-defined service packages and offers.
 *
 * Scans configured service roots (`$LIFEOS_SERVICES_DIR`, `$PERSONAL_SKILLS_DIR`,
 * `~/.claude/LIFEOS/USER/SERVICES`, or `~/.local/share/personal-skills`) under
 * `plugins/<plugin>/packages.json` for packages with `kind === "service"` and an `offer`
 * definition, plus the referenced `SKILL.md` files. Strictly skips any path segment named
 * `private`, starting with `.`, or escaping its root via symlink.
 *
 * Routes:
 *   GET /api/services                          → { count, packages, updatedAt }
 *   GET /api/services/skill?package=K&skill=S  → { key, name, description, content }
 *   GET /api/services/status                   → module health
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

const MODULE_NAME = "services";
const MAX_FILE_BYTES = 256 * 1024;
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
const state = { running: false };

export interface ServiceOfferItem {
  key: string;
  title: string;
  skill?: string;
  includes: string[];
  price_note?: string;
}

export interface ServiceOffer {
  title: string;
  status: string;
  summary: string;
  audiences: string[];
  services: ServiceOfferItem[];
  steps: string[];
  notes: string[];
}

export interface ServiceSkillSummary {
  key: string;
  name: string;
  description: string;
}

export interface ServicePackage {
  key: string;
  plugin: string;
  title: string;
  kind: string;
  shareable: boolean;
  description: string;
  offer: ServiceOffer;
  skills: ServiceSkillSummary[];
}

function skillsRoot(): string {
  if (process.env.LIFEOS_SERVICES_DIR) return resolve(process.env.LIFEOS_SERVICES_DIR);
  if (process.env.PERSONAL_SKILLS_DIR) return resolve(process.env.PERSONAL_SKILLS_DIR);
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const userDir = process.env.LIFEOS_USER_DIR || join(claudeDir, "LIFEOS", "USER");
  const userServices = join(userDir, "SERVICES");
  if (existsSync(join(userServices, "plugins"))) return userServices;
  return join(homedir(), ".local", "share", "personal-skills");
}

function isSafePath(root: string, target: string): boolean {
  const absRoot = resolve(root);
  const absTarget = resolve(target);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) return false;
  const rel = absTarget.slice(absRoot.length).split(sep).filter(Boolean);
  if (rel.some((seg) => seg.toLowerCase() === "private" || seg.startsWith("."))) return false;
  if (existsSync(absTarget) && existsSync(absRoot)) {
    try {
      const realRoot = realpathSync(absRoot);
      const realTarget = realpathSync(absTarget);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    meta[kv[1].trim().toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2] };
}

function readSkillSummary(pluginDir: string, skillKey: string): ServiceSkillSummary | null {
  if (!KEY_RE.test(skillKey)) return null;
  const skillFile = join(pluginDir, "skills", skillKey, "SKILL.md");
  if (!isSafePath(pluginDir, skillFile) || !existsSync(skillFile)) return null;
  try {
    const st = statSync(skillFile);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const raw = readFileSync(skillFile, "utf8");
    const { meta } = parseFrontmatter(raw);
    return {
      key: skillKey,
      name: meta.name || skillKey,
      description: meta.description || "",
    };
  } catch {
    return null;
  }
}

function normalizeStringList(val: unknown): string[] {
  return Array.isArray(val) ? val.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
}

function normalizeOffer(raw: unknown): ServiceOffer | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const title = String(o.title ?? "").trim();
  if (!title) return null;
  const services: ServiceOfferItem[] = [];
  if (Array.isArray(o.services)) {
    for (const item of o.services) {
      if (!item || typeof item !== "object") continue;
      const s = item as Record<string, unknown>;
      const sTitle = String(s.title ?? "").trim();
      if (!sTitle) continue;
      services.push({
        key: String(s.key ?? sTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-")).trim(),
        title: sTitle,
        skill: typeof s.skill === "string" && KEY_RE.test(s.skill) ? s.skill : undefined,
        includes: normalizeStringList(s.includes),
        price_note: typeof s.price_note === "string" && s.price_note.trim() ? s.price_note.trim() : undefined,
      });
    }
  }
  return {
    title,
    status: String(o.status ?? "draft").trim().toLowerCase(),
    summary: String(o.summary ?? "").trim(),
    audiences: normalizeStringList(o.audiences),
    services,
    steps: normalizeStringList(o.steps),
    notes: normalizeStringList(o.notes),
  };
}

export function loadServices(rootDir = skillsRoot()): {
  count: number;
  packages: ServicePackage[];
  updatedAt: string | null;
} {
  const pluginsDir = join(rootDir, "plugins");
  if (!existsSync(pluginsDir)) return { count: 0, packages: [], updatedAt: null };

  const packages: ServicePackage[] = [];
  let newestMs = 0;

  let pluginEntries: string[] = [];
  try {
    pluginEntries = readdirSync(pluginsDir).filter((name) => !name.startsWith("."));
  } catch {
    return { count: 0, packages: [], updatedAt: null };
  }

  for (const plugin of pluginEntries.sort()) {
    const pluginDir = join(pluginsDir, plugin);
    const pkgFile = join(pluginDir, "packages.json");
    if (!isSafePath(pluginsDir, pkgFile) || !existsSync(pkgFile)) continue;
    try {
      const st = statSync(pkgFile);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
      const parsed = JSON.parse(readFileSync(pkgFile, "utf8")) as { packages?: unknown[] };
      const list = Array.isArray(parsed?.packages) ? parsed.packages : [];
      for (const raw of list) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (String(item.kind ?? "").toLowerCase() !== "service") continue;
        const key = String(item.key ?? "").trim();
        if (!KEY_RE.test(key)) continue;
        const offer = normalizeOffer(item.offer);
        if (!offer) continue;
        const skillKeys = normalizeStringList(item.skills);
        const skills: ServiceSkillSummary[] = [];
        for (const sk of skillKeys) {
          const summary = readSkillSummary(pluginDir, sk);
          if (summary) skills.push(summary);
        }
        packages.push({
          key,
          plugin: basename(pluginDir),
          title: String(item.title ?? key).trim(),
          kind: "service",
          shareable: Boolean(item.shareable),
          description: String(item.description ?? "").trim(),
          offer,
          skills,
        });
      }
    } catch {
      /* skip malformed packages.json */
    }
  }

  return {
    count: packages.length,
    packages,
    updatedAt: newestMs > 0 ? new Date(newestMs).toISOString() : null,
  };
}

export function loadServiceSkill(
  pkgKey: string,
  skillKey: string,
  rootDir = skillsRoot(),
): { key: string; name: string; description: string; content: string } | null {
  if (!KEY_RE.test(pkgKey) || !KEY_RE.test(skillKey)) return null;
  const { packages } = loadServices(rootDir);
  const pkg = packages.find((p) => p.key === pkgKey);
  if (!pkg) return null;
  const allowed = new Set([
    ...pkg.skills.map((s) => s.key),
    ...pkg.offer.services.map((s) => s.skill).filter((s): s is string => Boolean(s)),
  ]);
  if (!allowed.has(skillKey)) return null;
  const pluginDir = join(rootDir, "plugins", pkg.plugin);
  const skillFile = join(pluginDir, "skills", skillKey, "SKILL.md");
  if (!isSafePath(pluginDir, skillFile) || !existsSync(skillFile)) return null;
  try {
    const st = statSync(skillFile);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const raw = readFileSync(skillFile, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    return {
      key: skillKey,
      name: meta.name || skillKey,
      description: meta.description || "",
      content: body.trim(),
    };
  } catch {
    return null;
  }
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  let count = 0;
  try {
    count = loadServices().count;
  } catch {
    /* ignore */
  }
  return { status: state.running ? "healthy" : "stopped", details: { packages: count } };
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/services/, "") || "/";
  if (sub === "/" || sub === "/list") {
    return Response.json(loadServices(), { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/skill") {
    const url = new URL(req.url);
    const pkgKey = url.searchParams.get("package") ?? "";
    const skillKey = url.searchParams.get("skill") ?? "";
    const detail = loadServiceSkill(pkgKey, skillKey);
    if (!detail) return Response.json({ error: "Skill not found" }, { status: 404 });
    return Response.json(detail, { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/status" || sub === "/health") {
    return Response.json(health());
  }
  return null;
}
