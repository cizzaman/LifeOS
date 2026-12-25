import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import {
  VOICE_INBOX_DIR,
  atomicWriteFile,
  detectModeFromFilename,
  ensureDirectories,
  isSupportedAudioFile,
  redactSecrets,
  sha256File,
  slugify,
  type ProcessedRecord,
  type ResolvedMode,
  type StateLedger,
  type TranscriptionResult,
  type TranscriptionSegment,
  type VoiceInboxConfig,
  type VoiceMode,
} from "./config.ts";
import {
  defaultTranscriber,
  runCommandDefault,
  type CommandRunner,
  type Transcriber,
} from "./transcribe.ts";

export interface ClaudeInvokeRequest {
  stage: "classify" | "note" | "blog-plan" | "blog-draft";
  systemPrompt: string;
  userPrompt: string;
}

export type ClaudeRunner = (
  request: ClaudeInvokeRequest,
  config: VoiceInboxConfig
) => Promise<string>;

export interface NotificationPayload {
  title: string;
  message: string;
  outputs: string[];
  mode: ResolvedMode;
}

export type NotifierFn = (
  payload: NotificationPayload,
  config: VoiceInboxConfig
) => Promise<void>;

export interface ProcessorDeps {
  transcriber?: Transcriber;
  claudeRunner?: ClaudeRunner;
  commandRunner?: CommandRunner;
  notifier?: NotifierFn;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProcessOptions {
  mode?: VoiceMode;
  dryRun?: boolean;
  force?: boolean;
  skipStabilityCheck?: boolean;
}

export interface GeneratedFilePreview {
  path: string;
  content: string;
}

export interface ProcessResult {
  status: "processed" | "dry-run" | "skipped-duplicate" | "skipped-unsupported" | "failed";
  sourcePath: string;
  sha256?: string;
  mode?: ResolvedMode;
  outputs: string[];
  previews?: GeneratedFilePreview[];
  archivePath?: string | null;
  errorPath?: string | null;
  errorReportPath?: string | null;
  error?: string;
  transcription?: TranscriptionResult;
}

interface ClassifyPayload {
  mode: ResolvedMode;
  reason?: string;
  suggestedTitle?: string;
  language?: string;
}

interface TodoItem {
  text: string;
  owner?: string | null;
  due?: string | null;
}

interface NotePayload {
  title: string;
  language?: string;
  tags?: string[];
  summary: string;
  todos?: TodoItem[];
  keyPoints?: string[];
  decisions?: string[];
  cleanedTranscript?: string;
}

interface BlogPlanSection {
  heading: string;
  points: string[];
}

interface BlogPlanPayload {
  title: string;
  coreIdea: string;
  angle: string;
  targetReader?: string;
  language?: string;
  tags?: string[];
  sections: BlogPlanSection[];
}

interface CoverBriefPayload {
  concept: string;
  visualStyle: string;
  composition: string;
  colorPalette: string;
  aspectRatio: string;
  prompt: string;
  negativePrompt?: string;
  altText: string;
}

interface BlogDraftPayload {
  title: string;
  summary: string;
  language?: string;
  tags?: string[];
  articleMarkdown: string;
  cleanedTranscript?: string;
  coverBrief: CoverBriefPayload;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function loadPromptFile(name: string): string {
  const promptPath = join(VOICE_INBOX_DIR, "prompts", name);
  return readFileSync(promptPath, "utf8").trim();
}

export function sanitizeDashes(text: string): string {
  return text
    .replace(/\s+[—–]\s+/g, ": ")
    .replace(/[—–]/g, ", ");
}

export function extractJsonObject<T>(raw: string): T {
  const trimmed = raw.trim();
  const candidates: string[] = [trimmed];

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    candidates.unshift(fenced[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `Klarte ikke a parse JSON fra Claude-svar: ${trimmed.slice(0, 200)}`
  );
}

export class StateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  read(): StateLedger {
    if (!existsSync(this.filePath)) {
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        items: {},
      };
    }

    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as StateLedger;
      return {
        version: 1,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        items: parsed.items && typeof parsed.items === "object" ? parsed.items : {},
      };
    } catch {
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        items: {},
      };
    }
  }

  get(sha256: string): ProcessedRecord | undefined {
    return this.read().items[sha256];
  }

  has(sha256: string): boolean {
    return Boolean(this.get(sha256));
  }

  record(entry: ProcessedRecord): void {
    const ledger = this.read();
    ledger.items[entry.sha256] = entry;
    ledger.updatedAt = new Date().toISOString();
    atomicWriteFile(this.filePath, `${JSON.stringify(ledger, null, 2)}\n`);
  }

  list(): ProcessedRecord[] {
    return Object.values(this.read().items).sort((a, b) =>
      b.processedAt.localeCompare(a.processedAt)
    );
  }
}

