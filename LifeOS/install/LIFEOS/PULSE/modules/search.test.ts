import { Database } from "bun:sqlite"
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { encryptText, loadKeyRing, resolveKeyPath } from "../lib/crypto.ts"
import { disableReadOnly, enableReadOnly, resetReadOnlyForTest } from "../lib/read-only.ts"
import { safeLocalUrl } from "../lib/security-headers.ts"
import {
  buildFreshnessSummary,
  handleRequest,
  invalidateSearchIndex,
  normalizeSearchText,
  resolveAreaGroup,
  searchCorpus,
  type SearchRoots,
} from "./search.ts"

const CACHE_BASE = join(homedir(), ".cache", "lifeos-test")
let fixtureBase = ""
let outsideSecretFile = ""
let roots: SearchRoots

function writeDoc(filePath: string, content: string, mtime?: Date) {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf-8")
  if (mtime) {
    utimesSync(filePath, mtime, mtime)
  }
}

beforeAll(() => {
  mkdirSync(CACHE_BASE, { recursive: true })
  fixtureBase = mkdtempSync(join(CACHE_BASE, "pulse-search-"))

  const claudeDir = join(fixtureBase, "claude")
  const lifeosDir = join(claudeDir, "LIFEOS")
  const userDir = join(lifeosDir, "USER")
  const memoryDir = join(lifeosDir, "MEMORY")
  const docsDir = join(lifeosDir, "DOCUMENTATION")
  const algorithmDir = join(lifeosDir, "ALGORITHM")
  const pulseStateDir = join(lifeosDir, "PULSE", "state")
  const skillsDir = join(claudeDir, "skills")
  const hooksDir = join(claudeDir, "hooks")
  const agentsDir = join(claudeDir, "agents")
  const servicesDir = join(userDir, "SERVICES")
  const travelPath = join(userDir, "TRAVEL", "travel.json")
  const xLikesDbPath = join(memoryDir, "DATA", "x-likes.sqlite")

  mkdirSync(pulseStateDir, { recursive: true })
  const keyRing = loadKeyRing({
    stateDir: pulseStateDir,
    primaryKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  })

  roots = {
    claudeDir,
    lifeosDir,
    userDir,
    memoryDir,
    docsDir,
    algorithmDir,
    pulseStateDir,
    skillsDir,
    hooksDir,
    agentsDir,
    servicesDir,
    travelPath,
    xLikesDbPath,
    keyRing,
  }

  // Outside file to test symlink escape protection
  outsideSecretFile = join(fixtureBase, "outside-secret.md")
  writeDoc(outsideSecretFile, "# Outside\nCANARY_SYMLINK_ESCAPE_999")

  // 1. TELOS
  writeDoc(
    join(userDir, "TELOS", "GOALS.md"),
    [
      "---",
      "last_updated: 2026-12-10T10:00:00Z",
      "---",
      "# Goals",
      "",
      "## Active",
      "- **G2:** Race HYROX Barcelona with strong aerobic engine and solid pacing.",
      "- **G9:** Årsoppgjør og bærekraftig økonomi i fokus hele året.",
    ].join("\n"),
  )
  writeDoc(
    join(userDir, "TELOS", "HYROX.md"),
    "# HYROX\n\nPrimary endurance target for the season.",
  )
  writeDoc(
    join(userDir, "TELOS", "HYROX_PREP.md"),
    "# HYROX Preparation\n\nIntervals and sled push sessions.",
  )
  writeDoc(
    join(userDir, "TELOS", "WEEKLY.md"),
    "# Weekly HYROX Review\n\nCheck pacing splits and café recovery meals.",
  )
  writeDoc(
    join(userDir, "TELOS", "NOTES.md"),
    "# Training Notes\n\nRemember to pack chalk before HYROX race day and review mal vs mål.",
  )

  // 2. Projects
  writeDoc(
    join(userDir, "PROJECTS.md"),
    [
      "# Projects",
      "",
      "## Projects Table",
      "",
      "| Project | Path | URL | Deploy | Stack |",
      "|---------|------|-----|--------|-------|",
      "| **EnduranceMetrics** | `/home/user/endurance` | https://example.org/endurance | `deploy.sh` | TypeScript, SQLite, HYROX analytics |",
      "| **Pulse Search** | `/home/user/lifeos` | https://example.local | `make deploy` | Bun, TypeScript, Next.js |",
    ].join("\n"),
  )

  // 3. Work (USER/WORK, MEMORY/WORK ISA, PULSE/state/work-cache.json)
  writeDoc(
    join(userDir, "WORK", "README.md"),
    "# Work Overview\n\nTrack active automation deliverables and HYROX schedule balance.",
  )
  writeDoc(
    join(memoryDir, "WORK", "20261201-100000_search-engine", "ISA.md"),
    [
      "---",
      'title: "Global Search Engine"',
      'principal_stated_goal: "Deliver fast read-only search across LifeOS"',
      "---",
      "# Global Search Engine",
      "",
      "Criteria for sub-25ms cached lookup.",
    ].join("\n"),
  )
  writeDoc(
    join(pulseStateDir, "work-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      repo: "owner/work",
      issues: [
        {
          number: 42,
          title: "Improve økt logging latency [slug:okt-latency]",
          state: "OPEN",
          column: "In-Progress",
          labels: ["performance"],
          body: "Reduce query time for daily økt summaries.",
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
  )

  // 4. Wiki (DOCUMENTATION + portal chapters + glossary + MEMORY/KNOWLEDGE)
  writeDoc(
    join(docsDir, "Pulse", "SearchGuide.md"),
    "# Search Guide\n\nHow the global search palette ranks documents and cafe diacritics.",
  )
  writeDoc(
    join(docsDir, "portal", "chapters", "03-security-privacy.json"),
    JSON.stringify({
      id: "03-security-privacy",
      number: "3",
      partId: "kjerne-sikkerhet",
      title: "Sikkerhet, kryptering og personvern",
      summary: "Dekker host-guard, tailnet-guard, AES-256-GCM og lesemodus i Pulse.",
      pages: ["/security", "/privacy"],
      sections: [
        {
          id: "sec-1",
          heading: "Kryptering på disk",
          body: "Alle endringsønsker krypteres med lokal nøkkel og støtter nøkkelrotasjon.",
        },
      ],
      rules: [
        {
          id: "rule-1",
          title: "Ingen søkeord i URL",
          detail: "Kommandopaletten sender alltid POST /api/search med privat no-store.",
        },
      ],
      terms: ["aes-gcm", "read-only-mode"],
    }),
  )
  writeDoc(
    join(docsDir, "portal", "glossary.json"),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: "billing-guard",
          term: "Billing Guard",
          definition: "Fjerner API-nøkler fra miljøet slik at kun abonnement benyttes.",
          chapterId: "04-search-shortcuts-ai",
        },
        {
          id: "stilletidskoe",
          term: "Stilletidskø",
          definition: "Lagrer nattlige varsler kryptert til klokken 06:00.",
          chapterId: "05-wishes-worklist-notifications",
        },
      ],
    }),
  )
  writeDoc(
    join(memoryDir, "KNOWLEDGE", "Companies", "NordicLab.md"),
    "# NordicLab\n\nResearch partner for bærekraftige løsninger.",
  )

  // 5. Memory (SETUP, DIGITAL_ASSISTANT, HEALTH, FINANCES, GEAR.md)
  writeDoc(
    join(userDir, "SETUP", "MASKINER.md"),
    "# Maskiner\n\nOversikt over lokal maskinvare og Pulse på port 31337.",
  )
  writeDoc(
    join(userDir, "DIGITAL_ASSISTANT", "DA_IDENTITY.md"),
    "# Assistentprofil\n\nDigital assistent-notat som kun skal vises når da-modulen er aktiv.",
  )
  writeDoc(
    join(userDir, "HEALTH", "FITNESS.md"),
    "# Fitness\n\nAerobic base, threshold runs and sled work.",
  )
  writeDoc(
    join(userDir, "FINANCES", "PLAN.md"),
    "# Økonomiplan\n\nÅrlig budsjett og sparing for årsoppgjør.",
  )
  writeDoc(
    join(userDir, "GEAR.md"),
    "# Gear\n\nCarbon race shoes and heart-rate strap.",
  )

  // 5b. Personal surfaces: Services, Travel, User Pages, X Likes
  writeDoc(
    join(servicesDir, "plugins", "advisory", "packages.json"),
    JSON.stringify({
      packages: [
        {
          key: "architecture-review",
          kind: "service",
          title: "Architecture Review",
          shareable: true,
          description: "Structured technical review of local-first web systems.",
          offer: {
            title: "Lokal arkitekturgjennomgang",
            status: "active",
            summary: "Gjennomgang av sikkerhetsgrenser, SQLite WAL og ytelsesbudsjett.",
            audiences: ["Small engineering teams"],
            services: [{ key: "audit", title: "Sikkerhetsrevisjon", includes: ["Rapport"] }],
            steps: ["Kartlegging"],
            notes: [],
          },
          skills: [],
        },
      ],
    }),
  )
  // Private service directory must NEVER be indexed
  writeDoc(
    join(servicesDir, "plugins", "private", "packages.json"),
    JSON.stringify({
      packages: [
        {
          key: "hidden-svc",
          kind: "service",
          title: "CANARY_PRIVATE_SERVICE_123",
          offer: { title: "CANARY_PRIVATE_SERVICE_123", summary: "Secret" },
        },
      ],
    }),
  )

  writeDoc(
    travelPath,
    JSON.stringify({
      places: [
        {
          id: 1,
          place_key: "kyoto",
          label: "Kyoto",
          country_code: "JP",
          country_name: "Japan",
          region: "Kansai",
          city: "Kyoto",
          latitude: 35.0116,
          longitude: 135.7681,
          status: "visited",
          notes: "Templer og morgenløp langs Kamo-elven.",
        },
      ],
      visits: [
        {
          id: 10,
          place_id: 1,
          visit_key: "kyoto-2026",
          arrival_date: "2026-04-01",
          title: "Vårtur til Kansai",
          purpose: "Ferie og trening",
        },
      ],
      aliases: [{ place_id: 1, alias: "Heian-kyo" }],
    }),
  )

  writeDoc(
    join(userDir, "CONFIG", "pages.yaml"),
    [
      "pages:",
      "  - slug: training-overview",
      '    title: "Sesongplan oversikt"',
      "    path: /srv/local/sensitive-dir-name/season.html",
    ].join("\n"),
  )

  mkdirSync(join(memoryDir, "DATA"), { recursive: true })
  const xDb = new Database(xLikesDbPath)
  xDb.exec(`
    CREATE TABLE x_like_posts (
      id TEXT PRIMARY KEY,
      liked_order INTEGER,
      author_handle TEXT,
      author_name TEXT,
      created_at TEXT,
      text TEXT,
      article_title TEXT,
      theme TEXT,
      in_latest INTEGER
    );
  `)
  xDb
    .query(
      `INSERT INTO x_like_posts
       (id, liked_order, author_handle, author_name, created_at, text, article_title, theme, in_latest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "9001",
      1,
      "systems_dev",
      "Systems Dev",
      "2026-12-10T08:00:00Z",
      "Deterministic SQLite WAL checkpoints keep local daemons snappy.",
      "Local-First SQLite Checkpoints",
      "software",
      1,
    )
  xDb.close()

  // 5c. Saved dashboards in ai-studio.sqlite
  const aiDb = new Database(join(pulseStateDir, "ai-studio.sqlite"))
  aiDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE dashboards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'published',
      updated_at TEXT NOT NULL
    );
  `)
  aiDb
    .query(
      `INSERT INTO dashboards (id, title, description, status, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      "dash-morning",
      "Morgenpuls oversikt",
      "Daglig sjekk av helse, jobber og sikkerhetssignaler.",
      "published",
      "2026-12-15T07:00:00Z",
    )
  aiDb.close()

  // 5d. Encrypted wishes in wishes.sqlite (1 open, 1 closed)
  const wDb = new Database(join(pulseStateDir, "wishes.sqlite"))
  wDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE wishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT UNIQUE NOT NULL,
      kind TEXT NOT NULL,
      importance TEXT NOT NULL,
      place_key TEXT NOT NULL,
      link_enc TEXT NOT NULL,
      title_enc TEXT NOT NULL,
      description_enc TEXT NOT NULL,
      status TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'general',
      reporter TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  wDb
    .query(
      `INSERT INTO wishes
       (public_id, kind, importance, place_key, link_enc, title_enc, description_enc, status, purpose, reporter, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "W-001",
      "forbedring",
      "viktig",
      "docs",
      encryptText("/docs", keyRing),
      encryptText("Legg til tastatursnarvei for eksportmeny", keyRing),
      encryptText("Hemmelig beskrivelse", keyRing),
      "new",
      "general",
      "local-principal",
      "2026-12-14T10:00:00Z",
      "2026-12-15T10:00:00Z",
    )
  wDb
    .query(
      `INSERT INTO wishes
       (public_id, kind, importance, place_key, link_enc, title_enc, description_enc, status, purpose, reporter, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "W-002",
      "feil",
      "normal",
      "work",
      encryptText("/work", keyRing),
      encryptText("Lukket ønske som ikke skal dukke opp", keyRing),
      encryptText("Allerede løst", keyRing),
      "done",
      "general",
      "local-principal",
      "2026-12-10T10:00:00Z",
      "2026-12-11T10:00:00Z",
    )
  wDb.close()

  // 6. System (skills including symlinked skill, hooks, agents)
  const externalSkillRoot = join(fixtureBase, "external-skills", "SymlinkSkill")
  writeDoc(
    join(externalSkillRoot, "SKILL.md"),
    [
      "---",
      "name: SymlinkSkill",
      "description: Installed via symlink to test skill discovery.",
      "---",
      "# SymlinkSkill",
      "",
      "Handles automated workflow diagnostics.",
    ].join("\n"),
  )
  mkdirSync(skillsDir, { recursive: true })
  symlinkSync(externalSkillRoot, join(skillsDir, "SymlinkSkill"))

  writeDoc(
    join(hooksDir, "Safety.hook.ts"),
    [
      "#!/usr/bin/env bun",
      "/**",
      " * Safety hook guarding destructive shell operations.",
      " */",
      "export const ok = true",
    ].join("\n"),
  )
  writeDoc(
    join(agentsDir, "Forge.md"),
    [
      "---",
      "name: Forge",
      "description: Systems engineering agent for backend builds.",
      "---",
      "# Forge",
    ].join("\n"),
  )

  // 7. Forbidden secret files & dirs (MUST NEVER BE INDEXED)
  writeDoc(join(userDir, ".env"), "SECRET=CANARY_ENV_SECRET_111\n")
  writeDoc(join(userDir, ".env.local"), "TOKEN=CANARY_ENV_LOCAL_222\n")
  writeDoc(join(userDir, "api.token"), "CANARY_TOKEN_FILE_333\n")
  writeDoc(join(userDir, "oauth.token.md"), "# Token\nCANARY_TOKEN_MD_444\n")
  writeDoc(join(userDir, "private.key"), "CANARY_PRIVATE_KEY_555\n")
  writeDoc(join(userDir, "CACHE", "cached.md"), "# Cache\nCANARY_CACHE_DIR_666\n")
  writeDoc(
    join(userDir, "CONFIG", "CREDENTIALS", "creds.md"),
    "# Creds\nCANARY_CREDENTIALS_DIR_777\n",
  )
  symlinkSync(outsideSecretFile, join(userDir, "escape.md"))

  // 8. Pulse state.json
  writeDoc(
    join(pulseStateDir, "state.json"),
    JSON.stringify({
      version: 1,
      startedAt: Date.now() - 3600_000,
      jobs: {
        healthcheck: { lastRun: Date.now() - 60_000, lastResult: "ok", consecutiveFailures: 0 },
        "memory-consolidation": {
          lastRun: Date.now() - 120_000,
          lastResult: "ok",
          consecutiveFailures: 0,
        },
      },
    }),
  )

  invalidateSearchIndex()
})

afterEach(() => {
  resetReadOnlyForTest()
})

afterAll(() => {
  resetReadOnlyForTest()
  invalidateSearchIndex()
  if (fixtureBase) {
    rmSync(fixtureBase, { recursive: true, force: true })
  }
})

test("normalizeSearchText folds non-Norwegian diacritics while keeping æ, ø, å distinct", () => {
  expect(normalizeSearchText("Café Résumé")).toBe("cafe resume")
  expect(normalizeSearchText("Årsoppgjør og Bærekraft")).toBe("årsoppgjør og bærekraft")
  expect(normalizeSearchText("Mål")).toBe("mål")
  expect(normalizeSearchText("Mal")).toBe("mal")
  expect(normalizeSearchText("Mål")).not.toBe(normalizeSearchText("Mal"))
  expect(normalizeSearchText("a\u030ar")).toBe("år")
})

test("multi-word search requires every token to match", () => {
  const hit = searchCorpus({ q: "hyrox barcelona" }, roots)
  expect(hit.total).toBeGreaterThan(0)
  const titles = hit.groups.flatMap((g) => g.items.map((i) => i.title))
  expect(titles.some((t) => t.includes("G2:"))).toBe(true)

  const miss = searchCorpus({ q: "hyrox nonexistentwordxyz" }, roots)
  expect(miss.total).toBe(0)
  expect(miss.groups).toEqual([])
  expect(miss.cutReason).toBeNull()
})

test("Norwegian æ, ø, å and folded diacritics match accurately", () => {
  const aar = searchCorpus({ q: "ÅRSOPPGJØR" }, roots)
  expect(aar.total).toBeGreaterThanOrEqual(2)

  // 'arsoppgjor' must NOT match 'årsoppgjør' because å/ø match themselves
  const asciiFallback = searchCorpus({ q: "arsoppgjor" }, roots)
  expect(asciiFallback.total).toBe(0)

  const baerekraft = searchCorpus({ q: "bærekraft" }, roots)
  expect(baerekraft.total).toBeGreaterThanOrEqual(2)

  const okt = searchCorpus({ q: "økt" }, roots)
  expect(okt.groups.some((g) => g.id === "work")).toBe(true)

  // Non-Norwegian diacritics fold: 'cafe' matches 'café'
  const cafe = searchCorpus({ q: "cafe" }, roots)
  expect(cafe.total).toBeGreaterThanOrEqual(2)
})

test("relevance scoring follows 100 / 80 / 60 / 30 tiers", () => {
  const res = searchCorpus({ q: "hyrox", scope: "telos" }, roots)
  const telosGroup = res.groups.find((g) => g.id === "telos")
  expect(telosGroup).toBeDefined()

  const byTitle = new Map(telosGroup!.items.map((i) => [i.title, i.score]))
  expect(byTitle.get("HYROX")).toBe(100)
  expect(byTitle.get("HYROX Preparation")).toBe(80)
  expect(byTitle.get("Weekly HYROX Review")).toBe(60)
  expect(byTitle.get("Training Notes")).toBe(30)

  const byId = searchCorpus({ q: "G2" }, roots)
  const g2 = byId.groups.flatMap((g) => g.items).find((i) => i.id === "telos:GOALS:G2")
  expect(g2).toBeDefined()
  expect(g2!.score).toBe(100)
})

test("area bonus adds +25 to hits in the user's current area including new surface aliases", () => {
  const withoutArea = searchCorpus({ q: "hyrox" }, roots)
  const withWorkArea = searchCorpus({ q: "hyrox", area: "/work" }, roots)
  const withProjectsArea = searchCorpus({ q: "hyrox", area: "projects" }, roots)

  const baseWork = withoutArea.groups
    .find((g) => g.id === "work")
    ?.items.find((i) => i.id === "work:user:README")
  const boostedWork = withWorkArea.groups
    .find((g) => g.id === "work")
    ?.items.find((i) => i.id === "work:user:README")

  expect(baseWork).toBeDefined()
  expect(boostedWork).toBeDefined()
  expect(boostedWork!.score).toBe(baseWork!.score + 25)

  const baseProject = withoutArea.groups
    .find((g) => g.id === "projects")
    ?.items.find((i) => i.title === "EnduranceMetrics")
  const sameProjectOnWorkArea = withWorkArea.groups
    .find((g) => g.id === "projects")
    ?.items.find((i) => i.title === "EnduranceMetrics")
  const boostedProject = withProjectsArea.groups
    .find((g) => g.id === "projects")
    ?.items.find((i) => i.title === "EnduranceMetrics")

  expect(baseProject).toBeDefined()
  expect(sameProjectOnWorkArea!.score).toBe(baseProject!.score)
  expect(boostedProject!.score).toBe(baseProject!.score + 25)

  // Verify new surface AREA_ALIASES
  expect(resolveAreaGroup("/services")).toBe("memory")
  expect(resolveAreaGroup("/travel")).toBe("memory")
  expect(resolveAreaGroup("/x-likes")).toBe("memory")
  expect(resolveAreaGroup("/pages")).toBe("pages")
  expect(resolveAreaGroup("/anatomy")).toBe("pages")
  expect(resolveAreaGroup("/wishes")).toBe("wishes")
  expect(resolveAreaGroup("/dashboards")).toBe("dashboards")
})

test("all groups, nav pages, personal surfaces, docs portal, dashboards, and open wishes are indexed with safe local URLs", () => {
  const telos = searchCorpus({ q: "HYROX", scope: "telos" }, roots)
  expect(telos.groups[0]?.items[0]?.href).toBe("/telos")

  // F-002: PROJECTS.md MUST link directly to /work?tab=live (never /projects)
  const projects = searchCorpus({ q: "EnduranceMetrics", scope: "projects" }, roots)
  expect(projects.groups[0]?.id).toBe("projects")
  expect(projects.groups[0]?.items[0]?.href).toBe("/work?tab=live")

  const work = searchCorpus({ q: "Global Search Engine", scope: "work" }, roots)
  expect(work.groups[0]?.id).toBe("work")
  expect(work.groups[0]?.items[0]?.href).toBe("/work")

  const wikiDoc = searchCorpus({ q: "Search Guide", scope: "wiki" }, roots)
  expect(wikiDoc.groups[0]?.items[0]?.href).toBe("/docs?doc=Pulse__SearchGuide")

  const wikiKnowledge = searchCorpus({ q: "NordicLab", scope: "wiki" }, roots)
  expect(wikiKnowledge.groups[0]?.items[0]?.href).toBe(
    "/memory/knowledge?category=company&slug=NordicLab",
  )

  // F-112: Documentation portal chapters & glossary
  const portalChapter = searchCorpus({ q: "kryptering og personvern", scope: "wiki" }, roots)
  const chapterItem = portalChapter.groups[0]?.items.find((i) => i.kind === "portal-chapter")
  expect(chapterItem).toBeDefined()
  expect(chapterItem!.href).toBe("/docs#chapter-03-security-privacy")

  const portalGlossary = searchCorpus({ q: "Billing Guard", scope: "wiki" }, roots)
  const glossaryItem = portalGlossary.groups[0]?.items.find((i) => i.kind === "portal-glossary")
  expect(glossaryItem).toBeDefined()
  expect(glossaryItem!.href).toBe("/docs#ordliste")

  // Nav-manifest pages
  const navPage = searchCorpus({ q: "Shortcuts", scope: "pages" }, roots)
  expect(navPage.groups[0]?.items.some((i) => i.href === "/shortcuts")).toBe(true)

  // Personal surfaces: services, travel, user pages, x-likes
  const svc = searchCorpus({ q: "arkitekturgjennomgang" }, roots)
  expect(svc.groups.flatMap((g) => g.items).some((i) => i.href === "/services")).toBe(true)

  const travel = searchCorpus({ q: "Kyoto" }, roots)
  expect(travel.groups.flatMap((g) => g.items).some((i) => i.href === "/travel")).toBe(true)

  const userPage = searchCorpus({ q: "Sesongplan oversikt", scope: "pages" }, roots)
  const upItem = userPage.groups[0]?.items.find((i) => i.kind === "user-page")
  expect(upItem).toBeDefined()
  expect(upItem!.href).toBe("/pages?p=training-overview")
  // Raw path from pages.yaml must NEVER be indexed
  expect(searchCorpus({ q: "sensitive-dir-name" }, roots).total).toBe(0)

  const xlike = searchCorpus({ q: "Checkpoints" }, roots)
  expect(xlike.groups.flatMap((g) => g.items).some((i) => i.href.startsWith("/x-likes"))).toBe(true)

  // Saved dashboards
  const dash = searchCorpus({ q: "Morgenpuls", scope: "dashboards" }, roots)
  expect(dash.groups[0]?.id).toBe("dashboards")
  expect(dash.groups[0]?.items[0]?.href).toBe("/dashboards?id=dash-morning")

  // Open wishes (decrypted), closed wishes excluded
  const openWish = searchCorpus({ q: "eksportmeny", scope: "wishes" }, roots)
  expect(openWish.groups[0]?.id).toBe("wishes")
  expect(openWish.groups[0]?.items[0]?.href).toBe("/wishes?id=W-001")

  const closedWish = searchCorpus({ q: "Lukket ønske" }, roots)
  expect(closedWish.total).toBe(0)

  // Existing memory & system checks
  expect(searchCorpus({ q: "Carbon race shoes", scope: "memory" }, roots).groups[0]?.items[0]?.href).toBe("/gear")
  expect(searchCorpus({ q: "threshold runs", scope: "memory" }, roots).groups[0]?.items[0]?.href).toBe("/health")
  expect(searchCorpus({ q: "Økonomiplan", scope: "memory" }, roots).groups[0]?.items[0]?.href).toBe("/finances")
  expect(searchCorpus({ q: "SymlinkSkill", scope: "system" }, roots).groups[0]?.items[0]?.href).toBe("/skills")
  expect(searchCorpus({ q: "Safety", scope: "system" }, roots).groups[0]?.items[0]?.href).toBe("/hooks")
  expect(searchCorpus({ q: "Forge", scope: "system" }, roots).groups[0]?.items[0]?.href).toBe("/agents")

  // Every returned href across a broad query passes safeLocalUrl() unchanged
  const all = searchCorpus({ q: "a", limit: 100 }, roots)
  for (const g of all.groups) {
    for (const item of g.items) {
      expect(safeLocalUrl(item.href, "__INVALID__")).toBe(item.href)
      expect(item.href.startsWith("/")).toBe(true)
      expect(item.href).not.toBe("/projects")
    }
  }
})

test("enabledModules strictly hides disabled modules including /assistant (da=false) and /air (air=false)", async () => {
  const withAll = searchCorpus({ q: "Assistant" }, roots)
  expect(withAll.groups.flatMap((g) => g.items).some((i) => i.href === "/assistant")).toBe(true)

  const disabledDa = searchCorpus(
    { q: "Assistant", enabledModules: { da: false, air: false } },
    roots,
  )
  expect(disabledDa.groups.flatMap((g) => g.items).some((i) => i.href === "/assistant")).toBe(false)

  // DIGITAL_ASSISTANT doc is also omitted when da=false
  expect(
    searchCorpus({ q: "Assistentprofil", enabledModules: { da: false } }, roots).total,
  ).toBe(0)

  // /air omitted when air=false
  const airOn = searchCorpus({ q: "airquality", enabledModules: { air: true } }, roots)
  expect(airOn.groups.flatMap((g) => g.items).some((i) => i.href === "/air")).toBe(true)
  const airOff = searchCorpus({ q: "airquality", enabledModules: { air: false } }, roots)
  expect(airOff.groups.flatMap((g) => g.items).some((i) => i.href === "/air")).toBe(false)

  // wishes, dashboards, services, travel, xlikes, pages disabled
  expect(
    searchCorpus({ q: "eksportmeny", enabledModules: { wishes: false } }, roots).total,
  ).toBe(0)
  expect(
    searchCorpus({ q: "Morgenpuls", enabledModules: { dashboards: false } }, roots).total,
  ).toBe(0)
  expect(
    searchCorpus({ q: "arkitekturgjennomgang", enabledModules: { services: false } }, roots).total,
  ).toBe(0)
  expect(
    searchCorpus({ q: "Kyoto", enabledModules: { travel: false } }, roots).total,
  ).toBe(0)
  expect(
    searchCorpus({ q: "Checkpoints", enabledModules: { xlikes: false } }, roots).total,
  ).toBe(0)
  expect(
    searchCorpus({ q: "Sesongplan oversikt", enabledModules: { pages: false } }, roots).total,
  ).toBe(0)

  // Also works through HTTP handleRequest options
  const req = new Request("http://127.0.0.1:31337/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: "Assistentprofil" }),
  })
  const res = await handleRequest(req, "/api/search", roots, {
    enabledModules: { da: false },
  })
  const body = await res!.json()
  expect(body.total).toBe(0)
})

test("Observer mode (option, X-LifeOS-Observer header, and server read-only mode) omits sensitive USER/ groups and encrypted wishes", async () => {
  // 1. Direct observer flag
  expect(searchCorpus({ q: "eksportmeny", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "HYROX", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "EnduranceMetrics", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "Økonomiplan", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "Kyoto", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "Sesongplan oversikt", observer: true }, roots).total).toBe(0)
  expect(searchCorpus({ q: "NordicLab", observer: true }, roots).total).toBe(0)

  // Non-sensitive system docs, portal chapters, glossary, skills, and open pages remain visible
  const safePortal = searchCorpus({ q: "Billing Guard", observer: true }, roots)
  expect(safePortal.total).toBeGreaterThanOrEqual(1)
  const safeSystem = searchCorpus({ q: "SymlinkSkill", observer: true }, roots)
  expect(safeSystem.total).toBe(1)
  const safePage = searchCorpus({ q: "Shortcuts", observer: true }, roots)
  expect(safePage.groups.some((g) => g.id === "pages")).toBe(true)
  // Full-scope nav page (/wishes) is hidden in observer mode
  const hiddenWishPage = searchCorpus({ q: "endringsonsker", observer: true }, roots)
  expect(hiddenWishPage.groups.flatMap((g) => g.items).some((i) => i.href === "/wishes")).toBe(false)

  // 2. X-LifeOS-Observer: 1 header on POST /api/search
  const headerReq = new Request("http://127.0.0.1:31337/api/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-LifeOS-Observer": "1",
    },
    body: JSON.stringify({ q: "eksportmeny" }),
  })
  const headerRes = await handleRequest(headerReq, "/api/search", roots)
  expect(headerRes?.status).toBe(200)
  expect((await headerRes!.json()).total).toBe(0)

  // 3. Server-enforced read-only mode (lib/read-only.ts)
  enableReadOnly(10, "test-actor")
  try {
    expect(searchCorpus({ q: "eksportmeny" }, roots).total).toBe(0)
    expect(searchCorpus({ q: "HYROX" }, roots).total).toBe(0)
    expect(searchCorpus({ q: "Billing Guard" }, roots).total).toBeGreaterThanOrEqual(1)
  } finally {
    disableReadOnly("test-actor")
  }
})

test("per-source error isolation: corrupt SQLite DBs and malformed JSON/YAML never crash search", () => {
  const brokenBase = mkdtempSync(join(CACHE_BASE, "pulse-search-broken-"))
  try {
    const bRoots: SearchRoots = {
      claudeDir: brokenBase,
      lifeosDir: join(brokenBase, "LIFEOS"),
      userDir: join(brokenBase, "LIFEOS", "USER"),
      memoryDir: join(brokenBase, "LIFEOS", "MEMORY"),
      docsDir: join(brokenBase, "LIFEOS", "DOCUMENTATION"),
      algorithmDir: join(brokenBase, "LIFEOS", "ALGORITHM"),
      pulseStateDir: join(brokenBase, "LIFEOS", "PULSE", "state"),
      skillsDir: join(brokenBase, "skills"),
      hooksDir: join(brokenBase, "hooks"),
      agentsDir: join(brokenBase, "agents"),
      servicesDir: join(brokenBase, "LIFEOS", "USER", "SERVICES"),
      travelPath: join(brokenBase, "LIFEOS", "USER", "TRAVEL", "travel.json"),
      xLikesDbPath: join(brokenBase, "LIFEOS", "MEMORY", "DATA", "x-likes.sqlite"),
    }

    // Write corrupt files across every optional source
    writeDoc(join(bRoots.pulseStateDir, "wishes.sqlite"), "NOT A SQLITE FILE")
    writeDoc(join(bRoots.pulseStateDir, "ai-studio.sqlite"), "CORRUPT DB BYTES")
    writeDoc(join(bRoots.pulseStateDir, "work-cache.json"), "{broken json")
    writeDoc(bRoots.xLikesDbPath!, "CORRUPT X-LIKES")
    writeDoc(bRoots.travelPath!, "{not valid travel json")
    writeDoc(join(bRoots.servicesDir!, "plugins", "bad", "packages.json"), "[[[invalid")
    writeDoc(join(bRoots.userDir, "CONFIG", "pages.yaml"), "pages: [invalid: : yaml")
    writeDoc(join(bRoots.docsDir, "portal", "chapters", "bad.json"), "{broken")
    writeDoc(join(bRoots.docsDir, "portal", "glossary.json"), "{broken")

    // One healthy source must still be indexed and searchable
    writeDoc(
      join(bRoots.docsDir, "Healthy.md"),
      "# Healthy Document\n\nSurvives corruption in every sibling source.",
    )

    invalidateSearchIndex()
    const res = searchCorpus({ q: "Survives corruption" }, bRoots)
    expect(res.total).toBe(1)
    expect(res.groups[0]?.items[0]?.title).toBe("Healthy Document")
    // Search must remain strictly read-only: never creates .data-key
    expect(existsSync(resolveKeyPath(bRoots.pulseStateDir))).toBe(false)
  } finally {
    invalidateSearchIndex()
    rmSync(brokenBase, { recursive: true, force: true })
  }
})

test("metadata reports indexedCount, cutReason ('limit' / 'budget' / null), group.more, and server-side scope caps limit at 30", () => {
  const manyBase = mkdtempSync(join(CACHE_BASE, "pulse-search-meta-"))
  try {
    const mRoots: SearchRoots = {
      claudeDir: manyBase,
      lifeosDir: join(manyBase, "LIFEOS"),
      userDir: join(manyBase, "LIFEOS", "USER"),
      memoryDir: join(manyBase, "LIFEOS", "MEMORY"),
      docsDir: join(manyBase, "LIFEOS", "DOCUMENTATION"),
      algorithmDir: join(manyBase, "LIFEOS", "ALGORITHM"),
      pulseStateDir: join(manyBase, "LIFEOS", "PULSE", "state"),
      skillsDir: join(manyBase, "skills"),
      hooksDir: join(manyBase, "hooks"),
      agentsDir: join(manyBase, "agents"),
    }

    for (let i = 1; i <= 35; i++) {
      writeDoc(
        join(mRoots.docsDir, `Note${String(i).padStart(2, "0")}.md`),
        `# AlphaNote ${i}\n\nCommonMarkerToken appears in document number ${i}.`,
      )
    }

    invalidateSearchIndex()

    // Full scoped query with limit=50 must cap at 30 and set cutReason="limit" and more=true
    const scopedCap = searchCorpus({ q: "CommonMarkerToken", scope: "wiki", limit: 50 }, mRoots)
    expect(scopedCap.scope).toBe("wiki")
    expect(scopedCap.total).toBe(35)
    expect(scopedCap.groups.length).toBe(1)
    expect(scopedCap.groups[0].items.length).toBe(30)
    expect(scopedCap.groups[0].count).toBe(35)
    expect(scopedCap.groups[0].more).toBe(true)
    expect(scopedCap.truncated).toBe(true)
    expect(scopedCap.cutReason).toBe("limit")
    expect(scopedCap.indexedCount).toBeGreaterThanOrEqual(35)

    // Exact single hit -> cutReason=null, more=false
    const exact = searchCorpus({ q: "AlphaNote 17", scope: "wiki" }, mRoots)
    expect(exact.total).toBe(1)
    expect(exact.truncated).toBe(false)
    expect(exact.cutReason).toBeNull()
    expect(exact.groups[0].more).toBe(false)

    // Exhausted time budget -> cutReason="budget"
    invalidateSearchIndex()
    const budgeted = searchCorpus({ q: "CommonMarkerToken", timeBudgetMs: -1 }, mRoots)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.cutReason).toBe("budget")
  } finally {
    invalidateSearchIndex()
    rmSync(manyBase, { recursive: true, force: true })
  }
})

