import { afterAll, beforeAll, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  buildVoiceStatus,
  getVoiceItemDetail,
  handleRequest,
  listVoiceItems,
  redactSecrets,
  type SystemdUnitStatus,
  type VoiceModuleOptions,
} from "./voice.ts"

const CACHE_BASE = join(homedir(), ".cache", "lifeos-test")
let fixtureBase = ""
let opts: VoiceModuleOptions

function writeDoc(filePath: string, content: string, mtime?: Date) {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf-8")
  if (mtime) {
    utimesSync(filePath, mtime, mtime)
  }
}

function makeFakeCheckUnit(map: Record<string, Partial<SystemdUnitStatus>>) {
  return (unit: string): SystemdUnitStatus => {
    const entry = map[unit]
    return {
      unit,
      state: entry?.state ?? "not-installed",
      active: entry?.active ?? entry?.state === "active",
      installed: entry?.installed ?? (entry?.state !== undefined && entry.state !== "not-installed"),
    }
  }
}

beforeAll(() => {
  mkdirSync(CACHE_BASE, { recursive: true })
  fixtureBase = mkdtempSync(join(CACHE_BASE, "pulse-voice-"))

  const homeDir = join(fixtureBase, "home")
  const userDir = join(homeDir, ".claude", "LIFEOS", "USER")
  const opptakDir = join(homeDir, "Opptak")
  const venvPython = join(homeDir, ".local", "share", "lifeos-voice-inbox", ".venv", "bin", "python")
  const dictCacheDir = join(homeDir, ".cache", "lifeos-dictation")

  // Voice Inbox config matching VOICE_INBOX/config.ts schema
  writeDoc(
    join(userDir, "VOICE_INBOX", "config.json"),
    JSON.stringify({
      inboxDir: join(opptakDir, "inn"),
      outputDir: join(opptakDir, "ut"),
      blogDir: join(opptakDir, "blogg"),
      archiveDir: join(opptakDir, "arkiv"),
      errorDir: join(opptakDir, "feil"),
      whisper: {
        backend: "faster-whisper",
        model: "NbAiLab/nb-whisper-large",
        language: "no",
      },
      claude: {
        defaultMode: "auto",
      },
      notify: {
        ntfyTokenEnv: "SHOULD_NOT_LEAK_TOKEN_123",
      },
    }),
  )

  // Queue files across inn, ut, blogg, arkiv, feil
  writeDoc(join(opptakDir, "inn", "mote-opptak.m4a"), "fake-audio-1")
  writeDoc(join(opptakDir, "inn", "ide-tur.wav"), "fake-audio-2")

  const older = new Date("2026-12-10T09:00:00Z")
  const newer = new Date("2026-12-12T15:30:00Z")
  const newest = new Date("2026-12-13T08:00:00Z")

  const longParagraph = "Dette er et langt sammendrag av ideer fra morgenturen om lokal AI og arbeidsflyt. ".repeat(10)
  writeDoc(
    join(opptakDir, "ut", "2026-12-12-morgentur.md"),
    [
      "---",
      'title: "Ideer fra morgentur"',
      "mode: note",
      "---",
      "# Ideer fra morgentur",
      "",
      longParagraph,
      "Authorization: Bearer super-secret-voice-token-999",
    ].join("\n"),
    newer,
  )

  writeDoc(
    join(opptakDir, "ut", "2026-12-10-ukesmote.md"),
    "# Ukesmøte oppsummering\n\nHusk å følge opp treningslogg og budsjett.\n",
    older,
  )

  // Flat blog draft in blogg/
  writeDoc(
    join(opptakDir, "blogg", "2026-12-13-lokal-whisper.md"),
    [
      "---",
      'title: "Lokal NB-Whisper på RTX 4070 Ti"',
      "mode: blog",
      "---",
      "# Lokal NB-Whisper på RTX 4070 Ti",
      "",
      "Hvorfor lokal transkripsjon gir raskere arbeidsflyt og fullt personvern.",
    ].join("\n"),
    newest,
  )

  // Bundled blog draft (draft.md + auxiliary files that should not clutter count/list)
  writeDoc(
    join(opptakDir, "blogg", "2026-12-11-stemmeblogg", "draft.md"),
    "# Stemmeblogg fra skogstur\n\nUtkast generert direkte fra lydopptak.\n",
    new Date("2026-12-11T10:00:00Z"),
  )
  writeDoc(
    join(opptakDir, "blogg", "2026-12-11-stemmeblogg", "transcript.md"),
    "# Raw Transcript\n\nAuxiliary file.\n",
  )
  writeDoc(
    join(opptakDir, "blogg", "2026-12-11-stemmeblogg", "cover-brief.md"),
    "# Cover Brief\n\nAuxiliary file.\n",
  )

  writeDoc(join(opptakDir, "arkiv", "2026-12-10-ferdig.m4a"), "archived")
  writeDoc(join(opptakDir, "feil", "korrupt.m4a"), "corrupt")

  // Secret & symlink escape fixtures inside Voice Inbox
  const outsideFile = join(fixtureBase, "outside-secret.md")
  writeDoc(outsideFile, "# Top Secret\nCANARY_OUTSIDE_SYMLINK_SECRET")
  symlinkSync(outsideFile, join(opptakDir, "ut", "escape.md"))
  writeDoc(join(opptakDir, "ut", ".env"), "SECRET=CANARY_DOTENV_SECRET")
  writeDoc(join(opptakDir, "ut", "api.token"), "CANARY_TOKEN_FILE")
  writeDoc(join(opptakDir, "ut", "secrets.md"), "# Canary\nCANARY_SECRETS_MD")

  // GPU venv binary
  writeDoc(venvPython, "#!/bin/sh\n")

  // Relay config (including secret file paths and inline canary fields that must NEVER be returned)
  writeDoc(
    join(userDir, "RELAY", "config.json"),
    JSON.stringify({
      transport: "telegram",
      allowedSenders: ["+4799999999", "123456789"],
      guardScope: "strict",
      whisper: {
        backend: "faster-whisper",
        model: "NbAiLab/nb-whisper-medium",
        language: "no",
      },
      telegram: {
        botTokenFile: join(userDir, "RELAY", "secrets", "telegram.token"),
        botToken: "CANARY_INLINE_TELEGRAM_TOKEN_XYZ",
        allowedChatIds: ["987654321"],
      },
      worker: {
        url: "https://secret-worker.example.workers.dev",
        tokenFile: join(userDir, "RELAY", "secrets", "worker.token"),
        token: "CANARY_WORKER_SECRET_ABC",
      },
      voiceReply: {
        enabled: true,
        maxSentences: 2,
      },
    }),
  )

  // Relay state: approvals & threads
  const relayStateDir = join(userDir, "RELAY", "state")
  writeDoc(
    join(relayStateDir, "approvals.json"),
    JSON.stringify({
      version: 1,
      approvals: [
        {
          id: "apr-pending-1",
          threadId: "tg-1",
          senderId: "123456789",
          category: "deploy_service",
          summary: "Rull ut Pulse med token=CANARY_APPROVAL_SECRET_777", // gitleaks:allow (syntetisk token)
          status: "pending",
          createdAt: "2026-12-13T10:00:00Z",
          expiresAt: "2026-12-14T10:00:00Z",
        },
        {
          id: "apr-expired-2",
          threadId: "tg-1",
          senderId: "123456789",
          category: "delete",
          summary: "Gammel utløpt forespørsel",
          status: "pending",
          createdAt: "2026-12-01T10:00:00Z",
          expiresAt: "2026-12-02T10:00:00Z",
        },
        {
          id: "apr-done-3",
          threadId: "tg-1",
          senderId: "123456789",
          category: "write_sensitive",
          summary: "Allerede godkjent",
          status: "approved",
          createdAt: "2026-12-12T10:00:00Z",
          expiresAt: "2026-12-13T10:00:00Z",
        },
      ],
    }),
  )

  writeDoc(
    join(relayStateDir, "threads.json"),
    JSON.stringify({
      version: 1,
      threads: {
        "tg-1": {
          threadId: "tg-1",
          senderId: "123456789",
          transport: "telegram",
          summary: "Diskusjon om trening og ukas plan",
          messages: [
            { role: "user", text: "Hva står på planen i dag?", timestamp: "2026-12-13T09:00:00Z" },
            { role: "assistant", text: "Du har to møter og løpeøkt kl 17.", timestamp: "2026-12-13T09:01:00Z" },
          ],
          updatedAt: "2026-12-13T09:01:00Z",
        },
      },
    }),
  )

  // Dictation config & preroll socket marker
  writeDoc(
    join(userDir, "DICTATION", "config.json"),
    JSON.stringify({
      config: {
        platform: "linux",
        tapThresholdMs: 380,
        prerollMs: 350,
        ringBufferSeconds: 3,
      },
      linux: {
        whisperModel: "NbAiLab/nb-whisper-medium",
      },
    }),
  )
  writeDoc(join(dictCacheDir, "preroll.sock"), "")

  opts = {
    homeDir,
    userDir,
    voiceInboxVenvPython: venvPython,
    dictationCacheDir: dictCacheDir,
    now: new Date("2026-12-13T12:00:00Z"),
    checkUnit: makeFakeCheckUnit({
      "com.lifeos.voice-inbox.path": { state: "active", active: true, installed: true },
      "com.lifeos.relay.service": { state: "inactive", active: false, installed: true },
      "com.lifeos.dictation-preroll.service": { state: "active", active: true, installed: true },
    }),
  }
})