export async function waitForFileStability(
  filePath: string,
  options: {
    waitMs: number;
    pollIntervalMs: number;
    maxWaitMs: number;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<boolean> {
  const sleep = options.sleep ?? defaultSleep;
  const waitMs = Math.max(0, options.waitMs);
  const pollMs = Math.max(10, Math.min(options.pollIntervalMs, waitMs || 50));
  const maxWaitMs = Math.max(waitMs + pollMs, options.maxWaitMs);

  const startedAt = Date.now();
  let lastSize = -1;
  let lastMtimeMs = -1;
  let stableSince = 0;

  while (Date.now() - startedAt <= maxWaitMs) {
    if (!existsSync(filePath)) {
      return false;
    }

    const st = statSync(filePath);
    const now = Date.now();

    if (st.size > 0 && st.size === lastSize && st.mtimeMs === lastMtimeMs) {
      if (now - stableSince >= waitMs) {
        return true;
      }
    } else {
      lastSize = st.size;
      lastMtimeMs = st.mtimeMs;
      stableSince = now;
      if (waitMs === 0 && st.size > 0) {
        return true;
      }
    }

    await sleep(pollMs);
  }

  return existsSync(filePath) && statSync(filePath).size > 0;
}

export async function runClaudeDefault(
  request: ClaudeInvokeRequest,
  config: VoiceInboxConfig,
  commandRunner: CommandRunner = runCommandDefault
): Promise<string> {
  const args = [
    config.claude.binary,
    "-p",
    "--system-prompt",
    request.systemPrompt,
    "--output-format",
    "text",
  ];

  if (config.claude.model.trim()) {
    args.push("--model", config.claude.model.trim());
  }

  const res = await commandRunner(args, {
    stdin: request.userPrompt,
    timeoutMs: config.claude.timeoutMs,
  });

  if (res.exitCode !== 0) {
    throw new Error(
      `claude -p feilet i steg ${request.stage} (kode ${res.exitCode}): ${redactSecrets(
        res.stderr.trim() || res.stdout.trim() || "ukjent feil"
      )}`
    );
  }

  const output = res.stdout.trim();
  if (!output) {
    throw new Error(`claude -p returnerte tomt svar i steg ${request.stage}`);
  }
  return output;
}

function formatDateIso(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatSegmentTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function yamlQuote(value: string): string {
  const cleaned = value.replace(/\r?\n/g, " ").trim();
  if (/^[a-zA-Z0-9._/@:-]+$/.test(cleaned) && !["true", "false", "null"].includes(cleaned.toLowerCase())) {
    return cleaned;
  }
  return JSON.stringify(cleaned);
}

function formatYamlFrontmatter(fields: Record<string, unknown>): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      lines.push(`${key}:`);
      for (const item of value) {
        lines.push(`  - ${yamlQuote(String(item))}`);
      }
    } else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${key}: ${value}`);
    } else {
      lines.push(`${key}: ${yamlQuote(String(value))}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function resolveUniqueFilePath(dir: string, stem: string, ext: string): string {
  let candidate = join(dir, `${stem}${ext}`);
  let counter = 2;
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem}-${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

function resolveUniqueDirPath(parentDir: string, name: string): string {
  let candidate = join(parentDir, name);
  let counter = 2;
  while (existsSync(candidate)) {
    candidate = join(parentDir, `${name}-${counter}`);
    counter += 1;
  }
  return candidate;
}

function moveFileSafe(sourcePath: string, targetDir: string): string {
  mkdirSync(targetDir, { recursive: true });
  const ext = extname(sourcePath);
  const stem = basename(sourcePath, ext);
  const destination = resolveUniqueFilePath(targetDir, stem, ext);

  try {
    renameSync(sourcePath, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      copyFileSync(sourcePath, destination);
      unlinkSync(sourcePath);
    } else {
      throw error;
    }
  }

  return destination;
}

function renderSegmentsMarkdown(segments: TranscriptionSegment[]): string {
  if (!segments.length) return "";
  return segments
    .map(
      (seg) =>
        `- \`[${formatSegmentTimestamp(seg.start)} -> ${formatSegmentTimestamp(seg.end)}]\` ${seg.text}`
    )
    .join("\n");
}

function renderNoteMarkdown(params: {
  payload: NotePayload;
  mode: "note" | "todo";
  dateIso: string;
  recordedAtIso: string;
  sourceFilename: string;
  sha256: string;
  transcription: TranscriptionResult;
}): string {
  const title = sanitizeDashes(params.payload.title || "Taleopptak");
  const language = params.payload.language || params.transcription.language || "no";
  const tags = Array.from(
    new Set(["taleopptak", params.mode, ...(params.payload.tags ?? [])])
  ).map((t) => slugify(t, 32));

  const frontmatter = formatYamlFrontmatter({
    title,
    type: params.mode === "todo" ? "voice-todo" : "voice-note",
    date: params.dateIso,
    recorded_at: params.recordedAtIso,
    language,
    duration: formatDuration(params.transcription.durationSeconds),
    duration_seconds: Math.round(params.transcription.durationSeconds),
    tags,
    source_audio: params.sourceFilename,
    audio_sha256: params.sha256,
    whisper_model: params.transcription.model,
    whisper_backend: params.transcription.backend,
  });

  const sections: string[] = [
    frontmatter,
    "",
    `# ${title}`,
    "",
    `Dato: ${params.dateIso} | Sprak: ${language} | Lengde: ${formatDuration(
      params.transcription.durationSeconds
    )} | Kilde: \`${params.sourceFilename}\``,
    "",
    "## Sammendrag",
    "",
    sanitizeDashes(params.payload.summary || params.transcription.text.slice(0, 280)),
  ];

  const todos = params.payload.todos ?? [];
  if (todos.length > 0 || params.mode === "todo") {
    sections.push("", "## Gjoremal", "");
    if (todos.length === 0) {
      sections.push("- Ingen konkrete gjoremal registrert.");
    } else {
      for (const todo of todos) {
        const meta: string[] = [];
        if (todo.owner) meta.push(`ansvarlig: ${todo.owner}`);
        if (todo.due) meta.push(`frist: ${todo.due}`);
        const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
        sections.push(`- [ ] ${sanitizeDashes(todo.text)}${suffix}`);
      }
    }
  }

  const keyPoints = params.payload.keyPoints ?? [];
  if (keyPoints.length > 0) {
    sections.push("", "## Nokkelpunkter", "");
    for (const point of keyPoints) {
      sections.push(`- ${sanitizeDashes(point)}`);
    }
  }

  const decisions = params.payload.decisions ?? [];
  if (decisions.length > 0) {
    sections.push("", "## Beslutninger", "");
    for (const decision of decisions) {
      sections.push(`- ${sanitizeDashes(decision)}`);
    }
  }

  const cleaned = (
    params.payload.cleanedTranscript || params.transcription.text
  ).trim();

  sections.push("", "## Renset transkripsjon", "", sanitizeDashes(cleaned), "");

  return sections.join("\n");
}

function renderBlogPackage(params: {
  plan: BlogPlanPayload;
  draft: BlogDraftPayload;
  dateIso: string;
  recordedAtIso: string;
  sourceFilename: string;
  sha256: string;
  transcription: TranscriptionResult;
}): {
  slug: string;
  draftMd: string;
  transcriptMd: string;
  coverBriefMd: string;
} {
  const title = sanitizeDashes(params.draft.title || params.plan.title || "Blogginnlegg");
  const slug = slugify(title);
  const language =
    params.draft.language || params.plan.language || params.transcription.language || "no";
  const tags = Array.from(
    new Set([
      "blogg",
      "taleopptak",
      ...(params.plan.tags ?? []),
      ...(params.draft.tags ?? []),
    ])
  ).map((t) => slugify(t, 32));

  const cover = params.draft.coverBrief;

  const draftFrontmatter = formatYamlFrontmatter({
    title,
    type: "voice-blog-draft",
    status: "draft",
    date: params.dateIso,
    recorded_at: params.recordedAtIso,
    language,
    duration: formatDuration(params.transcription.durationSeconds),
    summary: sanitizeDashes(params.draft.summary || params.plan.coreIdea),
    core_idea: sanitizeDashes(params.plan.coreIdea),
    angle: sanitizeDashes(params.plan.angle),
    tags,
    cover_brief: "cover-brief.md",
    cover_prompt: cover.prompt,
    cover_aspect_ratio: cover.aspectRatio || "16:9",
    transcript: "transcript.md",
    source_audio: params.sourceFilename,
    audio_sha256: params.sha256,
    whisper_model: params.transcription.model,
    whisper_backend: params.transcription.backend,
  });

  const draftMd = [
    draftFrontmatter,
    "",
    `# ${title}`,
    "",
    sanitizeDashes(params.draft.summary || ""),
    "",
    sanitizeDashes(params.draft.articleMarkdown.trim()),
    "",
  ].join("\n");

  const transcriptFrontmatter = formatYamlFrontmatter({
    title: `${title} (transkripsjon)`,
    type: "voice-transcript",
    date: params.dateIso,
    recorded_at: params.recordedAtIso,
    language,
    duration: formatDuration(params.transcription.durationSeconds),
    source_audio: params.sourceFilename,
    audio_sha256: params.sha256,
    whisper_model: params.transcription.model,
    whisper_backend: params.transcription.backend,
  });

  const segmentsBlock = renderSegmentsMarkdown(params.transcription.segments);
  const transcriptParts = [
    transcriptFrontmatter,
    "",
    `# Transkripsjon: ${title}`,
    "",
    "## Renset tekst",
    "",
    sanitizeDashes(
      (params.draft.cleanedTranscript || params.transcription.text).trim()
    ),
  ];

  if (segmentsBlock) {
    transcriptParts.push("", "## Tidsstemplede segmenter", "", segmentsBlock);
  }
  transcriptParts.push("");
  const transcriptMd = transcriptParts.join("\n");

  const coverFrontmatter = formatYamlFrontmatter({
    title: `Toppbilde-brief: ${title}`,
    type: "voice-blog-cover-brief",
    date: params.dateIso,
    article: "draft.md",
    aspect_ratio: cover.aspectRatio || "16:9",
    suggested_tool: "Nano Banana / Art skill",
  });

  const coverBriefMd = [
    coverFrontmatter,
    "",
    `# Toppbilde-brief: ${title}`,
    "",
    "## Visuelt konsept",
    "",
    sanitizeDashes(cover.concept),
    "",
    "## Stil og stemning",
    "",
    sanitizeDashes(cover.visualStyle),
    "",
    "## Komposisjon",
    "",
    sanitizeDashes(cover.composition),
    "",
    "## Fargepalett og format",
    "",
    `- Palett: ${sanitizeDashes(cover.colorPalette)}`,
    `- Format: ${cover.aspectRatio || "16:9"}`,
    "",
    "## Prompt (klar for bildegenerering)",
    "",
    "```text",
    cover.prompt.trim(),
    "```",
    "",
    "## Negativ prompt",
    "",
    "```text",
    (cover.negativePrompt || "text, watermark, cluttered background").trim(),
    "```",
    "",
    "## Alt-tekst",
    "",
    sanitizeDashes(cover.altText),
    "",
  ].join("\n");

  return { slug, draftMd, transcriptMd, coverBriefMd };
}

function escapeIcsText(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function buildTodoIcs(
  todos: TodoItem[],
  noteTitle: string,
  sourceSha: string,
  now: Date
): string | null {
  const dated = todos.filter(
    (t) => typeof t.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.due.trim())
  );
  if (dated.length === 0) return null;

  const dtstamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//LifeOS//VoiceInbox//NO",
  ];

  dated.forEach((todo, index) => {
    const dueCompact = todo.due!.trim().replace(/-/g, "");
    lines.push(
      "BEGIN:VEVENT",
      `UID:voice-inbox-${sourceSha.slice(0, 12)}-${index}@lifeos.local`,
      `DTSTAMP:${dtstamp}`,
      `DTSTART;VALUE=DATE:${dueCompact}`,
      `SUMMARY:${escapeIcsText(todo.text)}`,
      `DESCRIPTION:${escapeIcsText(`Fra taleopptak: ${noteTitle}`)}`,
      "END:VEVENT"
    );
  });

  lines.push("END:VCALENDAR", "");
  return lines.join("\r\n");
}

export async function sendNotificationDefault(
  payload: NotificationPayload,
  config: VoiceInboxConfig,
  commandRunner: CommandRunner = runCommandDefault
): Promise<void> {
  if (!config.notify.enabled) return;

  if (config.notify.ntfyUrl && config.notify.ntfyTopic) {
    const baseUrl = config.notify.ntfyUrl.replace(/\/+$/, "");
    const url = `${baseUrl}/${encodeURIComponent(config.notify.ntfyTopic)}`;
    const headers: Record<string, string> = {
      Title: payload.title,
      Tags: "microphone",
    };
    if (config.notify.ntfyTokenEnv) {
      const token = process.env[config.notify.ntfyTokenEnv];
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    try {
      await fetch(url, {
        method: "POST",
        headers,
        body: payload.message,
      });
    } catch {
      // Varsling skal aldri stoppe eller feile behandlingen
    }
  }

  if (config.notify.telegramBotTokenEnv && config.notify.telegramChatId) {
    const botToken = process.env[config.notify.telegramBotTokenEnv];
    if (botToken) {
      try {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: config.notify.telegramChatId,
            text: `${payload.title}\n${payload.message}`,
          }),
        });
      } catch {
        // Ignorer nettverksfeil i valgfri varsling
      }
    }
  }

  if (config.notify.emailTo && config.notify.emailCommand) {
    try {
      await commandRunner(
        [config.notify.emailCommand, "-s", payload.title, config.notify.emailTo],
        { stdin: `${payload.message}\n`, timeoutMs: 15_000 }
      );
    } catch {
      // Ignorer feil i valgfri e-postvarsling
    }
  }
}

