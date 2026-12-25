import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createDefaultConfig,
  detectModeFromFilename,
  isSupportedAudioFile,
  mergeConfig,
  type TranscriptionResult,
  type VoiceInboxConfig,
} from "./config.ts";
import { buildInstallPlan, runInstall } from "./install.ts";
import {
  StateStore,
  processAudioFile,
  waitForFileStability,
  type ClaudeRunner,
} from "./processor.ts";
import type { Transcriber } from "./transcribe.ts";
import { scanInbox } from "./watcher.ts";

const TEST_CACHE_ROOT = join(homedir(), ".cache", "lifeos-voice-inbox-test");

let testRoot = "";
let testConfig: VoiceInboxConfig;

function makeTestConfig(root: string): VoiceInboxConfig {
  const base = createDefaultConfig(root);
  return mergeConfig(
    base,
    {
      inboxDir: join(root, "Opptak", "inn"),
      outputDir: join(root, "Opptak", "ut"),
      blogDir: join(root, "Opptak", "blogg"),
      archiveDir: join(root, "Opptak", "arkiv"),
      errorDir: join(root, "Opptak", "feil"),
      cacheDir: join(root, "cache"),
      stateFile: join(root, "state", "processed.json"),
      stability: {
        waitMs: 40,
        pollIntervalMs: 15,
        maxWaitMs: 2_000,
      },
      retries: {
        maxAttempts: 2,
        delayMs: 10,
      },
      hooks: {
        exportTodoIcs: false,
        icsDir: join(root, "Opptak", "ut", "kalender"),
        postProcessCommand: "",
      },
    },
    root
  );
}