afterAll(() => {
  if (fixtureBase) {
    rmSync(fixtureBase, { recursive: true, force: true })
  }
})

test("buildVoiceStatus reports queue counts, service states, GPU venv, dictation, and never leaks secrets", () => {
  const status = buildVoiceStatus(opts)
  const serialized = JSON.stringify(status)

  // Secret leakage checks
  expect(serialized).not.toContain("CANARY_INLINE_TELEGRAM_TOKEN_XYZ")
  expect(serialized).not.toContain("CANARY_WORKER_SECRET_ABC")
  expect(serialized).not.toContain("CANARY_APPROVAL_SECRET_777")
  expect(serialized).not.toContain("SHOULD_NOT_LEAK_TOKEN_123")
  expect(serialized).not.toContain("telegram.token")
  expect(serialized).not.toContain("worker.token")
  expect(serialized).not.toContain("+4799999999")
  expect(serialized).not.toContain("secret-worker.example.workers.dev")

  // Voice Inbox counts matching { inn, ut, blogg, arkiv, feil }
  expect(status.voiceInbox.configured).toBe(true)
  expect(status.voiceInbox.counts).toEqual({
    inn: 2,
    ut: 2, // excludes escape.md, .env, api.token, secrets.md
    blogg: 2, // flat md + draft.md (excludes transcript.md & cover-brief.md)
    arkiv: 1,
    feil: 1,
  })
  expect(status.voiceInbox.totalProcessed).toBe(4)
  expect(status.voiceInbox.gpuVenvReady).toBe(true)
  expect(status.voiceInbox.service.active).toBe(true)
  expect(status.voiceInbox.whisperModel).toBe("NbAiLab/nb-whisper-large")

  // Tex / Relay
  expect(status.relay.configured).toBe(true)
  expect(status.relay.transport).toBe("telegram")
  expect(status.relay.guardScope).toBe("strict")
  expect(status.relay.allowedSendersCount).toBe(2)
  expect(status.relay.telegramConfigured).toBe(true)
  expect(status.relay.workerConfigured).toBe(true)
  expect(status.relay.voiceReplyEnabled).toBe(true)
  expect(status.relay.service.state).toBe("inactive")
  expect(status.relay.pendingApprovalsCount).toBe(1) // excludes expired + approved
  expect(status.relay.totalApprovalsCount).toBe(3)
  expect(status.relay.pendingApprovals[0]?.summary).toContain("[REDACTED]")
  expect(status.relay.threadCount).toBe(1)
  expect(status.relay.recentThreads[0]?.messageCount).toBe(2)

  // Dictation
  expect(status.dictation.configured).toBe(true)
  expect(status.dictation.tapThresholdMs).toBe(380)
  expect(status.dictation.prerollMs).toBe(350)
  expect(status.dictation.ringBufferSeconds).toBe(3)
  expect(status.dictation.prerollSocketExists).toBe(true)
  expect(status.dictation.service.active).toBe(true)
})

