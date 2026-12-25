/**
 * SQLite persistence for Ask conversations, branching messages, source refs,
 * saved prompt templates, feedback, and verified queries (F-081, F-082, F-084, F-085).
 *
 * Stored in `${stateDir}/ai-studio.sqlite` with WAL, foreign_keys=ON,
 * and busy_timeout=5000. Respects LIFEOS_PULSE_STATE_DIR in tests.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolvePulseStateDir } from "./crypto";
import type { AskMode } from "./ai-runtime";

export const MAX_CONVERSATION_CONTEXT_CHARS = 24_000;
export const DEFAULT_RECENT_CONVERSATIONS_LIMIT = 5;
export const DEFAULT_REFS_RETENTION_DAYS = 90;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_TITLE_CHARS = 160;
const MAX_PROMPT_TITLE_CHARS = 120;
const MAX_PROMPT_BODY_CHARS = 4_000;

export interface AiConversationRecord {
  id: string;
  title: string;
  actor: string;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
}

export interface AiMessageRecord {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  usesAi: boolean;
  mode: AskMode | null;
  links: Record<string, unknown> | null;
  refs: unknown[] | null;
  numberCheck: Record<string, unknown> | null;
  createdAt: string;
}

export interface AiConversationDetail extends AiConversationRecord {
  messages: AiMessageRecord[];
  activeBranch: AiMessageRecord[];
  branchLeafIds: string[];
}

export interface AiRefRecord {
  runId: string;
  refIndex: number;
  title: string;
  sourcePath: string | null;
  href: string | null;
  excerpt: string;
  createdAt: string;
}

export interface AiPromptRecord {
  id: string;
  actor: string;
  title: string;
  prompt: string;
  mode: AskMode;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiFeedbackRecord {
  id: number;
  runId: string;
  messageId: string | null;
  vote: "up" | "down";
  signal: string | null;
  note: string | null;
  createdAt: string;
}

export interface VerifiedQueryRecord {
  id: string;
  questionNorm: string;
  answerTemplate: string;
  sourceRoute: string | null;
  verifiedAt: string;
}

export function resolveAiStudioDbPath(stateDir?: string): string {
  return join(resolvePulseStateDir(stateDir), "ai-studio.sqlite");
}

export function openAiStudioDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ai-studio.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      actor TEXT NOT NULL,
      summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_conversations_actor_updated
      ON ai_conversations(actor, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
      parent_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      uses_ai INTEGER NOT NULL DEFAULT 0,
      mode TEXT,
      links_json TEXT,
      refs_json TEXT,
      number_check_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_messages_conv_created
      ON ai_messages(conversation_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_ai_messages_parent
      ON ai_messages(parent_id);

    CREATE TABLE IF NOT EXISTS ai_refs (
      run_id TEXT NOT NULL,
      ref_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      source_path TEXT,
      href TEXT,
      excerpt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, ref_index)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_refs_created ON ai_refs(created_at);

    CREATE TABLE IF NOT EXISTS ai_prompts (
      id TEXT PRIMARY KEY,
      actor TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'fast',
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_prompts_actor
      ON ai_prompts(actor, pinned DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ai_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      message_id TEXT,
      vote TEXT NOT NULL,
      signal TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_feedback_run ON ai_feedback(run_id);

    CREATE TABLE IF NOT EXISTS verified_queries (
      id TEXT PRIMARY KEY,
      question_norm TEXT NOT NULL,
      answer_template TEXT NOT NULL,
      source_route TEXT,
      verified_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_verified_queries_norm
      ON verified_queries(question_norm);
  `);
  return db;
}

function safeParseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function mapConversationRow(row: {
  id: string;
  title: string;
  actor: string;
  summary: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
}): AiConversationRecord {
  const out: AiConversationRecord = {
    id: row.id,
    title: row.title,
    actor: row.actor,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (typeof row.message_count === "number") {
    out.messageCount = row.message_count;
  }
  return out;
}

function mapMessageRow(row: {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: string;
  content: string;
  uses_ai: number;
  mode: string | null;
  links_json: string | null;
  refs_json: string | null;
  number_check_json: string | null;
  created_at: string;
}): AiMessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentId: row.parent_id,
    role: row.role === "assistant" || row.role === "system" ? row.role : "user",
    content: row.content,
    usesAi: row.uses_ai === 1,
    mode: row.mode === "deep" ? "deep" : row.mode === "fast" ? "fast" : null,
    links: safeParseJson<Record<string, unknown>>(row.links_json),
    refs: safeParseJson<unknown[]>(row.refs_json),
    numberCheck: safeParseJson<Record<string, unknown>>(row.number_check_json),
    createdAt: row.created_at,
  };
}

function deriveTitle(raw?: string | null): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Ny samtale";
  return cleaned.length > MAX_TITLE_CHARS ? `${cleaned.slice(0, MAX_TITLE_CHARS - 1)}…` : cleaned;
}

// ── Conversations ────────────────────────────────────────────────────────────

export function createConversation(
  input: { id?: string; actor: string; title?: string },
  stateDir?: string,
): AiConversationRecord {
  const id = input.id?.trim() || randomUUID();
  const title = deriveTitle(input.title);
  const now = new Date().toISOString();
  const db = openAiStudioDb(stateDir);
  try {
    db.query(
      `INSERT INTO ai_conversations (id, title, actor, summary, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    ).run(id, title, input.actor, now, now);
    return { id, title, actor: input.actor, summary: null, createdAt: now, updatedAt: now, messageCount: 0 };
  } finally {
    db.close();
  }
}

export function listRecentConversations(
  actor: string,
  opts?: { limit?: number; search?: string | null },
  stateDir?: string,
): AiConversationRecord[] {
  const limit = Math.min(50, Math.max(1, Math.floor(opts?.limit ?? DEFAULT_RECENT_CONVERSATIONS_LIMIT)));
  const search = (opts?.search ?? "").trim();

  const db = openAiStudioDb(stateDir);
  try {
    if (!search) {
      const rows = db
        .query(
          `SELECT c.id, c.title, c.actor, c.summary, c.created_at, c.updated_at,
                  (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count
           FROM ai_conversations c
           WHERE c.actor = ?
           ORDER BY c.updated_at DESC, c.rowid DESC
           LIMIT ?`,
        )
        .all(actor, limit) as Array<{
        id: string;
        title: string;
        actor: string;
        summary: string | null;
        created_at: string;
        updated_at: string;
        message_count: number;
      }>;
      return rows.map(mapConversationRow);
    }

    // Search actor's own conversation titles and user questions (case-insensitive, preserves æ/ø/å)
    const lowered = search.toLocaleLowerCase("nb-NO");
    const convRows = db
      .query(
        `SELECT c.id, c.title, c.actor, c.summary, c.created_at, c.updated_at,
                (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count
         FROM ai_conversations c
         WHERE c.actor = ?
         ORDER BY c.updated_at DESC, c.rowid DESC
         LIMIT 200`,
      )
      .all(actor) as Array<{
      id: string;
      title: string;
      actor: string;
      summary: string | null;
      created_at: string;
      updated_at: string;
      message_count: number;
    }>;

    const userMsgsStmt = db.query(
      `SELECT content FROM ai_messages WHERE conversation_id = ? AND role = 'user'`,
    );

    const matched: AiConversationRecord[] = [];
    for (const row of convRows) {
      let hit = row.title.toLocaleLowerCase("nb-NO").includes(lowered);
      if (!hit) {
        const msgs = userMsgsStmt.all(row.id) as Array<{ content: string }>;
        hit = msgs.some((m) => m.content.toLocaleLowerCase("nb-NO").includes(lowered));
      }
      if (hit) {
        matched.push(mapConversationRow(row));
        if (matched.length >= limit) break;
      }
    }
    return matched;
  } finally {
    db.close();
  }
}

export function resolveBranchPath(
  messages: readonly AiMessageRecord[],
  leafId?: string | null,
): AiMessageRecord[] {
  if (messages.length === 0) return [];
  const byId = new Map<string, AiMessageRecord>();
  for (const m of messages) byId.set(m.id, m);

  const start = leafId && byId.has(leafId) ? byId.get(leafId)! : messages[messages.length - 1]!;
  const path: AiMessageRecord[] = [];
  const visited = new Set<string>();
  let cursor: AiMessageRecord | undefined = start;

  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    path.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  path.reverse();
  return path;
}

export function findBranchLeaves(messages: readonly AiMessageRecord[]): string[] {
  if (messages.length === 0) return [];
  const parentIds = new Set<string>();
  for (const m of messages) {
    if (m.parentId) parentIds.add(m.parentId);
  }
  return messages.filter((m) => !parentIds.has(m.id)).map((m) => m.id);
}

export function getConversation(
  id: string,
  actor: string,
  opts?: { branchLeafId?: string | null },
  stateDir?: string,
): AiConversationDetail | null {
  const db = openAiStudioDb(stateDir);
  try {
    const convRow = db
      .query(
        `SELECT id, title, actor, summary, created_at, updated_at
         FROM ai_conversations
         WHERE id = ? AND actor = ?`,
      )
      .get(id, actor) as {
      id: string;
      title: string;
      actor: string;
      summary: string | null;
      created_at: string;
      updated_at: string;
    } | null;

    if (!convRow) return null;

    const msgRows = db
      .query(
        `SELECT id, conversation_id, parent_id, role, content, uses_ai, mode,
                links_json, refs_json, number_check_json, created_at
         FROM ai_messages
         WHERE conversation_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(id) as Array<{
      id: string;
      conversation_id: string;
      parent_id: string | null;
      role: string;
      content: string;
      uses_ai: number;
      mode: string | null;
      links_json: string | null;
      refs_json: string | null;
      number_check_json: string | null;
      created_at: string;
    }>;

    const messages = msgRows.map(mapMessageRow);
    const activeBranch = resolveBranchPath(messages, opts?.branchLeafId);
    const branchLeafIds = findBranchLeaves(messages);

    return {
      ...mapConversationRow({ ...convRow, message_count: messages.length }),
      messages,
      activeBranch,
      branchLeafIds,
    };
  } finally {
    db.close();
  }
}

export function renameConversation(
  id: string,
  actor: string,
  newTitle: string,
  stateDir?: string,
): AiConversationRecord | null {
  const cleaned = deriveTitle(newTitle);
  const now = new Date().toISOString();
  const db = openAiStudioDb(stateDir);
  try {
    const res = db
      .query(
        `UPDATE ai_conversations
         SET title = ?, updated_at = ?
         WHERE id = ? AND actor = ?`,
      )
      .run(cleaned, now, id, actor);
    if (res.changes === 0) return null;

    const row = db
      .query(
        `SELECT id, title, actor, summary, created_at, updated_at
         FROM ai_conversations
         WHERE id = ? AND actor = ?`,
      )
      .get(id, actor) as {
      id: string;
      title: string;
      actor: string;
      summary: string | null;
      created_at: string;
      updated_at: string;
    } | null;
    return row ? mapConversationRow(row) : null;
  } finally {
    db.close();
  }
}

export function deleteConversation(
  id: string,
  actor: string,
  stateDir?: string,
): boolean {
  const db = openAiStudioDb(stateDir);
  try {
    const res = db
      .query(`DELETE FROM ai_conversations WHERE id = ? AND actor = ?`)
      .run(id, actor);
    return Number(res.changes) > 0;
  } finally {
    db.close();
  }
}

// ── Messages, Branching, and Auto-Compression ────────────────────────────────

function summarizeMessagesDeterministically(
  existingSummary: string | null,
  olderMessages: readonly AiMessageRecord[],
): string {
  const lines: string[] = [];
  if (existingSummary && existingSummary.trim()) {
    lines.push(existingSummary.trim());
  }
  for (const msg of olderMessages) {
    const prefix = msg.role === "user" ? "Spørsmål" : msg.role === "assistant" ? "Svar" : "System";
    const compact = msg.content.replace(/\s+/g, " ").trim().slice(0, 220);
    if (compact) {
      lines.push(`- ${prefix}: ${compact}`);
    }
  }
  const joined = lines.join("\n");
  if (joined.length <= MAX_SUMMARY_CHARS) return joined;
  return `…${joined.slice(-(MAX_SUMMARY_CHARS - 1))}`;
}

export interface AddMessageInput {
  id?: string;
  conversationId: string;
  actor: string;
  parentId?: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  usesAi?: boolean;
  mode?: AskMode | null;
  links?: Record<string, unknown> | null;
  refs?: unknown[] | null;
  numberCheck?: Record<string, unknown> | null;
  maxContextChars?: number;
}

export function addMessage(
  input: AddMessageInput,
  stateDir?: string,
): { message: AiMessageRecord; compressed: boolean; summary: string | null } {
  const id = input.id?.trim() || randomUUID();
  const now = new Date().toISOString();
  const maxContextChars = input.maxContextChars ?? MAX_CONVERSATION_CONTEXT_CHARS;

  const db = openAiStudioDb(stateDir);
  try {
    const conv = db
      .query(`SELECT id, summary FROM ai_conversations WHERE id = ? AND actor = ?`)
      .get(input.conversationId, input.actor) as { id: string; summary: string | null } | null;
    if (!conv) {
      throw new Error(`Conversation '${input.conversationId}' not found for actor`);
    }

    let parentId: string | null = input.parentId ?? null;
    if (parentId !== null) {
      const parentExists = db
        .query(`SELECT id FROM ai_messages WHERE id = ? AND conversation_id = ?`)
        .get(parentId, input.conversationId);
      if (!parentExists) {
        throw new Error(`Parent message '${parentId}' does not belong to conversation`);
      }
    } else {
      // Attach to latest message in the conversation by default
      const latest = db
        .query(
          `SELECT id FROM ai_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(input.conversationId) as { id: string } | null;
      parentId = latest?.id ?? null;
    }

    const linksJson = input.links ? JSON.stringify(input.links) : null;
    const refsJson = input.refs ? JSON.stringify(input.refs) : null;
    const numberCheckJson = input.numberCheck ? JSON.stringify(input.numberCheck) : null;

    db.query(
      `INSERT INTO ai_messages
         (id, conversation_id, parent_id, role, content, uses_ai, mode, links_json, refs_json, number_check_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.conversationId,
      parentId,
      input.role,
      input.content,
      input.usesAi ? 1 : 0,
      input.mode ?? null,
      linksJson,
      refsJson,
      numberCheckJson,
      now,
    );

    db.query(`UPDATE ai_conversations SET updated_at = ? WHERE id = ?`).run(
      now,
      input.conversationId,
    );

    const allRows = db
      .query(
        `SELECT id, conversation_id, parent_id, role, content, uses_ai, mode,
                links_json, refs_json, number_check_json, created_at
         FROM ai_messages
         WHERE conversation_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(input.conversationId) as Array<{
      id: string;
      conversation_id: string;
      parent_id: string | null;
      role: string;
      content: string;
      uses_ai: number;
      mode: string | null;
      links_json: string | null;
      refs_json: string | null;
      number_check_json: string | null;
      created_at: string;
    }>;

    const allMessages = allRows.map(mapMessageRow);
    const branch = resolveBranchPath(allMessages, id);
    const totalChars = branch.reduce((acc, m) => acc + m.content.length, 0);

    let compressed = false;
    let summary = conv.summary;

    if (totalChars > maxContextChars && branch.length > 2) {
      // Keep the newest messages within half the budget, compress older ones into summary
      const targetRecentBudget = Math.floor(maxContextChars * 0.5);
      let keptChars = 0;
      let splitIdx = branch.length;
      for (let i = branch.length - 1; i >= 0; i--) {
        const len = branch[i]!.content.length;
        if (keptChars + len > targetRecentBudget && splitIdx < branch.length - 1) {
          break;
        }
        keptChars += len;
        splitIdx = i;
      }

      if (splitIdx > 0) {
        const older = branch.slice(0, splitIdx);
        summary = summarizeMessagesDeterministically(conv.summary, older);
        db.query(`UPDATE ai_conversations SET summary = ?, updated_at = ? WHERE id = ?`).run(
          summary,
          now,
          input.conversationId,
        );
        compressed = true;
      }
    }

    const message = allMessages.find((m) => m.id === id)!;
    return { message, compressed, summary };
  } finally {
    db.close();
  }
}

export function buildModelHistory(
  conversationId: string,
  actor: string,
  opts?: { leafId?: string | null; maxChars?: number },
  stateDir?: string,
): {
  summary: string | null;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  compressed: boolean;
} {
  const detail = getConversation(conversationId, actor, { branchLeafId: opts?.leafId }, stateDir);
  if (!detail) {
    return { summary: null, messages: [], compressed: false };
  }

  const maxChars = opts?.maxChars ?? MAX_CONVERSATION_CONTEXT_CHARS;
  const branch = detail.activeBranch.filter(
    (m): m is AiMessageRecord & { role: "user" | "assistant" } =>
      m.role === "user" || m.role === "assistant",
  );

  const summaryOverhead = detail.summary ? detail.summary.length + 64 : 0;
  const budget = Math.max(1_000, maxChars - summaryOverhead);

  const selected: Array<{ role: "user" | "assistant"; content: string }> = [];
  let used = 0;
  let truncated = false;

  for (let i = branch.length - 1; i >= 0; i--) {
    const m = branch[i]!;
    if (used + m.content.length > budget && selected.length > 0) {
      truncated = true;
      break;
    }
    selected.push({ role: m.role, content: m.content });
    used += m.content.length;
  }

  selected.reverse();
  return {
    summary: detail.summary,
    messages: selected,
    compressed: Boolean(detail.summary) || truncated,
  };
}

// ── Source Evidence Refs (ai_refs, 90d retention) ────────────────────────────

export function saveRunRefs(
  runId: string,
  refs: Array<{
    refIndex: number;
    title: string;
    sourcePath?: string | null;
    href?: string | null;
    excerpt: string;
  }>,
  stateDir?: string,
): void {
  if (refs.length === 0) return;
  const now = new Date().toISOString();
  const db = openAiStudioDb(stateDir);
  try {
    const stmt = db.query(
      `INSERT OR REPLACE INTO ai_refs (run_id, ref_index, title, source_path, href, excerpt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = db.transaction(() => {
      for (const r of refs) {
        stmt.run(
          runId,
          r.refIndex,
          r.title.slice(0, 300),
          r.sourcePath ?? null,
          r.href ?? null,
          r.excerpt.slice(0, 4_000),
          now,
        );
      }
    });
    tx();
  } finally {
    db.close();
  }
}

export function getRunRef(
  runId: string,
  refIndex: number,
  stateDir?: string,
): AiRefRecord | null {
  const db = openAiStudioDb(stateDir);
  try {
    const row = db
      .query(
        `SELECT run_id, ref_index, title, source_path, href, excerpt, created_at
         FROM ai_refs
         WHERE run_id = ? AND ref_index = ?`,
      )
      .get(runId, refIndex) as {
      run_id: string;
      ref_index: number;
      title: string;
      source_path: string | null;
      href: string | null;
      excerpt: string;
      created_at: string;
    } | null;
    if (!row) return null;
    return {
      runId: row.run_id,
      refIndex: row.ref_index,
      title: row.title,
      sourcePath: row.source_path,
      href: row.href,
      excerpt: row.excerpt,
      createdAt: row.created_at,
    };
  } finally {
    db.close();
  }
}

export function listRunRefs(runId: string, stateDir?: string): AiRefRecord[] {
  const db = openAiStudioDb(stateDir);
  try {
    const rows = db
      .query(
        `SELECT run_id, ref_index, title, source_path, href, excerpt, created_at
         FROM ai_refs
         WHERE run_id = ?
         ORDER BY ref_index ASC`,
      )
      .all(runId) as Array<{
      run_id: string;
      ref_index: number;
      title: string;
      source_path: string | null;
      href: string | null;
      excerpt: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      runId: row.run_id,
      refIndex: row.ref_index,
      title: row.title,
      sourcePath: row.source_path,
      href: row.href,
      excerpt: row.excerpt,
      createdAt: row.created_at,
    }));
  } finally {
    db.close();
  }
}

export function pruneOldRefs(
  retentionDays = DEFAULT_REFS_RETENTION_DAYS,
  stateDir?: string,
  nowMs = Date.now(),
): number {
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoff = new Date(nowMs - days * 86_400_000).toISOString();
  const db = openAiStudioDb(stateDir);
  try {
    const res = db.query(`DELETE FROM ai_refs WHERE created_at < ?`).run(cutoff);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

// ── Saved Prompt Templates (ai_prompts, F-085) ───────────────────────────────

function mapPromptRow(row: {
  id: string;
  actor: string;
  title: string;
  prompt: string;
  mode: string;
  pinned: number;
  created_at: string;
  updated_at: string;
}): AiPromptRecord {
  return {
    id: row.id,
    actor: row.actor,
    title: row.title,
    prompt: row.prompt,
    mode: row.mode === "deep" ? "deep" : "fast",
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listPrompts(actor: string, stateDir?: string): AiPromptRecord[] {
  const db = openAiStudioDb(stateDir);
  try {
    const rows = db
      .query(
        `SELECT id, actor, title, prompt, mode, pinned, created_at, updated_at
         FROM ai_prompts
         WHERE actor = ?
         ORDER BY pinned DESC, updated_at DESC`,
      )
      .all(actor) as Array<{
      id: string;
      actor: string;
      title: string;
      prompt: string;
      mode: string;
      pinned: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map(mapPromptRow);
  } finally {
    db.close();
  }
}

export function createPrompt(
  input: {
    id?: string;
    actor: string;
    title: string;
    prompt: string;
    mode?: AskMode;
    pinned?: boolean;
  },
  stateDir?: string,
): AiPromptRecord {
  const title = input.title.trim().slice(0, MAX_PROMPT_TITLE_CHARS);
  const prompt = input.prompt.trim().slice(0, MAX_PROMPT_BODY_CHARS);
  if (!title) throw new Error("Prompt title must not be empty");
  if (!prompt) throw new Error("Prompt text must not be empty");

  const id = input.id?.trim() || randomUUID();
  const mode: AskMode = input.mode === "deep" ? "deep" : "fast";
  const pinned = input.pinned ? 1 : 0;
  const now = new Date().toISOString();

  const db = openAiStudioDb(stateDir);
  try {
    db.query(
      `INSERT INTO ai_prompts (id, actor, title, prompt, mode, pinned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.actor, title, prompt, mode, pinned, now, now);
    return {
      id,
      actor: input.actor,
      title,
      prompt,
      mode,
      pinned: pinned === 1,
      createdAt: now,
      updatedAt: now,
    };
  } finally {
    db.close();
  }
}

export function updatePrompt(
  id: string,
  actor: string,
  patch: { title?: string; prompt?: string; mode?: AskMode; pinned?: boolean },
  stateDir?: string,
): AiPromptRecord | null {
  const db = openAiStudioDb(stateDir);
  try {
    const existing = db
      .query(
        `SELECT id, actor, title, prompt, mode, pinned, created_at, updated_at
         FROM ai_prompts
         WHERE id = ? AND actor = ?`,
      )
      .get(id, actor) as {
      id: string;
      actor: string;
      title: string;
      prompt: string;
      mode: string;
      pinned: number;
      created_at: string;
      updated_at: string;
    } | null;

    if (!existing) return null;

    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim().slice(0, MAX_PROMPT_TITLE_CHARS)
        : existing.title;
    const nextPrompt =
      patch.prompt !== undefined
        ? patch.prompt.trim().slice(0, MAX_PROMPT_BODY_CHARS)
        : existing.prompt;
    if (!nextTitle) throw new Error("Prompt title must not be empty");
    if (!nextPrompt) throw new Error("Prompt text must not be empty");

    const nextMode: AskMode =
      patch.mode !== undefined
        ? patch.mode === "deep"
          ? "deep"
          : "fast"
        : existing.mode === "deep"
          ? "deep"
          : "fast";
    const nextPinned =
      patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
    const now = new Date().toISOString();

    db.query(
      `UPDATE ai_prompts
       SET title = ?, prompt = ?, mode = ?, pinned = ?, updated_at = ?
       WHERE id = ? AND actor = ?`,
    ).run(nextTitle, nextPrompt, nextMode, nextPinned, now, id, actor);

    return {
      id,
      actor,
      title: nextTitle,
      prompt: nextPrompt,
      mode: nextMode,
      pinned: nextPinned === 1,
      createdAt: existing.created_at,
      updatedAt: now,
    };
  } finally {
    db.close();
  }
}

export function deletePrompt(
  id: string,
  actor: string,
  stateDir?: string,
): boolean {
  const db = openAiStudioDb(stateDir);
  try {
    const res = db
      .query(`DELETE FROM ai_prompts WHERE id = ? AND actor = ?`)
      .run(id, actor);
    return Number(res.changes) > 0;
  } finally {
    db.close();
  }
}

// ── Feedback (ai_feedback, F-084) ────────────────────────────────────────────

export function recordFeedback(
  input: {
    runId: string;
    messageId?: string | null;
    vote: "up" | "down";
    signal?: string | null;
    note?: string | null;
  },
  stateDir?: string,
): AiFeedbackRecord {
  const now = new Date().toISOString();
  const signal = input.signal?.trim().slice(0, 80) || null;
  const note = input.note?.trim().slice(0, 1_000) || null;
  const db = openAiStudioDb(stateDir);
  try {
    const res = db
      .query(
        `INSERT INTO ai_feedback (run_id, message_id, vote, signal, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.runId, input.messageId ?? null, input.vote, signal, note, now);
    return {
      id: Number(res.lastInsertRowid),
      runId: input.runId,
      messageId: input.messageId ?? null,
      vote: input.vote,
      signal,
      note,
      createdAt: now,
    };
  } finally {
    db.close();
  }
}

export function listFeedback(
  runId?: string,
  stateDir?: string,
): AiFeedbackRecord[] {
  const db = openAiStudioDb(stateDir);
  try {
    const rows = (
      runId
        ? db
            .query(
              `SELECT id, run_id, message_id, vote, signal, note, created_at
               FROM ai_feedback
               WHERE run_id = ?
               ORDER BY id DESC`,
            )
            .all(runId)
        : db
            .query(
              `SELECT id, run_id, message_id, vote, signal, note, created_at
               FROM ai_feedback
               ORDER BY id DESC
               LIMIT 100`,
            )
            .all()
    ) as Array<{
      id: number;
      run_id: string;
      message_id: string | null;
      vote: string;
      signal: string | null;
      note: string | null;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      messageId: row.message_id,
      vote: row.vote === "down" ? "down" : "up",
      signal: row.signal,
      note: row.note,
      createdAt: row.created_at,
    }));
  } finally {
    db.close();
  }
}

// ── Verified Queries (verified_queries, F-084) ───────────────────────────────

export function normalizeQuestion(question: string): string {
  return question
    .toLocaleLowerCase("nb-NO")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function upsertVerifiedQuery(
  input: {
    id?: string;
    question: string;
    answerTemplate: string;
    sourceRoute?: string | null;
  },
  stateDir?: string,
): VerifiedQueryRecord {
  const questionNorm = normalizeQuestion(input.question);
  if (!questionNorm) throw new Error("Verified query question must not be empty");
  const id = input.id?.trim() || randomUUID();
  const verifiedAt = new Date().toISOString();

  const db = openAiStudioDb(stateDir);
  try {
    const existing = db
      .query(`SELECT id FROM verified_queries WHERE question_norm = ?`)
      .get(questionNorm) as { id: string } | null;

    if (existing) {
      db.query(
        `UPDATE verified_queries
         SET answer_template = ?, source_route = ?, verified_at = ?
         WHERE id = ?`,
      ).run(input.answerTemplate, input.sourceRoute ?? null, verifiedAt, existing.id);
      return {
        id: existing.id,
        questionNorm,
        answerTemplate: input.answerTemplate,
        sourceRoute: input.sourceRoute ?? null,
        verifiedAt,
      };
    }

    db.query(
      `INSERT INTO verified_queries (id, question_norm, answer_template, source_route, verified_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(id, questionNorm, input.answerTemplate, input.sourceRoute ?? null, verifiedAt);
    return {
      id,
      questionNorm,
      answerTemplate: input.answerTemplate,
      sourceRoute: input.sourceRoute ?? null,
      verifiedAt,
    };
  } finally {
    db.close();
  }
}

export function findVerifiedQuery(
  question: string,
  stateDir?: string,
): VerifiedQueryRecord | null {
  const norm = normalizeQuestion(question);
  if (!norm) return null;
  const db = openAiStudioDb(stateDir);
  try {
    const row = db
      .query(
        `SELECT id, question_norm, answer_template, source_route, verified_at
         FROM verified_queries
         WHERE question_norm = ?`,
      )
      .get(norm) as {
      id: string;
      question_norm: string;
      answer_template: string;
      source_route: string | null;
      verified_at: string;
    } | null;
    if (!row) return null;
    return {
      id: row.id,
      questionNorm: row.question_norm,
      answerTemplate: row.answer_template,
      sourceRoute: row.source_route,
      verifiedAt: row.verified_at,
    };
  } finally {
    db.close();
  }
}

export function listVerifiedQueries(stateDir?: string): VerifiedQueryRecord[] {
  const db = openAiStudioDb(stateDir);
  try {
    const rows = db
      .query(
        `SELECT id, question_norm, answer_template, source_route, verified_at
         FROM verified_queries
         ORDER BY verified_at DESC`,
      )
      .all() as Array<{
      id: string;
      question_norm: string;
      answer_template: string;
      source_route: string | null;
      verified_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      questionNorm: row.question_norm,
      answerTemplate: row.answer_template,
      sourceRoute: row.source_route,
      verifiedAt: row.verified_at,
    }));
  } finally {
    db.close();
  }
}