async function classifyTranscript(
  filename: string,
  transcription: TranscriptionResult,
  config: VoiceInboxConfig,
  claudeRunner: ClaudeRunner
): Promise<ResolvedMode> {
  const systemPrompt = loadPromptFile("classify.md");
  const userPrompt = [
    `Filnavn: ${filename}`,
    `Detektert sprak: ${transcription.language}`,
    `Varighet: ${formatDuration(transcription.durationSeconds)}`,
    "",
    "Transkripsjon:",
    transcription.text,
  ].join("\n");

  try {
    const raw = await claudeRunner(
      { stage: "classify", systemPrompt, userPrompt },
      config
    );
    const parsed = extractJsonObject<ClassifyPayload>(raw);
    if (
      parsed.mode === "note" ||
      parsed.mode === "todo" ||
      parsed.mode === "blog" ||
      parsed.mode === "both"
    ) {
      return parsed.mode;
    }
  } catch {
    // Fallback til note hvis klassifisering feiler
  }
  return "note";
}

async function runNotePipeline(params: {
  filename: string;
  dateIso: string;
  recordedAtIso: string;
  sha256: string;
  mode: "note" | "todo";
  transcription: TranscriptionResult;
  config: VoiceInboxConfig;
  claudeRunner: ClaudeRunner;
}): Promise<{
  slug: string;
  markdown: string;
  payload: NotePayload;
}> {
  const systemPrompt = loadPromptFile("note.md");
  const modeHint =
    params.mode === "todo"
      ? "Fokusmodus: TODO. Prioriter a trekke ut alle konkrete gjoremal, ansvarlige og frister."
      : "Fokusmodus: NOTAT. Lag et klart notat med sammendrag, gjoremal (hvis nevnt), nokkelpunkter og beslutninger.";

  const userPrompt = [
    modeHint,
    `Opptaksdato: ${params.dateIso}`,
    `Filnavn: ${params.filename}`,
    `Detektert sprak: ${params.transcription.language}`,
    `Lengde: ${formatDuration(params.transcription.durationSeconds)}`,
    "",
    "Transkripsjon:",
    params.transcription.text,
  ].join("\n");

  const raw = await params.claudeRunner(
    { stage: "note", systemPrompt, userPrompt },
    params.config
  );

  let payload: NotePayload;
  try {
    payload = extractJsonObject<NotePayload>(raw);
  } catch {
    payload = {
      title: basename(params.filename, extname(params.filename)),
      language: params.transcription.language,
      summary: raw.slice(0, 400),
      cleanedTranscript: params.transcription.text,
    };
  }

  const markdown = renderNoteMarkdown({
    payload,
    mode: params.mode,
    dateIso: params.dateIso,
    recordedAtIso: params.recordedAtIso,
    sourceFilename: params.filename,
    sha256: params.sha256,
    transcription: params.transcription,
  });

  return {
    slug: slugify(payload.title || basename(params.filename, extname(params.filename))),
    markdown,
    payload,
  };
}

