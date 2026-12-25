import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { MODULE_DEFAULTS, resolveModules } from "./modules";
import {
  ALL_MANIFEST_ROUTES,
  goShortcutsForModules,
  HIDDEN_ROUTES,
  isKnownRoutePath,
  isNavHrefActive,
  NAV_ENTRIES,
  NAV_SECTIONS,
  observerScopesMap,
  pageTitleForPath,
  searchAreaForPath,
  sectionForPath,
} from "./nav-manifest";

const PULSE_DIR = join(import.meta.dir, "..");
const OBS_APP_DIR = join(PULSE_DIR, "Observability", "src", "app");
const OBS_MANIFEST_FILE = join(PULSE_DIR, "Observability", "src", "lib", "nav-manifest.ts");

function discoverExistingPageRoutes(dir: string, rootDir = dir): string[] {
  const routes: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      routes.push(...discoverExistingPageRoutes(full, rootDir));
    } else if (entry === "page.tsx") {
      const rel = relative(rootDir, dir).replace(/\\/g, "/");
      routes.push(rel ? `/${rel}` : "/");
    }
  }
  return routes.sort();
}

describe("modules & PULSE.toml", () => {
  test("MODULE_DEFAULTS includes all required new and gap module switches", () => {
    const expected: Record<string, boolean> = {
      pages: true,
      air: false,
      ask: true,
      ai: true,
      wishes: true,
      worklist: true,
      notifications: true,
      dashboards: true,
      automations: true,
      workshop: true,
      mcp: true,
      approvals: true,
      jobs: true,
      traffic: true,
      privacy: true,
      export_pdf: false,
    };
    for (const [key, value] of Object.entries(expected)) {
      expect(MODULE_DEFAULTS[key]).toBe(value);
    }
  });

  test("resolveModules layers defaults -> system -> user with [modules] winning within a tier", () => {
    const resolved = resolveModules(
      {
        voice: { enabled: false },
        modules: { voice: true, wishes: false, air: false },
      },
      {
        modules: { air: true, wishes: true, export_pdf: true },
      },
    );
    expect(resolved.voice).toBe(true);
    expect(resolved.air).toBe(true);
    expect(resolved.wishes).toBe(true);
    expect(resolved.export_pdf).toBe(true);
    expect(resolved.da).toBe(false);
  });

  test("PULSE.toml and PULSE.toml.example stay synced, valid TOML, generic, and complete", () => {
    const rawToml = readFileSync(join(PULSE_DIR, "PULSE.toml"), "utf-8");
    const rawExample = readFileSync(join(PULSE_DIR, "PULSE.toml.example"), "utf-8");
    expect(rawExample).toBe(rawToml);

    const parsed = Bun.TOML.parse(rawToml) as Record<string, unknown>;
    const modulesTable = parsed.modules as Record<string, boolean>;
    expect(modulesTable).toBeDefined();

    // No maintainer-voice phrases in public PULSE.toml comments (mirrors ReleaseAudit.ts)
    const maintainerVoicePatterns = [
      /\bthis tree\b/i,
      /\bon here\b/i,
      /\bmy\b/i,
      /\bmine\b/i,
      /\bI\b(?!\/O)/,
      /\bthis machine\b/i,
    ];
    for (const line of rawToml.split("\n")) {
      const hashIdx = line.indexOf("#");
      if (hashIdx < 0) continue;
      const comment = line.slice(hashIdx);
      for (const re of maintainerVoicePatterns) {
        expect(re.test(comment)).toBe(false);
      }
    }

    // Every MODULE_DEFAULTS key must be present and match default posture (no opt-in-off enabled)
    for (const [key, defVal] of Object.entries(MODULE_DEFAULTS)) {
      expect(modulesTable[key]).toBe(defVal);
    }

    // Quiet hours section
    const notifications = parsed.notifications as Record<string, unknown>;
    const quiet = notifications.quiet as Record<string, unknown>;
    expect(quiet).toEqual({
      enabled: true,
      quiet_from: "21:00",
      quiet_until: "06:00",
      timezone: "Europe/Oslo",
    });

    // MCP section
    const mcp = parsed.mcp as Record<string, unknown>;
    expect(mcp).toEqual({
      allow_writes: false,
      allowed_tools: [],
      denied_tools: [],
      max_output_bytes: 65536,
    });

    // New $0 script jobs exist with expected schedules
    const jobs = (parsed.job as Array<Record<string, unknown>>) ?? [];
    const byName = new Map(jobs.map((j) => [String(j.name), j]));
    expect(byName.get("docs-portal-check")).toMatchObject({
      schedule: "0 5 * * 1",
      type: "script",
      enabled: true,
    });
    expect(byName.get("runtime-prune")).toMatchObject({
      schedule: "15 4 * * *",
      type: "script",
      enabled: true,
    });
    expect(byName.get("runtime-backup")).toMatchObject({
      schedule: "30 3 * * *",
      type: "script",
      enabled: true,
    });
  });
});