test("buildVoiceStatus degrades gracefully when configs and dirs do not exist", () => {
  const emptyHome = mkdtempSync(join(CACHE_BASE, "pulse-voice-empty-"))
  try {
    const status = buildVoiceStatus({
      homeDir: emptyHome,
      userDir: join(emptyHome, ".claude", "LIFEOS", "USER"),
      checkUnit: makeFakeCheckUnit({}),
    })
    expect(status.voiceInbox.configured).toBe(false)
    expect(status.voiceInbox.baseDir).toBe("~/Opptak")
    expect(status.voiceInbox.dirs).toEqual({
      inn: "~/Opptak/inn",
      ut: "~/Opptak/ut",
      blogg: "~/Opptak/blogg",
      arkiv: "~/Opptak/arkiv",
      feil: "~/Opptak/feil",
    })
    expect(status.voiceInbox.counts).toEqual({
      inn: 0,
      ut: 0,
      blogg: 0,
      arkiv: 0,
      feil: 0,
    })
    expect(status.voiceInbox.gpuVenvReady).toBe(false)
    expect(status.voiceInbox.service.state).toBe("not-installed")
    expect(status.relay.configured).toBe(false)
    expect(status.relay.pendingApprovalsCount).toBe(0)
    expect(status.relay.threadCount).toBe(0)
    expect(status.dictation.configured).toBe(false)
    expect(status.dictation.prerollSocketExists).toBe(false)
  } finally {
    rmSync(emptyHome, { recursive: true, force: true })
  }
})

