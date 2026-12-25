import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest as handleAnatomy } from "./anatomy";
import { loadServices, loadServiceSkill } from "./services";
import { loadTravel } from "./travel";
import { queryXLikes } from "./x-likes";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "lifeos-surfaces-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.LIFEOS_ANATOMY_DIST;
});

describe("services module", () => {
  test("loads service packages and skips personal/trip packages and private paths", () => {
    const root = makeTmp();
    const pluginDir = join(root, "plugins", "demo-plugin");
    mkdirSync(join(pluginDir, "skills", "offer-skill"), { recursive: true });
    mkdirSync(join(pluginDir, "skills", "private"), { recursive: true });
    writeFileSync(
      join(pluginDir, "packages.json"),
      JSON.stringify({
        packages: [
          { key: "trip-secret", title: "Trip", kind: "trip", shareable: false, skills: ["private"] },
          {
            key: "consulting",
            title: "Consulting Offer",
            kind: "service",
            shareable: true,
            description: "Advisory offer.",
            skills: ["offer-skill"],
            offer: {
              title: "Advisory package",
              status: "draft",
              summary: "Short summary.",
              audiences: ["Small teams"],
              services: [{ key: "audit", title: "Audit", skill: "offer-skill", includes: ["Review"] }],
              steps: ["Book"],
              notes: ["Draft"],
            },
          },
        ],
      }),
    );
    writeFileSync(
      join(pluginDir, "skills", "offer-skill", "SKILL.md"),
      "---\nname: offer-skill\ndescription: Helps run audits\n---\n# Offer Skill\n\nDetails here.\n",
    );
    writeFileSync(join(pluginDir, "skills", "private", "SKILL.md"), "SECRET");

    const result = loadServices(root);
    expect(result.count).toBe(1);
    expect(result.packages[0].key).toBe("consulting");
    expect(result.packages[0].skills[0].name).toBe("offer-skill");

    const detail = loadServiceSkill("consulting", "offer-skill", root);
    expect(detail?.content).toContain("# Offer Skill");
    expect(loadServiceSkill("consulting", "private", root)).toBeNull();
    expect(loadServiceSkill("trip-secret", "private", root)).toBeNull();
  });
});

describe("x-likes module", () => {
  test("queries archived posts, filters by theme and search, and computes summary", () => {
    const root = makeTmp();
    const dbPath = join(root, "x-likes.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE x_like_posts (
        id TEXT PRIMARY KEY, liked_order INTEGER NOT NULL, url TEXT NOT NULL,
        author_handle TEXT NOT NULL, author_name TEXT NOT NULL, created_at TEXT,
        text TEXT NOT NULL, kind TEXT NOT NULL, theme TEXT NOT NULL,
        article_title TEXT NOT NULL, quoted_url TEXT NOT NULL,
        likes INTEGER NOT NULL, reposts INTEGER NOT NULL, replies INTEGER NOT NULL,
        bookmarks INTEGER NOT NULL, views INTEGER NOT NULL, in_latest INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE x_like_media (post_id TEXT, position INTEGER, kind TEXT, url TEXT, poster TEXT, alt TEXT);
      CREATE TABLE x_like_links (post_id TEXT, position INTEGER, url TEXT, label TEXT);
      CREATE TABLE x_like_imports (id INTEGER PRIMARY KEY, collected_at TEXT, imported_at TEXT, posts_in_archive INTEGER, posts_added INTEGER, posts_total INTEGER);
      INSERT INTO x_like_posts VALUES
        ('1', 1, 'https://x.com/alice/status/1', 'alice', 'Alice', '2026-11-10T10:00:00Z', 'Building AI agents with SQLite', 'text', 'ai-agents', '', '', 42, 3, 1, 9, 1200, 1),
        ('2', 2, 'https://x.com/bob/status/2', 'bob', 'Bob', '2026-10-05T08:00:00Z', 'Deep sleep and walking habits', 'media', 'health', '', '', 10, 1, 0, 2, 400, 1);
      INSERT INTO x_like_media VALUES ('2', 0, 'image', 'https://pbs.twimg.com/media/test.jpg', '', 'Photo');
      INSERT INTO x_like_imports VALUES (1, '2026-11-15T12:00:00Z', '2026-11-15 12:05:00', 2, 2, 2);
    `);
    db.close();

    const all = queryXLikes(new URLSearchParams(), dbPath);
    expect(all.available).toBe(true);
    expect(all.summary.posts).toBe(2);
    expect(all.summary.authors).toBe(2);
    expect(all.total).toBe(2);
    expect(all.posts[1].media).toHaveLength(1);

    const filtered = queryXLikes(new URLSearchParams({ q: "sqlite", theme: "ai-agents" }), dbPath);
    expect(filtered.total).toBe(1);
    expect(filtered.posts[0].author_handle).toBe("alice");
  });
});

describe("travel module", () => {
  test("computes visited vs wishlist places and country counts", () => {
    const root = makeTmp();
    const path = join(root, "travel.json");
    writeFileSync(
      path,
      JSON.stringify({
        places: [
          { id: 1, place_key: "oslo-no", label: "Oslo", country_code: "NO", country_name: "Norway", latitude: 59.91, longitude: 10.75, status: "visited" },
          { id: 2, place_key: "bali-id", label: "Bali", country_code: "ID", country_name: "Indonesia", latitude: -8.65, longitude: 115.21, status: "planned" },
        ],
        visits: [
          { id: 10, place_id: 1, visit_key: "v1", arrival_date: "2026-05-01", departure_date: "2026-05-03", title: "Oslo trip" },
        ],
        aliases: [{ place_id: 1, alias: "Oslo" }],
      }),
    );

    const data = loadTravel(path);
    expect(data.available).toBe(true);
    expect(data.stats.visitedPlaces).toBe(1);
    expect(data.stats.wishlistPlaces).toBe(1);
    expect(data.stats.countries).toBe(1);
    expect(data.places[0].visits).toHaveLength(1);
  });
});

describe("anatomy module", () => {
  test("serves index with Pulse back-link meta, generic /anatomy-assets/* files, and blocks path traversal", async () => {
    const root = makeTmp();
    mkdirSync(join(root, "models"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<!doctype html><html><head><title>Human Atlas</title></head><body></body></html>");
    writeFileSync(join(root, "app.js"), "console.log('atlas');");
    writeFileSync(join(root, "models", "atlas.json"), '{"ok":true}');
    process.env.LIFEOS_ANATOMY_DIST = root;

    const page = await handleAnatomy(new Request("http://127.0.0.1:31337/anatomy-app/"), "/anatomy-app/");
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain('<meta name="atlas-home" content="/anatomy" data-label="Pulse">');

    const jsAsset = await handleAnatomy(
      new Request("http://127.0.0.1:31337/anatomy-assets/app.js"),
      "/anatomy-assets/app.js",
    );
    expect(jsAsset?.status).toBe(200);
    expect(jsAsset?.headers.get("content-type")).toContain("application/javascript");
    expect(await jsAsset!.text()).toContain("atlas");

    const modelAsset = await handleAnatomy(
      new Request("http://127.0.0.1:31337/anatomy-assets/models/atlas.json"),
      "/anatomy-assets/models/atlas.json",
    );
    expect(modelAsset?.status).toBe(200);

    const traversal = await handleAnatomy(
      new Request("http://127.0.0.1:31337/anatomy-assets/../secret.txt"),
      "/anatomy-assets/../secret.txt",
    );
    expect(traversal?.status).toBe(403);
  });
});