describe("nav-manifest canonical invariants", () => {
  test("has unique href across NAV_ENTRIES and HIDDEN_ROUTES and unique goKey across NAV_ENTRIES", () => {
    const hrefs = new Set<string>();
    for (const route of ALL_MANIFEST_ROUTES) {
      expect(hrefs.has(route)).toBe(false);
      hrefs.add(route);
    }

    const goKeys = new Set<string>();
    for (const entry of NAV_ENTRIES) {
      if (!entry.goKey) continue;
      expect(entry.goKey).toMatch(/^[a-z]$/);
      expect(goKeys.has(entry.goKey)).toBe(false);
      goKeys.add(entry.goKey);
    }
    expect(goKeys.size).toBeGreaterThanOrEqual(18);
  });

  test("every referenced module exists in MODULE_DEFAULTS and voice/pages/air gaps are closed", () => {
    for (const entry of NAV_ENTRIES) {
      if (entry.module) {
        expect(entry.module in MODULE_DEFAULTS).toBe(true);
      }
    }
    for (const route of HIDDEN_ROUTES) {
      if (route.module) {
        expect(route.module in MODULE_DEFAULTS).toBe(true);
      }
    }

    const byHref = new Map(NAV_ENTRIES.map((e) => [e.href, e]));
    expect(byHref.get("/voice")?.module).toBe("voice");
    expect(byHref.get("/pages")?.module).toBe("pages");
    expect(byHref.get("/air")?.module).toBe("air");
    expect(byHref.get("/assistant")?.module).toBe("da");

    // Operations entries are organized in the three canonical subgroups
    const opsEntries = NAV_ENTRIES.filter((e) => e.section === "operations");
    const subgroups = new Set(opsEntries.map((e) => e.subgroup));
    expect(subgroups).toEqual(
      new Set(["Agents & AI", "Workflow & Governance", "System & Telemetry"]),
    );
    expect(NAV_SECTIONS.map((s) => s.id)).toEqual([
      "overview",
      "domains",
      "knowledge",
      "operations",
    ]);
  });

  test("covers every existing page.tsx route in Observability/src/app", () => {
    const existingRoutes = discoverExistingPageRoutes(OBS_APP_DIR);
    expect(existingRoutes.length).toBeGreaterThanOrEqual(47);
    for (const route of existingRoutes) {
      expect(isKnownRoutePath(route)).toBe(true);
    }
  });

  test("every iconName in NAV_ENTRIES is registered in Observability nav-manifest ICON_MAP", () => {
    const obsSource = readFileSync(OBS_MANIFEST_FILE, "utf-8");
    const uniqueIcons = new Set(NAV_ENTRIES.map((e) => e.iconName));
    for (const iconName of uniqueIcons) {
      expect(obsSource).toContain(iconName);
    }
  });

  test("goShortcutsForModules, pageTitleForPath, sectionForPath, searchAreaForPath, and observerScopesMap work", () => {
    const allShortcuts = goShortcutsForModules();
    expect(allShortcuts.some((s) => s.key === "e" && s.href === "/wishes")).toBe(true);
    expect(allShortcuts.some((s) => s.key === "b" && s.href === "/dashboards")).toBe(true);

    const filteredByMap = goShortcutsForModules({ wishes: false, dashboards: false });
    expect(filteredByMap.some((s) => s.href === "/wishes")).toBe(false);
    expect(filteredByMap.some((s) => s.href === "/dashboards")).toBe(false);
    expect(filteredByMap.some((s) => s.href === "/")).toBe(true);

    const filteredByFn = goShortcutsForModules((item) => item.module !== "docs");
    expect(filteredByFn.some((s) => s.href === "/docs")).toBe(false);
    expect(filteredByFn.some((s) => s.href === "/wishes")).toBe(true);

    expect(pageTitleForPath("/")).toBe("LifeOS Pulse");
    expect(pageTitleForPath("/wishes")).toBe("Wishes · LifeOS Pulse");
    expect(pageTitleForPath("/wishes/access")).toBe("Wishes Access · LifeOS Pulse");

    expect(isNavHrefActive("/work", "/projects")).toBe(true);
    expect(isNavHrefActive("/memory", "/knowledge/graph")).toBe(true);
    expect(sectionForPath("/approvals")).toBe("operations");
    expect(sectionForPath("/workshop")).toBe("knowledge");
    expect(searchAreaForPath("/projects")).toBe("projects");
    expect(searchAreaForPath("/docs/print")).toBe("wiki");
    expect(searchAreaForPath("/jobs")).toBe("system");

    const scopes = observerScopesMap();
    expect(scopes["/anatomy"]).toBe("open");
    expect(scopes["/harness"]).toBe("fine");
    expect(scopes["/wishes"]).toBe("full");
    expect(scopes["/privacy"]).toBe("open");
    expect(scopes["/shortcuts"]).toBe("open");
  });
});