test("listVoiceItems returns sorted notes & blog drafts with capped, redacted excerpts and excludes escapes/secrets", () => {
  const res = listVoiceItems(opts)
  expect(res.total).toBe(4)
  // Sorted newest first
  expect(res.items[0]?.title).toBe("Lokal NB-Whisper på RTX 4070 Ti")
  expect(res.items[0]?.kind).toBe("blog")
  expect(res.items[1]?.title).toBe("Ideer fra morgentur")
  expect(res.items[1]?.kind).toBe("note")

  for (const item of res.items) {
    expect(item.excerpt.length).toBeLessThanOrEqual(300)
    expect(item.excerpt).not.toContain("super-secret-voice-token-999")
    expect(item.excerpt).not.toContain("CANARY_OUTSIDE_SYMLINK_SECRET")
    expect(item.filename).not.toBe("escape.md")
    expect(item.filename).not.toBe("secrets.md")
    expect(item.filename).not.toBe("transcript.md")
  }

  const notesOnly = listVoiceItems({ ...opts, kind: "note" })
  expect(notesOnly.total).toBe(2)
  expect(notesOnly.items.every((i) => i.kind === "note")).toBe(true)

  const blogsOnly = listVoiceItems({ ...opts, kind: "blog" })
  expect(blogsOnly.total).toBe(2)
  expect(blogsOnly.items.every((i) => i.kind === "blog")).toBe(true)

  const searched = listVoiceItems({ ...opts, q: "skogstur" })
  expect(searched.total).toBe(1)
  expect(searched.items[0]?.title).toBe("Stemmeblogg fra skogstur")
})