test("secrets, CACHE/, CREDENTIALS/, private/, and escaping symlinks are never indexed", () => {
  const canaries = [
    "CANARY_ENV_SECRET_111",
    "CANARY_ENV_LOCAL_222",
    "CANARY_TOKEN_FILE_333",
    "CANARY_TOKEN_MD_444",
    "CANARY_PRIVATE_KEY_555",
    "CANARY_CACHE_DIR_666",
    "CANARY_CREDENTIALS_DIR_777",
    "CANARY_SYMLINK_ESCAPE_999",
    "CANARY_PRIVATE_SERVICE_123",
  ]
  for (const canary of canaries) {
    const res = searchCorpus({ q: canary }, roots)
    expect(res.total).toBe(0)
    expect(res.groups).toEqual([])
  }
})

test("cached search responds in under 25ms", () => {
  searchCorpus({ q: "hyrox" }, roots)
  const res = searchCorpus({ q: "hyrox barcelona" }, roots)
  expect(res.tookMs).toBeLessThan(25)
})

test("HTTP handleRequest enforces private no-store, never logs q, supports POST /api/search/refresh, and rejects bad requests", async () => {
  const logSpy = spyOn(console, "log")
  const warnSpy = spyOn(console, "warn")
  const secretQuery = "EnduranceMetrics"

  try {
    const postReq = new Request("http://127.0.0.1:31337/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: secretQuery, area: "projects", limit: 10 }),
    })
    const postRes = await handleRequest(postReq, "/api/search", roots)
    expect(postRes?.status).toBe(200)
    expect(postRes?.headers.get("cache-control")).toBe("private, no-store")
    expect(postRes?.headers.get("x-content-type-options")).toBe("nosniff")
    const postBody = await postRes!.json()
    expect(postBody.query).toBe(secretQuery)
    expect(postBody.area).toBe("projects")
    expect(postBody.total).toBeGreaterThanOrEqual(1)
    expect(postBody.groups[0].id).toBe("projects")
    expect(postBody.groups[0].items[0].score).toBe(125)
    expect(postBody.groups[0].items[0].href).toBe("/work?tab=live")

    // Verify q was NEVER logged
    const allLogged = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat().join(" ")
    expect(allLogged).not.toContain(secretQuery)
  } finally {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  }

  // POST /api/search/refresh invalidates cache
  const refreshReq = new Request("http://127.0.0.1:31337/api/search/refresh", { method: "POST" })
  const refreshRes = await handleRequest(refreshReq, "/api/search/refresh", roots)
  expect(refreshRes?.status).toBe(200)
  expect(refreshRes?.headers.get("cache-control")).toBe("private, no-store")
  const refreshBody = await refreshRes!.json()
  expect(refreshBody.ok).toBe(true)
  expect(refreshBody.cleared).toBe(true)

  const badRefreshMethod = new Request("http://127.0.0.1:31337/api/search/refresh", {
    method: "GET",
  })
  expect((await handleRequest(badRefreshMethod, "/api/search/refresh", roots))?.status).toBe(405)

  const getReq = new Request(
    "http://127.0.0.1:31337/api/search?q=SymlinkSkill&scope=system&limit=5",
    { method: "GET" },
  )
  const getRes = await handleRequest(getReq, "/api/search", roots)
  expect(getRes?.status).toBe(200)
  expect(getRes?.headers.get("cache-control")).toBe("private, no-store")
  const getBody = await getRes!.json()
  expect(getBody.total).toBe(1)
  expect(getBody.groups[0].items[0].title).toBe("SymlinkSkill")

  const badJson = new Request("http://127.0.0.1:31337/api/search", {
    method: "POST",
    body: "{not-json",
  })
  expect((await handleRequest(badJson, "/api/search", roots))?.status).toBe(400)

  const badMethod = new Request("http://127.0.0.1:31337/api/search", { method: "DELETE" })
  expect((await handleRequest(badMethod, "/api/search", roots))?.status).toBe(405)

  const empty = new Request("http://127.0.0.1:31337/api/search", {
    method: "POST",
    body: JSON.stringify({ q: "   " }),
  })
  const emptyBody = await (await handleRequest(empty, "/api/search", roots))!.json()
  expect(emptyBody.total).toBe(0)
  expect(emptyBody.groups).toEqual([])
  expect(emptyBody.cutReason).toBeNull()
})

