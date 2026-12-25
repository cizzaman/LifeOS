import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { NAV_ENTRIES, normalizeRoutePath } from "./nav-manifest";
import {
  NOT_PAGES,
  detectLinkMismatch,
  findWishPlace,
  getAllWishPlaces,
  getWishPlaces,
  longestPrefixPlace,
} from "./wish-places";

function discoverAppPageRoutes(appDir: string): string[] {
  const routes: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (entry.isFile() && entry.name === "page.tsx") {
        const relDir = relative(appDir, dir);
        if (!relDir) {
          routes.push("/");
        } else {
          const segments = relDir
            .split(sep)
            .filter(Boolean)
            // Ignore Next.js route groups like (marketing)
            .filter((seg: string) => !(seg.startsWith("(") && seg.endsWith(")")));
          routes.push(normalizeRoutePath("/" + segments.join("/")));
        }
      }
    }
  }

  walk(appDir);
  return routes.sort();
}

describe("wish-places (dynamic catalogue & route audit)", () => {
  test("covers 100% of existing Observability/src/app/**/page.tsx routes via getWishPlaces() or NOT_PAGES", () => {
    const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "Observability", "src", "app");
    expect(existsSync(appDir)).toBe(true);

    const discoveredRoutes = discoverAppPageRoutes(appDir);
    expect(discoveredRoutes.length).toBeGreaterThan(0);

    const covered = new Set<string>([
      ...getAllWishPlaces()
        .map((place) => place.href)
        .filter((href): href is string => href !== null),
      ...NOT_PAGES.map((p) => normalizeRoutePath(p)),
    ]);

    const missing = discoveredRoutes.filter((route) => !covered.has(route));
    expect(missing).toEqual([]);
  });

  test("covers 100% of NAV_ENTRIES in getWishPlaces() or NOT_PAGES", () => {
    const covered = new Set<string>([
      ...getAllWishPlaces()
        .map((place) => place.href)
        .filter((href): href is string => href !== null),
      ...NOT_PAGES.map((p) => normalizeRoutePath(p)),
    ]);

    const missing = NAV_ENTRIES.map((e) => normalizeRoutePath(e.href)).filter(
      (href) => !covered.has(href),
    );
    expect(missing).toEqual([]);
  });

  test("includes fixed general places ('former' and 'ny-side') and excludes NOT_PAGES", () => {
    const groups = getWishPlaces();
    expect(groups[0]?.id).toBe("generelt");
    expect(findWishPlace("former")?.label).toBe("Generelt / utseende");
    expect(findWishPlace("ny-side")?.label).toBe("Ny side eller funksjon");

    const allHrefs = new Set(getAllWishPlaces().map((p) => p.href));
    for (const excluded of NOT_PAGES) {
      expect(allHrefs.has(normalizeRoutePath(excluded))).toBe(false);
    }
  });

  test("longestPrefixPlace resolves exact, nested, query, and NOT_PAGES child routes cleanly", () => {
    expect(longestPrefixPlace("/")?.key).toBe("home");
    expect(longestPrefixPlace("/telos?tab=goals")?.key).toBe("telos");
    expect(longestPrefixPlace("/telos/item?id=G-1")?.key).toBe("telos/item");
    expect(longestPrefixPlace("/memory/graph?focus=1")?.key).toBe("memory/graph");
    // /docs/print is in NOT_PAGES, so longestPrefixPlace resolves cleanly to /docs
    expect(longestPrefixPlace("/docs/print")?.key).toBe("docs");
    // /wishes/access is in NOT_PAGES, so longestPrefixPlace resolves cleanly to /wishes
    expect(longestPrefixPlace("/wishes/access")?.key).toBe("wishes");
    // External URLs and protocol-relative URLs are rejected
    expect(longestPrefixPlace("https://example.com/telos")).toBeNull();
    expect(longestPrefixPlace("//example.com/telos")).toBeNull();
    expect(longestPrefixPlace("javascript:alert(1)")).toBeNull();
  });

  test("detectLinkMismatch flags mismatched local routes and ignores general choices", () => {
    expect(detectLinkMismatch("telos", "/telos?tab=goals").mismatch).toBe(false);
    expect(detectLinkMismatch("telos", "/telos/item?id=1").mismatch).toBe(false);
    expect(detectLinkMismatch("home", "/").mismatch).toBe(false);

    const homeMismatch = detectLinkMismatch("home", "/work");
    expect(homeMismatch.mismatch).toBe(true);
    expect(homeMismatch.expectedPrefix).toBe("/");

    const telosMismatch = detectLinkMismatch("telos", "/work?tab=live");
    expect(telosMismatch.mismatch).toBe(true);
    expect(telosMismatch.expectedPrefix).toBe("/telos");
    expect(telosMismatch.linkPlace?.key).toBe("work");

    // General places never report a mismatch
    expect(detectLinkMismatch("former", "/work").mismatch).toBe(false);
    expect(detectLinkMismatch("ny-side", "/telos").mismatch).toBe(false);
  });

  test("filters places by enabled modules when provided", () => {
    const filtered = getAllWishPlaces({ air: false, telos: true });
    expect(filtered.some((p) => p.key === "air")).toBe(false);
    expect(filtered.some((p) => p.key === "telos")).toBe(true);
  });
});