async function runBlogPipeline(params: {
  filename: string;
  dateIso: string;
  recordedAtIso: string;
  sha256: string;
  transcription: TranscriptionResult;
  config: VoiceInboxConfig;
  claudeRunner: ClaudeRunner;
}): Promise<{
  slug: string;
  draftMd: string;
  transcriptMd: string;
  coverBriefMd: string;
}> {
  const planSystemPrompt = loadPromptFile("blog-plan.md");
  const planUserPrompt = [
    `Opptaksdato: ${params.dateIso}`,
    `Filnavn: ${params.filename}`,
    `Detektert sprak: ${params.transcription.language}`,
    "",
    "Transkripsjon:",
    params.transcription.text,
  ].join("\n");

  const planRaw = await params.claudeRunner(
    {
      stage: "blog-plan",
      systemPrompt: planSystemPrompt,
      userPrompt: planUserPrompt,
    },
    params.config
  );
  const plan = extractJsonObject<BlogPlanPayload>(planRaw);

  const draftSystemPrompt = loadPromptFile("blog.md");
  const draftUserPrompt = [
    `Opptaksdato: ${params.dateIso}`,
    `Filnavn: ${params.filename}`,
    "",
    "Godkjent disposisjon fra steg 1:",
    JSON.stringify(plan, null, 2),
    "",
    "Original transkripsjon:",
    params.transcription.text,
  ].join("\n");

  const draftRaw = await params.claudeRunner(
    {
      stage: "blog-draft",
      systemPrompt: draftSystemPrompt,
      userPrompt: draftUserPrompt,
    },
    params.config
  );
  const draft = extractJsonObject<BlogDraftPayload>(draftRaw);

  return renderBlogPackage({
    plan,
    draft,
    dateIso: params.dateIso,
    recordedAtIso: params.recordedAtIso,
    sourceFilename: params.filename,
    sha256: params.sha256,
    transcription: params.transcription,
  });
}