test("GET /api/freshness/summary reports real mtimes, 7-day track, and job failures truthfully", async () => {
  const fixedNow = new Date(2026, 11, 12, 12, 0, 0)
  const threeDaysAgo = new Date(2026, 11, 9, 9, 30, 0)
  const fortyDaysAgo = new Date(2026, 10, 2, 9, 0, 0)

  const freshRootDir = mkdtempSync(join(CACHE_BASE, "pulse-freshness-"))
  try {
    const fRoots: SearchRoots = {
      claudeDir: freshRootDir,
      lifeosDir: join(freshRootDir, "LIFEOS"),
      userDir: join(freshRootDir, "LIFEOS", "USER"),
      memoryDir: join(freshRootDir, "LIFEOS", "MEMORY"),
      docsDir: join(freshRootDir, "LIFEOS", "DOCUMENTATION"),
      algorithmDir: join(freshRootDir, "LIFEOS", "ALGORITHM"),
      pulseStateDir: join(freshRootDir, "LIFEOS", "PULSE", "state"),
      skillsDir: join(freshRootDir, "skills"),
      hooksDir: join(freshRootDir, "hooks"),
      agentsDir: join(freshRootDir, "agents"),
    }

    writeDoc(join(fRoots.userDir, "TELOS", "GOALS.md"), "# Goals", threeDaysAgo)
    writeDoc(join(fRoots.userDir, "PROJECTS.md"), "# Projects", fortyDaysAgo)
    writeDoc(join(fRoots.userDir, "SETUP", "README.md"), "# Setup", fixedNow)
    writeDoc(join(fRoots.userDir, "WORK", "README.md"), "# Work", threeDaysAgo)
    writeDoc(
      join(fRoots.pulseStateDir, "state.json"),
      JSON.stringify({
        version: 1,
        startedAt: fixedNow.getTime() - 1000,
        jobs: {
          healthcheck: {
            lastRun: fixedNow.getTime() - 60_000,
            lastResult: "ok",
            consecutiveFailures: 0,
          },
        },
      }),
      fixedNow,
    )

    const summary = buildFreshnessSummary(fRoots, fixedNow)
    expect(summary.pulseOk).toBe(true)
    expect(summary.sources.length).toBe(5)
    expect(summary.track7d.length).toBe(7)
    expect(summary.total).toBe(5)
    expect(summary.activity_7d).toEqual(summary.track7d.map((d) => d.count))
    expect(summary.files.length).toBe(5)
    expect(summary.updated_at).toBe(summary.updatedAt)

    const lastDay = summary.track7d[6]
    expect(lastDay.date).toBe("2026-12-12")
    expect(lastDay.status).toBe("today")
    expect(lastDay.count).toBeGreaterThanOrEqual(2)

    const dec09 = summary.track7d.find((d) => d.date === "2026-12-09")
    expect(dec09?.status).toBe("ok")
    expect(dec09?.count).toBe(2)

    const dec07 = summary.track7d.find((d) => d.date === "2026-12-07")
    expect(dec07?.status).toBe("empty")
    expect(dec07?.count).toBe(0)

    const projSource = summary.sources.find((s) => s.id === "projects")
    expect(projSource?.status).toBe("warn")

    const telosSource = summary.sources.find((s) => s.id === "telos")
    expect(telosSource?.status).toBe("ok")

    writeDoc(
      join(fRoots.pulseStateDir, "state.json"),
      JSON.stringify({
        version: 1,
        jobs: {
          broken: { lastRun: fixedNow.getTime(), lastResult: "error", consecutiveFailures: 4 },
        },
      }),
      fixedNow,
    )
    const degraded = buildFreshnessSummary(fRoots, fixedNow)
    expect(degraded.pulseOk).toBe(false)
    expect(degraded.sources.find((s) => s.id === "pulse")?.status).toBe("err")

    const req = new Request("http://127.0.0.1:31337/api/freshness/summary", { method: "GET" })
    const res = await handleRequest(req, "/api/freshness/summary", fRoots)
    expect(res?.status).toBe(200)
    expect(res?.headers.get("cache-control")).toBe("private, no-store")
    const json = await res!.json()
    expect(Array.isArray(json.sources)).toBe(true)
    expect(json.track7d.length).toBe(7)
  } finally {
    rmSync(freshRootDir, { recursive: true, force: true })
  }
})

