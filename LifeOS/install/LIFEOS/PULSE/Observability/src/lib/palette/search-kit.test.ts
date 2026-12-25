import { describe, expect, test } from "bun:test";
import {
  AREA_BONUS,
  SearchLruCache,
  formatGroupCount,
  highlightParts,
  keepsEarlierQuery,
  normalizeRemoteSearchResponse,
  normalizeSearchText,
  safeLocalUrl,
  scoreSearchCandidate,
  searchAreaForPath,
} from "./search-kit";

describe("palette/search-kit — normalizeSearchText & highlightParts (F-063)", () => {
  test("preserves æ, ø, å distinctly while folding other diacritics", () => {
    expect(normalizeSearchText("Ærlig Økonomi på Ålesund")).toBe("ærlig økonomi på ålesund");
    expect(normalizeSearchText("Café résumé naïve")).toBe("cafe resume naive");
    expect(normalizeSearchText("Ålesund")).not.toBe(normalizeSearchText("Alesund"));
    expect(normalizeSearchText("Økonomi")).not.toBe(normalizeSearchText("Okonomi"));
    expect(normalizeSearchText("Ærlig")).not.toBe(normalizeSearchText("Aerlig"));
  });

  test("highlights folded diacritics with exact original character slices", () => {
    const parts = highlightParts("Plan for Café & Ålesund", "cafe ålesund");
    expect(parts.map((p) => p.text).join("")).toBe("Plan for Café & Ålesund");
    expect(parts.filter((p) => p.match).map((p) => p.text)).toEqual(["Café", "Ålesund"]);

    // 'a' must NOT highlight 'å'
    const noMatch = highlightParts("Ålesund", "alesund");
    expect(noMatch).toEqual([{ text: "Ålesund", match: false }]);
  });

  test("handles overlapping and multi-word matches cleanly", () => {
    const parts = highlightParts("Dokumentasjonsportal for LifeOS", "dok lifeos");
    expect(parts.map((p) => p.text).join("")).toBe("Dokumentasjonsportal for LifeOS");
    expect(parts.filter((p) => p.match).map((p) => p.text)).toEqual(["Dok", "LifeOS"]);
  });
});

describe("palette/search-kit — safeLocalUrl (F-059)", () => {
  test("accepts valid local paths with query and hash", () => {
    expect(safeLocalUrl("/docs?doc=guide#top")).toBe("/docs?doc=guide#top");
    expect(safeLocalUrl("/wishes?fra=%2Fwork")).toBe("/wishes?fra=%2Fwork");
    expect(safeLocalUrl("/")).toBe("/");
  });

  test("rejects external, protocol-relative, script, backslash, and control URLs", () => {
    expect(safeLocalUrl("https://evil.example/x", "/")).toBe("/");
    expect(safeLocalUrl("http://127.0.0.1:31337/x", "/")).toBe("/");
    expect(safeLocalUrl("//evil.example/x", "/")).toBe("/");
    expect(safeLocalUrl("javascript:alert(1)", "/")).toBe("/");
    expect(safeLocalUrl("data:text/html,hi", "/")).toBe("/");
    expect(safeLocalUrl("/foo\\bar", "/")).toBe("/");
    expect(safeLocalUrl("/foo\nbar", "/")).toBe("/");
    expect(safeLocalUrl("", "/fallback")).toBe("/fallback");
  });
});

describe("palette/search-kit — searchAreaForPath & AreaBonus ranking (F-063)", () => {
  test("maps existing and new routes to expected search areas", () => {
    expect(searchAreaForPath("/")).toBe("telos");
    expect(searchAreaForPath("/telos/item")).toBe("telos");
    expect(searchAreaForPath("/work")).toBe("work");
    expect(searchAreaForPath("/worklist")).toBe("work");
    expect(searchAreaForPath("/docs")).toBe("wiki");
    expect(searchAreaForPath("/docs/print")).toBe("wiki");
    expect(searchAreaForPath("/memory/graph")).toBe("memory");
    expect(searchAreaForPath("/wishes")).toBe("wishes");
    expect(searchAreaForPath("/wishes/access")).toBe("wishes");
    expect(searchAreaForPath("/dashboards")).toBe("dashboards");
    expect(searchAreaForPath("/jobs")).toBe("system");
    expect(searchAreaForPath("/privacy")).toBe("system");
    expect(searchAreaForPath("/shortcuts")).toBe("system");
    expect(searchAreaForPath("/services")).toBe("memory");
    expect(searchAreaForPath("/travel")).toBe("memory");
  });

  test("applies unified +25 AreaBonus to matching candidate area", () => {
    expect(AREA_BONUS).toBe(25);
    const sameArea = scoreSearchCandidate("backup", "Backup", ["system"], {
      activeArea: "system",
      candidateArea: "system",
    });
    const otherArea = scoreSearchCandidate("backup", "Backup", ["system"], {
      activeArea: "wiki",
      candidateArea: "system",
    });
    expect(sameArea - otherArea).toBe(25);
    expect(otherArea).toBe(100);
    expect(sameArea).toBe(125);
  });
});

describe("palette/search-kit — LRU cache, keepsEarlier, and response normalization (F-061, F-064)", () => {
  test("LRU cache evicts oldest entry when capacity is exceeded and refreshes on get", () => {
    const cache = new SearchLruCache<number>(3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.get("a")).toBe(1); // 'a' becomes most recent; 'b' is oldest
    cache.set("d", 4);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("c")).toBe(true);
    expect(cache.has("d")).toBe(true);
    expect(cache.size).toBe(3);
  });

  test("keepsEarlierQuery returns true only when narrowing a >= 2 char query", () => {
    expect(keepsEarlierQuery("te", "telos")).toBe(true);
    expect(keepsEarlierQuery("café", "cafe bar")).toBe(true);
    expect(keepsEarlierQuery("t", "telos")).toBe(false);
    expect(keepsEarlierQuery("telos", "work")).toBe(false);
  });

  test("normalizes POST /api/search v2 payload, sanitizes URLs, and preserves truncation metadata", () => {
    const parsed = normalizeRemoteSearchResponse({
      query: "pulse",
      area: "system",
      tookMs: 14,
      truncated: true,
      cutReason: "budget",
      indexedCount: 420,
      total: 108,
      groups: [
        {
          id: "wiki",
          label: "Wiki",
          count: 104,
          more: true,
          bestScore: 95,
          items: [
            { id: "w1", title: "Pulse Guide", href: "/docs?doc=pulse", score: 95 },
            { id: "bad", title: "Evil", href: "https://evil.example/steal", score: 90 },
          ],
        },
      ],
    });

    expect(parsed.truncated).toBe(true);
    expect(parsed.cutReason).toBe("budget");
    expect(parsed.indexedCount).toBe(420);
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.groups[0]!.more).toBe(true);
    expect(formatGroupCount(parsed.groups[0]!.count, parsed.groups[0]!.more)).toBe("100+");
    // Unsafe external URL stripped
    expect(parsed.hits).toHaveLength(1);
    expect(parsed.hits[0]!.href).toBe("/docs?doc=pulse");
  });
});