function createFakeAudio(filename: string, content = "FAKE-AUDIO-BYTES"): string {
  mkdirSync(testConfig.inboxDir, { recursive: true });
  const filePath = join(testConfig.inboxDir, filename);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function createMockTranscriber(
  override?: Partial<TranscriptionResult>
): Transcriber {
  return {
    async transcribe() {
      return {
        text:
          override?.text ??
          "Hei, jeg vil bare notere at vi ma bestille nye løpesko innen fredag og sende oppdatering til teamet.",
        language: override?.language ?? "no",
        durationSeconds: override?.durationSeconds ?? 47.4,
        segments: override?.segments ?? [
          {
            start: 0.0,
            end: 12.5,
            text: "Hei, jeg vil bare notere at vi ma bestille nye løpesko innen fredag.",
          },
          {
            start: 12.5,
            end: 24.0,
            text: "Og sende oppdatering til teamet.",
          },
        ],
        model: override?.model ?? "NbAiLab/nb-whisper-medium",
        backend: override?.backend ?? "faster-whisper:cuda:float16",
      };
    },
  };
}

const mockClaudeRunner: ClaudeRunner = async (req) => {
  if (req.stage === "classify") {
    if (req.userPrompt.includes("BLOGG_OG_NOTAT")) {
      return JSON.stringify({
        mode: "both",
        reason: "Opptaket har bade gjoremal og artikkelide.",
        suggestedTitle: "Lokal AI i hverdagen",
        language: "no",
      });
    }
    return JSON.stringify({
      mode: "note",
      reason: "Kort arbeidsnotat med konkrete gjoremal.",
      suggestedTitle: "Ukens oppfolging",
      language: "no",
    });
  }

  if (req.stage === "note") {
    return JSON.stringify({
      title: "Innkjop og teamoppdatering",
      language: "no",
      tags: ["innkjop", "team"],
      summary:
        "Kort taleopptak med to konkrete oppfolginger. Vi bestiller utstyr og oppdaterer teamet for helgen.",
      todos: [
        {
          text: "Bestille nye lopesko",
          owner: "Kari",
          due: "2026-12-18",
        },
        {
          text: "Sende statusoppdatering til teamet",
          owner: null,
          due: null,
        },
      ],
      keyPoints: [
        "Lopeskoene bor bestilles for helgen.",
        "Teamet trenger kort status.",
      ],
      decisions: ["Bruk lokal innboks for alle raske opptak."],
      cleanedTranscript:
        "Jeg vil bare notere at vi ma bestille nye lopesko innen fredag, og sende oppdatering til teamet.",
    });
  }

  if (req.stage === "blog-plan") {
    return JSON.stringify({
      title: "Hvorfor lokale taleopptak slar skynotater",
      coreIdea:
        "Et lokalt opptaksrute med NB-Whisper og Claude Code gjor ideer fra turer til strukturerte utkast uten a sende lyd til skyen.",
      angle:
        "Praktisk arbeidsflyt for folk som tenker best mens de gar, men vil eie egne data.",
      targetReader: "Utviklere og skribenter som onsker lokal-forst verktoy.",
      language: "no",
      tags: ["lokal-ai", "nb-whisper", "skriving"],
      sections: [
        {
          heading: "Friksjonen som dreper gode ideer",
          points: ["Ideer dukker opp nar man ikke sitter ved tastaturet."],
        },
        {
          heading: "En mappe som gjor hele jobben",
          points: ["NB-Whisper gir presis norsk tekst lokalt pa egen maskin."],
        },
      ],
    });
  }

  // blog-draft
  return JSON.stringify({
    title: "Hvorfor lokale taleopptak slar skynotater",
    summary:
      "Nar lydfiler transkriberes lokalt med NB-Whisper, kan du snakke fritt pa tur og finne ferdige utkast nar du kommer hjem.",
    language: "no",
    tags: ["lokal-ai", "nb-whisper", "skriving"],
    articleMarkdown: [
      "## Friksjonen som dreper gode ideer",
      "",
      "De beste poengene kommer sjelden foran en tom editor. De dukker opp pa tur eller mellom moter — akkurat nar du ikke vil skrive pa mobilskjermen.",
      "",
      "## En mappe som gjor hele jobben",
      "",
      "Med en lokal mappevokter og NB-Whisper blir hvert opptak gjort om til tekst pa egen maskin, for Claude Code rydder strukturen.",
    ].join("\n"),
    cleanedTranscript:
      "Jeg har testet a legge taleopptak rett i en lokal innboks som kjorer NB-Whisper pa egen maskin.",
    coverBrief: {
      concept:
        "En enkel analog diktafon ved siden av en apen notatbok pa et lyst trebord, med subtil lydbolge i bakgrunnen.",
      visualStyle: "Minimalistisk nordisk redaksjonell illustrasjon med naturlig dagslys.",
      composition: "Skra ovenfra, god luft pa venstre side, skarpt fokus pa diktafonen.",
      colorPalette: "Dempet salviegronn, varm eik, grafitt og kremhvit.",
      aspectRatio: "16:9",
      prompt:
        "Minimalist Scandinavian editorial photography of a compact matte black voice recorder resting beside a clean linen notebook on a pale oak desk, soft morning daylight, muted sage green paper backdrop, subtle acoustic wave shadow, crisp focus, calm composition, 16:9",
      negativePrompt: "text, watermark, neon lights, glowing brain, clutter",
      altText: "Kompakt diktafon ved siden av en notatbok pa et lyst trebord.",
    },
  });
};

beforeEach(() => {
  mkdirSync(TEST_CACHE_ROOT, { recursive: true });
  testRoot = join(
    TEST_CACHE_ROOT,
    `run-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  );
  mkdirSync(testRoot, { recursive: true });
  testConfig = makeTestConfig(testRoot);
});

afterEach(() => {
  if (testRoot && existsSync(testRoot)) {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

describe("LifeOS Voice Inbox", () => {
  test("detekterer riktig modus fra filnavnprefikser", () => {
    expect(detectModeFromFilename("/opptak/blogg-ide.m4a")).toBe("blog");
    expect(detectModeFromFilename("/opptak/Blog_ny-artikkel.wav")).toBe("blog");
    expect(detectModeFromFilename("/opptak/todo-handle.m4a")).toBe("todo");
    expect(detectModeFromFilename("/opptak/gjoremal-fredag.mp3")).toBe("todo");
    expect(detectModeFromFilename("/opptak/gjøremål_uke.ogg")).toBe("todo");
    expect(detectModeFromFilename("/opptak/notat-mote.opus")).toBe("note");
    expect(detectModeFromFilename("/opptak/opptak-2026-12-12.m4a")).toBe("auto");
  });

  test("filtrerer stottede og ikke-stottede lydformater", () => {
    for (const ext of [
      ".m4a",
      ".mp3",
      ".wav",
      ".ogg",
      ".opus",
      ".flac",
      ".aac",
      ".webm",
      ".caf",
    ]) {
      expect(isSupportedAudioFile(`/inn/test${ext}`)).toBe(true);
    }

    expect(isSupportedAudioFile("/inn/notat.txt")).toBe(false);
    expect(isSupportedAudioFile("/inn/utkast.md")).toBe(false);
    expect(isSupportedAudioFile("/inn/halvferdig.m4a.part")).toBe(false);
    expect(isSupportedAudioFile("/inn/synk.m4a.icloud")).toBe(false);
    expect(isSupportedAudioFile("/inn/.skjult.m4a")).toBe(false);
    expect(isSupportedAudioFile("/inn/.DS_Store")).toBe(false);
  });

  test("venter til filstorrelsen er stabil for behandling", async () => {
    const filePath = createFakeAudio("synk-opptak.m4a", "del-1");
    const started = Date.now();

    setTimeout(() => {
      appendFileSync(filePath, "-del-2");
    }, 35);

    setTimeout(() => {
      appendFileSync(filePath, "-del-3");
    }, 75);

    const stable = await waitForFileStability(filePath, {
      waitMs: 80,
      pollIntervalMs: 15,
      maxWaitMs: 2_000,
    });

    const elapsed = Date.now() - started;
    expect(stable).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(130);
    expect(readFileSync(filePath, "utf8")).toBe("del-1-del-2-del-3");
  });

  test("genererer note/todo Markdown med frontmatter, ICS-eksport og arkiverer lydfil", async () => {
    testConfig.hooks.exportTodoIcs = true;
    const audioPath = createFakeAudio("todo-handle.m4a", "audio-todo-1");

    const res = await processAudioFile(
      audioPath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T08:30:00Z"),
      }
    );

    expect(res.status).toBe("processed");
    expect(res.mode).toBe("todo");
    expect(res.outputs.length).toBe(2);

    const mdPath = res.outputs.find((p) => p.endsWith(".md"))!;
    const icsPath = res.outputs.find((p) => p.endsWith(".ics"))!;
    expect(existsSync(mdPath)).toBe(true);
    expect(existsSync(icsPath)).toBe(true);

    const md = readFileSync(mdPath, "utf8");
    expect(md).toContain("---");
    expect(md).toContain("type: voice-todo");
    expect(md).toContain("date: 2026-12-12");
    expect(md).toContain("source_audio: todo-handle.m4a");
    expect(md).toContain("## Sammendrag");
    expect(md).toContain("- [ ] Bestille nye lopesko (ansvarlig: Kari, frist: 2026-12-18)");
    expect(md).toContain("## Renset transkripsjon");

    const ics = readFileSync(icsPath, "utf8");
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("DTSTART;VALUE=DATE:20261218");
    expect(ics).toContain("SUMMARY:Bestille nye lopesko");

    // Lydfilen skal vare flyttet fra inn/ til arkiv/
    expect(existsSync(audioPath)).toBe(false);
    expect(res.archivePath && existsSync(res.archivePath)).toBe(true);

    const store = new StateStore(testConfig.stateFile);
    expect(store.has(res.sha256!)).toBe(true);
  });

  test("blogginnlegg-pipeline lager draft.md, transcript.md og cover-brief.md uten tankestrek", async () => {
    const audioPath = createFakeAudio("blogg-lokal-ai.m4a", "audio-blog-1");
    const stages: string[] = [];

    const res = await processAudioFile(
      audioPath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: async (req, cfg) => {
          stages.push(req.stage);
          return mockClaudeRunner(req, cfg);
        },
        now: () => new Date("2026-12-12T09:00:00Z"),
      }
    );

    expect(res.status).toBe("processed");
    expect(res.mode).toBe("blog");
    expect(stages).toEqual(["blog-plan", "blog-draft"]);
    expect(res.outputs.length).toBe(3);

    const draftPath = res.outputs.find((p) => p.endsWith("/draft.md"))!;
    const transcriptPath = res.outputs.find((p) => p.endsWith("/transcript.md"))!;
    const coverPath = res.outputs.find((p) => p.endsWith("/cover-brief.md"))!;

    expect(draftPath).toContain(join(testConfig.blogDir, "2026-12-12-"));
    expect(existsSync(draftPath)).toBe(true);
    expect(existsSync(transcriptPath)).toBe(true);
    expect(existsSync(coverPath)).toBe(true);

    const draft = readFileSync(draftPath, "utf8");
    expect(draft).toContain("type: voice-blog-draft");
    expect(draft).toContain("cover_brief: cover-brief.md");
    expect(draft).toContain("cover_prompt:");
    expect(draft).toContain("## Friksjonen som dreper gode ideer");
    // Verifiser at eventuell tankestrek fra modellen blir renset bort
    expect(draft).not.toContain("—");
    expect(draft).not.toContain("–");

    const transcript = readFileSync(transcriptPath, "utf8");
    expect(transcript).toContain("type: voice-transcript");
    expect(transcript).toContain("## Tidsstemplede segmenter");
    expect(transcript).toContain("[00:00 -> 00:12]");

    const cover = readFileSync(coverPath, "utf8");
    expect(cover).toContain("type: voice-blog-cover-brief");
    expect(cover).toContain("## Prompt (klar for bildegenerering)");
    expect(cover).toContain("Minimalist Scandinavian editorial photography");

    expect(existsSync(audioPath)).toBe(false);
    expect(res.archivePath && existsSync(res.archivePath)).toBe(true);
  });

  test("auto-modus kan klassifisere til both og generere bade notat og bloggpakke", async () => {
    const audioPath = createFakeAudio("tur-opptak.m4a", "audio-both-1");

    const res = await processAudioFile(
      audioPath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber({
          text: "BLOGG_OG_NOTAT: Vi ma bestille sko og skrive om lokal AI.",
        }),
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T10:00:00Z"),
      }
    );

    expect(res.status).toBe("processed");
    expect(res.mode).toBe("both");
    // 1 notat i ut/ + 3 filer i blogg/
    expect(res.outputs.length).toBe(4);
    expect(res.outputs.some((p) => p.startsWith(testConfig.outputDir))).toBe(true);
    expect(res.outputs.some((p) => p.endsWith("/draft.md"))).toBe(true);
    expect(res.outputs.some((p) => p.endsWith("/cover-brief.md"))).toBe(true);
  });

  test("SHA-256 duplikatbeskyttelse hopper over allerede behandlet lydfil", async () => {
    const firstPath = createFakeAudio("notat-forste.m4a", "IDENTISK-LYD-PAYLOAD");

    const first = await processAudioFile(
      firstPath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T11:00:00Z"),
      }
    );
    expect(first.status).toBe("processed");

    // Legg inn eksakt samme innhold med et annet filnavn
    const duplicatePath = createFakeAudio("notat-kopi.m4a", "IDENTISK-LYD-PAYLOAD");
    let transcribeCalled = 0;

    const second = await processAudioFile(
      duplicatePath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: {
          async transcribe(p, c) {
            transcribeCalled += 1;
            return createMockTranscriber().transcribe(p, c);
          },
        },
        claudeRunner: mockClaudeRunner,
      }
    );

    expect(second.status).toBe("skipped-duplicate");
    expect(second.sha256).toBe(first.sha256);
    expect(transcribeCalled).toBe(0);

    // Med --force skal filen behandles pa nytt
    const forced = await processAudioFile(
      duplicatePath,
      testConfig,
      { skipStabilityCheck: true, force: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T11:05:00Z"),
      }
    );
    expect(forced.status).toBe("processed");
  });

  test("dry-run skriver ingen filer og flytter ikke lydfilen", async () => {
    const audioPath = createFakeAudio("notat-dry.m4a", "DRY-RUN-AUDIO");

    const res = await processAudioFile(
      audioPath,
      testConfig,
      { dryRun: true, skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: mockClaudeRunner,
      }
    );

    expect(res.status).toBe("dry-run");
    expect(res.outputs.length).toBe(1);
    expect(existsSync(res.outputs[0])).toBe(false);
    expect(existsSync(audioPath)).toBe(true);
    expect(existsSync(testConfig.stateFile)).toBe(false);
  });

  test("flytter fil til feil/ og skriver .error.txt uten hemmeligheter nar transkripsjon feiler", async () => {
    const audioPath = createFakeAudio("ødelagt.m4a", "CORRUPT-AUDIO");
    let attempts = 0;

    const failingTranscriber: Transcriber = {
      async transcribe() {
        attempts += 1;
        throw new Error(
          "ffmpeg feilet med korrupt fil (Authorization: Bearer super-secret-token-123)"
        );
      },
    };

    const res = await processAudioFile(
      audioPath,
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: failingTranscriber,
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T12:00:00Z"),
      }
    );

    expect(attempts).toBe(testConfig.retries.maxAttempts);
    expect(res.status).toBe("failed");
    expect(existsSync(audioPath)).toBe(false);
    expect(res.errorPath && existsSync(res.errorPath)).toBe(true);
    expect(res.errorReportPath && existsSync(res.errorReportPath)).toBe(true);

    const report = readFileSync(res.errorReportPath!, "utf8");
    expect(report).toContain("Fase: transcribe");
    expect(report).toContain("Forsok: 2");
    expect(report).toContain("Bearer [REDACTED]");
    expect(report).not.toContain("super-secret-token-123");
  });

  test("scanInbox behandler kun stottede lydfiler og ignorerer andre filer", async () => {
    createFakeAudio("notat-en.m4a", "AUDIO-1");
    createFakeAudio("blogg-to.wav", "AUDIO-2");
    writeFileSync(join(testConfig.inboxDir, "lesmeg.txt"), "ikke lyd", "utf8");
    writeFileSync(join(testConfig.inboxDir, "synker.m4a.part"), "uferdig", "utf8");

    const summary = await scanInbox(
      testConfig,
      { skipStabilityCheck: true },
      {
        transcriber: createMockTranscriber(),
        claudeRunner: mockClaudeRunner,
        now: () => new Date("2026-12-12T13:00:00Z"),
      }
    );

    expect(summary.found).toBe(2);
    expect(summary.processed).toBe(2);
    expect(summary.failed).toBe(0);
    // Ikke-lydfiler skal fortsatt ligge urort i innboksen
    expect(existsSync(join(testConfig.inboxDir, "lesmeg.txt"))).toBe(true);
    expect(existsSync(join(testConfig.inboxDir, "synker.m4a.part"))).toBe(true);
  });

  test("install.ts genererer systemd --user og launchd WatchPaths i dry-run", async () => {
    const linuxPlan = buildInstallPlan({
      config: testConfig,
      configPath: join(testRoot, "config.json"),
      targetPlatform: "linux",
      home: testRoot,
      bunBinary: "/usr/local/bin/bun",
    });

    expect(linuxPlan.serviceFiles.length).toBe(2);
    const serviceFile = linuxPlan.serviceFiles.find((f) =>
      f.path.endsWith("com.lifeos.voice-inbox.service")
    )!;
    const pathFile = linuxPlan.serviceFiles.find((f) =>
      f.path.endsWith("com.lifeos.voice-inbox.path")
    )!;
    expect(serviceFile.content).toContain("Type=oneshot");
    expect(serviceFile.content).toContain("cli.ts scan");
    expect(pathFile.content).toContain(`DirectoryNotEmpty=${testConfig.inboxDir}`);
    expect(pathFile.content).toContain(`PathChanged=${testConfig.inboxDir}`);

    const macRes = await runInstall({
      config: testConfig,
      configPath: join(testRoot, "config.json"),
      targetPlatform: "macos",
      dryRun: true,
      home: testRoot,
    });

    expect(macRes.applied).toBe(false);
    expect(macRes.plan.serviceFiles.length).toBe(1);
    const plist = macRes.plan.serviceFiles[0];
    expect(plist.path).toContain("com.lifeos.voice-inbox.plist");
    expect(plist.content).toContain("<key>WatchPaths</key>");
    expect(plist.content).toContain(`<string>${testConfig.inboxDir}</string>`);
    expect(existsSync(plist.path)).toBe(false);
  });
});