export async function processAudioFile(
  filePath: string,
  config: VoiceInboxConfig,
  options: ProcessOptions = {},
  deps: ProcessorDeps = {}
): Promise<ProcessResult> {
  if (!isSupportedAudioFile(filePath)) {
    return {
      status: "skipped-unsupported",
      sourcePath: filePath,
      outputs: [],
    };
  }

  if (!existsSync(filePath)) {
    return {
      status: "failed",
      sourcePath: filePath,
      outputs: [],
      error: `Finner ikke filen: ${filePath}`,
    };
  }

  const nowFn = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const transcriber = deps.transcriber ?? defaultTranscriber;
  const commandRunner = deps.commandRunner ?? runCommandDefault;
  const claudeRunner: ClaudeRunner =
    deps.claudeRunner ??
    ((req, cfg) => runClaudeDefault(req, cfg, commandRunner));
  const notifier: NotifierFn =
    deps.notifier ??
    ((payload, cfg) => sendNotificationDefault(payload, cfg, commandRunner));

  if (!options.dryRun) {
    ensureDirectories(config);
  }

  if (!options.skipStabilityCheck) {
    const stable = await waitForFileStability(filePath, {
      waitMs: config.stability.waitMs,
      pollIntervalMs: config.stability.pollIntervalMs,
      maxWaitMs: config.stability.maxWaitMs,
      sleep,
    });
    if (!stable) {
      return {
        status: "failed",
        sourcePath: filePath,
        outputs: [],
        error: "Filen ble ikke stabil innen tidsgrensen eller forsvant.",
      };
    }
  }

  const sha256 = sha256File(filePath);
  const stateStore = new StateStore(config.stateFile);

  if (!options.force && stateStore.has(sha256)) {
    return {
      status: "skipped-duplicate",
      sourcePath: filePath,
      sha256,
      outputs: [],
    };
  }

  const filename = basename(filePath);
  const now = nowFn();
  const dateIso = formatDateIso(now);
  const recordedAtIso = now.toISOString();
  const maxAttempts = Math.max(1, config.retries.maxAttempts);

  let lastError: Error | null = null;
  let lastStage = "transcribe";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      lastStage = "transcribe";
      const transcription = await transcriber.transcribe(filePath, config);
      if (!transcription.text || transcription.text.trim().length === 0) {
        throw new Error("Transkripsjonen returnerte tom tekst.");
      }

      lastStage = "route";
      const requestedMode = options.mode ?? config.claude.defaultMode;
      const detectedFromName = detectModeFromFilename(filePath);
      const effectiveMode: VoiceMode =
        options.mode && options.mode !== "auto"
          ? options.mode
          : detectedFromName !== "auto"
            ? detectedFromName
            : requestedMode;

      const resolvedMode: ResolvedMode =
        effectiveMode === "auto"
          ? await classifyTranscript(filename, transcription, config, claudeRunner)
          : effectiveMode;

      const previews: GeneratedFilePreview[] = [];
      let noteTitleForNotify = filename;

      if (resolvedMode === "note" || resolvedMode === "todo" || resolvedMode === "both") {
        lastStage = "note";
        const noteMode: "note" | "todo" = resolvedMode === "todo" ? "todo" : "note";
        const noteRes = await runNotePipeline({
          filename,
          dateIso,
          recordedAtIso,
          sha256,
          mode: noteMode,
          transcription,
          config,
          claudeRunner,
        });
        noteTitleForNotify = noteRes.payload.title || noteTitleForNotify;

        const targetPath = options.dryRun
          ? join(config.outputDir, `${dateIso}-${noteRes.slug}.md`)
          : resolveUniqueFilePath(config.outputDir, `${dateIso}-${noteRes.slug}`, ".md");

        previews.push({ path: targetPath, content: noteRes.markdown });

        if (config.hooks.exportTodoIcs && noteRes.payload.todos?.length) {
          const icsContent = buildTodoIcs(
            noteRes.payload.todos,
            noteRes.payload.title || filename,
            sha256,
            now
          );
          if (icsContent) {
            const icsPath = options.dryRun
              ? join(config.hooks.icsDir, `${dateIso}-${noteRes.slug}.ics`)
              : resolveUniqueFilePath(
                  config.hooks.icsDir,
                  `${dateIso}-${noteRes.slug}`,
                  ".ics"
                );
            previews.push({ path: icsPath, content: icsContent });
          }
        }
      }

      if (resolvedMode === "blog" || resolvedMode === "both") {
        lastStage = "blog";
        const blogRes = await runBlogPipeline({
          filename,
          dateIso,
          recordedAtIso,
          sha256,
          transcription,
          config,
          claudeRunner,
        });

        const folderName = `${dateIso}-${blogRes.slug}`;
        const bundleDir = options.dryRun
          ? join(config.blogDir, folderName)
          : resolveUniqueDirPath(config.blogDir, folderName);

        previews.push(
          { path: join(bundleDir, "draft.md"), content: blogRes.draftMd },
          { path: join(bundleDir, "transcript.md"), content: blogRes.transcriptMd },
          { path: join(bundleDir, "cover-brief.md"), content: blogRes.coverBriefMd }
        );
      }

      if (options.dryRun) {
        return {
          status: "dry-run",
          sourcePath: filePath,
          sha256,
          mode: resolvedMode,
          outputs: previews.map((p) => p.path),
          previews,
          transcription,
        };
      }

      lastStage = "write";
      for (const file of previews) {
        atomicWriteFile(file.path, file.content);
      }

      lastStage = "archive";
      const archivePath = moveFileSafe(filePath, config.archiveDir);
      const outputs = previews.map((p) => p.path);

      stateStore.record({
        sha256,
        originalFilename: filename,
        processedAt: recordedAtIso,
        mode: resolvedMode,
        outputs,
        archivePath,
        durationSeconds: transcription.durationSeconds,
        language: transcription.language,
        backend: transcription.backend,
      });

      await notifier(
        {
          title: `Voice Inbox (${resolvedMode}): ${noteTitleForNotify}`,
          message: `Behandlet ${filename} -> ${outputs.join(", ")}`,
          outputs,
          mode: resolvedMode,
        },
        config
      );

      if (config.hooks.postProcessCommand.trim()) {
        try {
          await commandRunner(
            [config.hooks.postProcessCommand.trim(), ...outputs],
            { timeoutMs: 30_000 }
          );
        } catch {
          // Post-hook skal ikke rulle tilbake fullfort behandling
        }
      }

      return {
        status: "processed",
        sourcePath: filePath,
        sha256,
        mode: resolvedMode,
        outputs,
        archivePath,
        transcription,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxAttempts && config.retries.delayMs > 0) {
        await sleep(config.retries.delayMs);
      }
    }
  }

  const sanitizedError = redactSecrets(lastError?.message || "Ukjent feil");

  if (options.dryRun) {
    return {
      status: "failed",
      sourcePath: filePath,
      sha256,
      outputs: [],
      error: sanitizedError,
    };
  }

  let errorPath: string | null = null;
  let errorReportPath: string | null = null;

  try {
    if (existsSync(filePath)) {
      errorPath = moveFileSafe(filePath, config.errorDir);
      errorReportPath = `${errorPath}.error.txt`;
    } else {
      errorReportPath = resolveUniqueFilePath(
        config.errorDir,
        `${filename}.error`,
        ".txt"
      );
    }

    const reportLines = [
      `Tidspunkt: ${nowFn().toISOString()}`,
      `Fil: ${filename}`,
      `SHA-256: ${sha256}`,
      `Fase: ${lastStage}`,
      `Forsok: ${maxAttempts}`,
      `Feil: ${sanitizedError}`,
      "",
    ].join("\n");

    atomicWriteFile(errorReportPath, reportLines);
  } catch {
    // Hvis selv feilflytting feiler, returner hovedfeilen
  }

  return {
    status: "failed",
    sourcePath: filePath,
    sha256,
    outputs: [],
    errorPath,
    errorReportPath,
    error: sanitizedError,
  };
}