test("Voice Inbox processed notes and blog drafts are indexed via POST /api/search without leaking secrets", async () => {
  const voiceFixture = mkdtempSync(join(CACHE_BASE, "pulse-search-voice-"))
  try {
    const voiceInboxDir = join(voiceFixture, "Opptak")
    const vRoots: SearchRoots = {
      ...roots,
      voiceInboxDir,
    }

    writeDoc(
      join(voiceInboxDir, "ut", "2026-12-13-morgentur-notat.md"),
      [
        "---",
        'title: "Morgentur refleksjoner"',
        "---",
        "# Morgentur refleksjoner",
        "",
        "Tanker om løpetrening og stemmestyrt kunnskapsflyt med NB-Whisper.",
      ].join("\n"),
    )
    writeDoc(
      join(voiceInboxDir, "blogg", "2026-12-13-stemme-pipeline", "draft.md"),
      [
        "---",
        'title: "Fra lydopptak til bloggutkast lokalt"',
        "---",
        "# Fra lydopptak til bloggutkast lokalt",
        "",
        "Komplett lokal pipeline uten skytjenester for lydfiler.",
      ].join("\n"),
    )
    writeDoc(join(voiceInboxDir, "ut", ".env"), "SECRET=CANARY_VOICE_ENV_888")
    symlinkSync(outsideSecretFile, join(voiceInboxDir, "ut", "escape.md"))

    invalidateSearchIndex()

    const noteReq = new Request("http://127.0.0.1:31337/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "stemmestyrt kunnskapsflyt" }),
    })
    const noteRes = await handleRequest(noteReq, "/api/search", vRoots)
    expect(noteRes?.status).toBe(200)
    const noteBody = await noteRes!.json()
    const noteHit = noteBody.groups
      .flatMap((g: { items: Array<{ title: string; href: string; kind: string }> }) => g.items)
      .find((i: { title: string }) => i.title === "Morgentur refleksjoner")
    expect(noteHit).toBeDefined()
    expect(noteHit.kind).toBe("voice-note")
    expect(noteHit.href).toBe(
      `/voice?item=${encodeURIComponent("note:2026-12-13-morgentur-notat.md")}`,
    )

    const blogHit = searchCorpus({ q: "bloggutkast lokalt" }, vRoots)
      .groups.flatMap((g) => g.items)
      .find((i) => i.title === "Fra lydopptak til bloggutkast lokalt")
    expect(blogHit).toBeDefined()
    expect(blogHit!.kind).toBe("voice-blog")
    expect(blogHit!.href).toBe(
      `/voice?item=${encodeURIComponent("blog:2026-12-13-stemme-pipeline/draft.md")}`,
    )

    expect(searchCorpus({ q: "CANARY_VOICE_ENV_888" }, vRoots).total).toBe(0)
    expect(searchCorpus({ q: "CANARY_SYMLINK_ESCAPE_999" }, vRoots).total).toBe(0)
  } finally {
    invalidateSearchIndex()
    rmSync(voiceFixture, { recursive: true, force: true })
  }
})