test("getVoiceItemDetail enforces realpath confinement and rejects traversal, symlinks, and forbidden files", () => {
  const valid = getVoiceItemDetail("note:2026-12-12-morgentur.md", opts)
  expect(valid.status).toBe(200)
  if (valid.status === 200) {
    expect(valid.item.title).toBe("Ideer fra morgentur")
    expect(valid.item.content).toContain("Bearer [REDACTED]")
    expect(valid.item.content).not.toContain("super-secret-voice-token-999")
  }

  const nestedBlog = getVoiceItemDetail("blog:2026-12-11-stemmeblogg/draft.md", opts)
  expect(nestedBlog.status).toBe(200)

  // Path traversal attempts
  expect(getVoiceItemDetail("note:../outside-secret.md", opts).status).toBe(403)
  expect(getVoiceItemDetail("note:/etc/passwd", opts).status).toBe(403)
  expect(getVoiceItemDetail("note:foo\\bar.md", opts).status).toBe(400)
  expect(getVoiceItemDetail("note:escape.md", opts).status).toBe(403)
  expect(getVoiceItemDetail("note:.env", opts).status).toBe(403)
  expect(getVoiceItemDetail("note:secrets.md", opts).status).toBe(403)
  expect(getVoiceItemDetail("note:nonexistent.md", opts).status).toBe(404)
  expect(getVoiceItemDetail("invalid-format", opts).status).toBe(400)
})

test("HTTP handleRequest serves /api/voice/status, /api/voice/items, /api/voice/item and rejects non-GET", async () => {
  const statusReq = new Request("http://127.0.0.1:31337/api/voice/status", { method: "GET" })
  const statusRes = await handleRequest(statusReq, "/api/voice/status", opts)
  expect(statusRes?.status).toBe(200)
  expect(statusRes?.headers.get("cache-control")).toBe("no-store")
  const statusJson = await statusRes!.json()
  expect(statusJson.voiceInbox.counts.ut).toBe(2)
  expect(statusJson.voiceInbox.counts.blogg).toBe(2)

  const itemsReq = new Request("http://127.0.0.1:31337/api/voice/items?kind=blog", { method: "GET" })
  const itemsRes = await handleRequest(itemsReq, "/api/voice/items", opts)
  expect(itemsRes?.status).toBe(200)
  const itemsJson = await itemsRes!.json()
  expect(itemsJson.total).toBe(2)

  const detailReq = new Request(
    "http://127.0.0.1:31337/api/voice/items?item=blog:2026-12-13-lokal-whisper.md",
    { method: "GET" },
  )
  const detailRes = await handleRequest(detailReq, "/api/voice/items", opts)
  expect(detailRes?.status).toBe(200)
  const detailJson = await detailRes!.json()
  expect(detailJson.item.content).toContain("Lokal NB-Whisper")

  const postReq = new Request("http://127.0.0.1:31337/api/voice/status", { method: "POST" })
  expect((await handleRequest(postReq, "/api/voice/status", opts))?.status).toBe(405)

  const unrelated = new Request("http://127.0.0.1:31337/api/other", { method: "GET" })
  expect(await handleRequest(unrelated, "/api/other", opts)).toBeNull()
})

test("redactSecrets masks bearer tokens, API keys, telegram bot tokens, and key-value secrets", () => {
  expect(redactSecrets("Bearer abcDEF123456")).toBe("Bearer [REDACTED]")
  expect(redactSecrets("bot12345678:AAH1234567890abcdefghijk")).toBe("bot[REDACTED]")
  expect(redactSecrets("api_key=sk-1234567890abcdefghij")).toBe("api_key=[REDACTED]") // gitleaks:allow (syntetisk token)
})