test("POST /api/search matches Norwegian æ/ø/å page keywords for /wishes, /docs, /finances, and core pages", async () => {
  const cases: Array<{ query: string; expectedHref: string }> = [
    { query: "ønsker", expectedHref: "/wishes" },
    { query: "endringsønsker", expectedHref: "/wishes" },
    { query: "dokumentasjon", expectedHref: "/docs" },
    { query: "økonomi", expectedHref: "/finances" },
    { query: "snarveier", expectedHref: "/shortcuts" },
    { query: "søk", expectedHref: "/shortcuts" },
    { query: "spør", expectedHref: "/agents" },
    { query: "verktøy", expectedHref: "/skills" },
    { query: "personvern", expectedHref: "/privacy" },
    { query: "godkjenning", expectedHref: "/approvals" },
  ]

  for (const { query, expectedHref } of cases) {
    const req = new Request("http://127.0.0.1:31337/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: query }),
    })
    const res = await handleRequest(req, "/api/search", roots)
    expect(res?.status).toBe(200)
    const body = (await res!.json()) as {
      groups: Array<{ id: string; items: Array<{ href: string }> }>
    }
    const pagesGroup = body.groups.find((g) => g.id === "pages")
    expect(pagesGroup).toBeDefined()
    expect(pagesGroup!.items.some((item) => item.href === expectedHref)).toBe(true)
  }
})
