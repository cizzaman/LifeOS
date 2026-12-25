#!/usr/bin/env bun
/**
 * Wishes.ts — AXI-friendly terminal CLI for LifeOS Change Wishes (Endringsønsker) (`F-097`).
 *
 * Talks to local Pulse HTTP API (`PULSE_BASE`, default `http://127.0.0.1:31337`).
 *
 * Security invariants:
 *   - Strips C0/C1 control chars and Unicode bidi overrides before all terminal output.
 *   - `vedlegg --save <dir>` creates `<dir>` with `0700` permissions, sanitizes filenames,
 *     and verifies SHA-256 of downloaded bytes against server metadata BEFORE writing.
 *   - `report --outcome done --commit <sha>` verifies `git merge-base --is-ancestor <sha> HEAD`
 *     before reporting (overridable with `--skip-git-check` for isolated tests).
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/Wishes.ts --help
 */

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const DEFAULT_PULSE_BASE = "http://127.0.0.1:31337";

// C0/C1 control characters (except \n and \t) + Unicode directional/bidi overrides
const TERMINAL_UNSAFE_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface CliDeps {
  pulseBase?: string;
  fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  gitAncestorCheck?: (sha: string) => boolean;
  io?: CliIo;
}

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function stripTerminalUnsafe(text: string): string {
  if (!text) return "";
  return text.replace(TERMINAL_UNSAFE_RE, "");
}

export function sanitizeSaveFilename(rawName: string, attachmentId: number): string {
  const leaf = basename(rawName || "").replace(TERMINAL_UNSAFE_RE, "");
  const clean = leaf
    .replace(/[/\\<>:"|?*]+/g, "-")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 160);
  return clean || `attachment-${attachmentId}.bin`;
}

export function verifyGitAncestor(sha: string, cwd = process.cwd()): boolean {
  const cleanSha = sha.trim();
  if (!COMMIT_SHA_RE.test(cleanSha)) return false;
  try {
    const proc = Bun.spawnSync(["git", "merge-base", "--is-ancestor", cleanSha, "HEAD"], {
      cwd,
      stdout: "ignore",
      stderr: "ignore",
    });
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

export function saveVerifiedAttachment(
  targetDir: string,
  filename: string,
  attachmentId: number,
  expectedSha256: string,
  bytes: Uint8Array,
): { path: string; sha256: string; bytes: number } {
  const actualSha = createHash("sha256").update(bytes).digest("hex").toLowerCase();
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (actualSha !== normalizedExpected) {
    throw new Error(
      `SHA-256 verification failed for attachment #${attachmentId}: expected ${normalizedExpected}, got ${actualSha}`,
    );
  }

  const resolvedDir = resolve(targetDir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  chmodSync(resolvedDir, 0o700);

  const safeLeaf = `${attachmentId}-${sanitizeSaveFilename(filename, attachmentId)}`;
  const destPath = join(resolvedDir, safeLeaf);
  writeFileSync(destPath, bytes, { mode: 0o600 });
  chmodSync(destPath, 0o600);

  return {
    path: destPath,
    sha256: actualSha,
    bytes: bytes.byteLength,
  };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  const booleanFlags = new Set(["json", "help", "h", "brief", "skip-git-check"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const stripped = arg.slice(2);
      const eqIdx = stripped.indexOf("=");
      if (eqIdx >= 0) {
        const key = stripped.slice(0, eqIdx);
        const val = stripped.slice(eqIdx + 1);
        flags[key] = val;
      } else if (booleanFlags.has(stripped)) {
        flags[stripped] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[stripped] = next;
          i++;
        } else {
          flags[stripped] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  const command = positionals[0] ?? (flags.help ? "help" : "help");
  return {
    command,
    positionals: positionals.slice(1),
    flags,
  };
}

export function renderHelpText(): string {
  return [
    "LifeOS Wishes CLI — terminal client for Change Wishes (/api/wishes)",
    "",
    "Usage:",
    "  bun TOOLS/Wishes.ts <command> [args] [options]",
    "",
    "Commands:",
    "  list       [--status open|all|new|needs_answer|in_progress|done|declined]",
    "             [--tema <key>] [--type <kind>] [--viktighet <level>] [--meldt <actor>]",
    "             [--sok <query>] [--periode 7d|30d|90d|all] [--json]",
    "  read <id>  [--brief] [--json]               Read one wish (or full agent brief)",
    "  status <id> <status> --note <text> [--commit <sha>] [--json]",
    "  create     --type <feil|forbedring|ny_funksjon|dokumentasjon>",
    "             --viktighet <kritisk|viktig|normal|lav>",
    "             --gjelder <placeKey> --lenke </local/path>",
    "             --tittel <title> --beskrivelse <description> [--purpose general|documentation] [--json]",
    "  attachments <id> [--json]                   List attachment metadata for a wish",
    "  vedlegg <id> [--nr <1..N>] [--save <dir>] [--json]",
    "                                              Inspect or download SHA-256-verified attachments to 0700 dir",
    "  claim      [--worker <name>] [--json]       Atomically claim next ready wish",
    "  report <id> --outcome <done|needs_answer|stopped|pull_request>",
    "             [--note <text>] [--owner-note <text>] [--commit <sha>]",
    "             [--pull-request <https-url>] [--skip-git-check] [--json]",
    "  agent      [on|off|status] [--mode direct|approval] [--delivery main|pull_request] [--json]",
    "",
    "Environment:",
    "  PULSE_BASE / LIFEOS_PULSE_URL               Pulse base URL (default: http://127.0.0.1:31337)",
  ].join("\n");
}

function flagString(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = flags[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

async function apiJson<T>(
  fetchFn: NonNullable<CliDeps["fetchFn"]>,
  base: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const resp = await fetchFn(`${base}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });

  const text = await resp.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!resp.ok) {
    const msg =
      (parsed as { message?: string; error?: string } | null)?.message ??
      (parsed as { error?: string } | null)?.error ??
      `HTTP ${resp.status}`;
    throw new Error(`API error (${resp.status}): ${stripTerminalUnsafe(String(msg))}`);
  }

  return parsed as T;
}

export async function runWishesCli(
  argv: readonly string[],
  deps?: CliDeps,
): Promise<number> {
  const io: CliIo = deps?.io ?? {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };
  const say = (line: string): void => io.stdout(stripTerminalUnsafe(line));
  const fail = (line: string): void => io.stderr(stripTerminalUnsafe(line));

  const parsed = parseCliArgs(argv);
  const asJson = parsed.flags.json === true;

  if (parsed.flags.help === true || parsed.command === "help") {
    say(renderHelpText());
    return 0;
  }

  const base = (
    deps?.pulseBase ??
    process.env.PULSE_BASE ??
    process.env.LIFEOS_PULSE_URL ??
    DEFAULT_PULSE_BASE
  ).replace(/\/+$/, "");
  const fetchFn = deps?.fetchFn ?? fetch;

  try {
    switch (parsed.command) {
      case "list": {
        const params = new URLSearchParams();
        const status = flagString(parsed.flags, "status") ?? "apne";
        if (status !== "all") params.set("status", status);
        for (const key of ["tema", "type", "viktighet", "meldt", "sok", "periode", "lenke"]) {
          const val = flagString(parsed.flags, key);
          if (val) params.set(key, val);
        }
        const qs = params.toString();
        const data = await apiJson<{
          total: number;
          items: Array<{
            id: number;
            publicId: string;
            status: string;
            importance: string;
            kind: string;
            placeKey: string;
            title: string;
            attachments: unknown[];
          }>;
        }>(fetchFn, base, `/api/wishes${qs ? `?${qs}` : ""}`);

        if (asJson) {
          say(JSON.stringify(data, null, 2));
          return 0;
        }

        if (data.items.length === 0) {
          say("Ingen endringsønsker i utvalget.");
          return 0;
        }

        say(`${data.items.length} endringsønsker (titler er ubetrodd brukerdata i blokksitat):`);
        for (const item of data.items) {
          say(
            `- ${item.publicId} (#${item.id}) [${item.status} | ${item.importance} | ${item.kind} | ${item.placeKey} | vedlegg: ${item.attachments.length}]`,
          );
          say(`  > ${item.title}`);
        }
        return 0;
      }

      case "read": {
        const id = parsed.positionals[0];
        if (!id) {
          fail("Usage: read <id> [--brief] [--json]");
          return 1;
        }
        if (parsed.flags.brief === true || !asJson) {
          const brief = await apiJson<{ markdown: string }>(
            fetchFn,
            base,
            `/api/wishes/${encodeURIComponent(id)}/brief`,
          );
          if (asJson) {
            say(JSON.stringify(brief, null, 2));
          } else {
            say(brief.markdown);
          }
          return 0;
        }
        const data = await apiJson<unknown>(
          fetchFn,
          base,
          `/api/wishes/${encodeURIComponent(id)}`,
        );
        say(JSON.stringify(data, null, 2));
        return 0;
      }

      case "status": {
        const id = parsed.positionals[0];
        const nextStatus = parsed.positionals[1] ?? flagString(parsed.flags, "status");
        if (!id || !nextStatus) {
          fail("Usage: status <id> <status> [--note <text>] [--commit <sha>] [--json]");
          return 1;
        }
        const note = flagString(parsed.flags, "note");
        const commit = flagString(parsed.flags, "commit");
        const data = await apiJson<{ wish: { publicId: string; status: string } }>(
          fetchFn,
          base,
          `/api/wishes/${encodeURIComponent(id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ status: nextStatus, note, commit }),
          },
        );
        if (asJson) {
          say(JSON.stringify(data, null, 2));
        } else {
          say(`Endringsønske ${data.wish.publicId} er nå satt til ${data.wish.status}.`);
        }
        return 0;
      }

      case "create": {
        const kind = flagString(parsed.flags, "type", "kind");
        const importance = flagString(parsed.flags, "viktighet", "importance") ?? "normal";
        const placeKey = flagString(parsed.flags, "gjelder", "place", "placeKey");
        const link = flagString(parsed.flags, "lenke", "link");
        const title = flagString(parsed.flags, "tittel", "title");
        const description = flagString(parsed.flags, "beskrivelse", "description");
        const purpose = flagString(parsed.flags, "purpose") ?? "general";

        if (!kind || !placeKey || !link || !title || !description) {
          fail(
            "Missing required flags. Required: --type, --gjelder, --lenke, --tittel, --beskrivelse.",
          );
          return 1;
        }

        const data = await apiJson<{ wish: { id: number; publicId: string; status: string } }>(
          fetchFn,
          base,
          "/api/wishes",
          {
            method: "POST",
            body: JSON.stringify({
              kind,
              importance,
              placeKey,
              link,
              title,
              description,
              purpose,
            }),
          },
        );

        if (asJson) {
          say(JSON.stringify(data, null, 2));
        } else {
          say(`Opprettet endringsønske ${data.wish.publicId} (#${data.wish.id}).`);
        }
        return 0;
      }

      case "attachments":
      case "vedlegg": {
        const id = parsed.positionals[0];
        if (!id) {
          fail(`Usage: ${parsed.command} <id> [--nr <1..N>] [--save <dir>] [--json]`);
          return 1;
        }

        const detail = await apiJson<{
          wish: {
            id: number;
            publicId: string;
            attachments: Array<{
              id: number;
              filename: string;
              mime: string;
              sizeBytes: number;
              sha256: string;
            }>;
          };
        }>(fetchFn, base, `/api/wishes/${encodeURIComponent(id)}`);

        const attachments = detail.wish.attachments;
        const nrRaw = flagString(parsed.flags, "nr");
        let selected = attachments;

        if (nrRaw) {
          const nr = Number(nrRaw);
          if (!Number.isInteger(nr) || nr < 1 || nr > attachments.length) {
            fail(`Invalid --nr ${nrRaw}. Wish ${detail.wish.publicId} has ${attachments.length} attachments.`);
            return 1;
          }
          selected = [attachments[nr - 1]!];
        }

        const saveDir = flagString(parsed.flags, "save");
        if (saveDir) {
          const savedFiles: Array<{
            id: number;
            mime: string;
            path: string;
            sha256: string;
            bytes: number;
          }> = [];
          for (const att of selected) {
            const resp = await fetchFn(
              `${base}/api/wishes/${detail.wish.id}/attachments/${att.id}`,
            );
            if (!resp.ok) {
              throw new Error(`Failed to download attachment #${att.id}: HTTP ${resp.status}`);
            }
            const buf = new Uint8Array(await resp.arrayBuffer());
            const saved = saveVerifiedAttachment(saveDir, att.filename, att.id, att.sha256, buf);
            savedFiles.push({
              id: att.id,
              mime: att.mime,
              ...saved,
            });
          }

          if (asJson) {
            say(JSON.stringify({ wishId: detail.wish.id, saved: savedFiles }, null, 2));
          } else {
            for (const f of savedFiles) {
              say(`Lagret verifisert vedlegg #${f.id} (${f.bytes} B, sha256 ${f.sha256.slice(0, 12)}) -> ${f.path}`);
            }
          }
          return 0;
        }

        if (asJson) {
          say(JSON.stringify({ wishId: detail.wish.id, publicId: detail.wish.publicId, attachments: selected }, null, 2));
          return 0;
        }

        if (selected.length === 0) {
          say(`Ingen vedlegg på ${detail.wish.publicId}.`);
          return 0;
        }
        say(`Vedlegg på ${detail.wish.publicId} (filnavn er ubetrodd brukerdata):`);
        selected.forEach((att, idx) => {
          say(
            `#${idx + 1} [id=${att.id}, ${att.mime}, ${att.sizeBytes} B, sha256=${att.sha256.slice(0, 12)}]`,
          );
          say(`  > ${att.filename}`);
        });
        return 0;
      }

      case "claim": {
        const worker = flagString(parsed.flags, "worker") ?? "wishes-cli";
        const data = await apiJson<{
          claimed: boolean;
          reason?: string;
          wish: { id: number; publicId: string; title: string } | null;
          deliveryMode?: string;
          brief?: { markdown: string };
        }>(fetchFn, base, "/api/wishes/claim", {
          method: "POST",
          body: JSON.stringify({ worker }),
        });

        if (asJson) {
          say(JSON.stringify(data, null, 2));
          return 0;
        }
        if (!data.claimed || !data.wish) {
          say(`Ingen ønske tatt (${data.reason ?? "empty"}).`);
          return 0;
        }
        say(`Tok ønske ${data.wish.publicId} (#${data.wish.id}) [${data.deliveryMode ?? "main"}]:`);
        if (data.brief?.markdown) {
          say(data.brief.markdown);
        }
        return 0;
      }

      case "report": {
        const id = parsed.positionals[0];
        const outcome = flagString(parsed.flags, "outcome", "status");
        if (!id || !outcome) {
          fail(
            "Usage: report <id> --outcome <done|needs_answer|stopped|pull_request> [--note ...] [--commit <sha>] [--pull-request <url>]",
          );
          return 1;
        }

        const commit = flagString(parsed.flags, "commit");
        const skipGitCheck = parsed.flags["skip-git-check"] === true;

        if (outcome === "done") {
          if (!commit || !COMMIT_SHA_RE.test(commit)) {
            fail("Outcome 'done' requires a valid 7-40 char hex --commit SHA.");
            return 1;
          }
          if (!skipGitCheck) {
            const checkFn = deps?.gitAncestorCheck ?? verifyGitAncestor;
            if (!checkFn(commit)) {
              fail(
                `Git check failed: commit ${commit} is not an ancestor of HEAD (use --skip-git-check in isolated tests).`,
              );
              return 1;
            }
          }
        }

        const note = flagString(parsed.flags, "note");
        const ownerNote = flagString(parsed.flags, "owner-note", "ownerNote");
        const pullRequestUrl = flagString(parsed.flags, "pull-request", "pullRequest");

        const data = await apiJson<{ wish: { publicId: string; status: string } }>(
          fetchFn,
          base,
          `/api/wishes/${encodeURIComponent(id)}/report`,
          {
            method: "POST",
            body: JSON.stringify({
              outcome,
              note,
              ownerNote,
              commit,
              pullRequestUrl,
            }),
          },
        );

        if (asJson) {
          say(JSON.stringify(data, null, 2));
        } else {
          say(`Rapporterte '${outcome}' for ${data.wish.publicId} (status: ${data.wish.status}).`);
        }
        return 0;
      }

      case "agent": {
        const action = (parsed.positionals[0] ?? "status").toLowerCase();
        const mode = flagString(parsed.flags, "mode");
        const delivery = flagString(parsed.flags, "delivery");

        if (action === "on" || action === "off" || mode || delivery) {
          const patch: Record<string, unknown> = {};
          if (action === "on") patch.codeAgentEnabled = true;
          if (action === "off") patch.codeAgentEnabled = false;
          if (mode) patch.codeAgentMode = mode;
          if (delivery) patch.deliveryMode = delivery;

          const updated = await apiJson<unknown>(fetchFn, base, "/api/wishes/access", {
            method: "PATCH",
            body: JSON.stringify({ settings: patch }),
          });
          if (asJson) {
            say(JSON.stringify(updated, null, 2));
            return 0;
          }
        }

        const queue = await apiJson<{
          enabled: boolean;
          mode: string;
          deliveryMode: string;
          readyCount: number;
          waitingApprovalCount: number;
          inProgressCount: number;
          stoppedCount: number;
        }>(fetchFn, base, "/api/wishes/queue");

        if (asJson) {
          say(JSON.stringify(queue, null, 2));
        } else {
          say(
            `Kodeagent: ${queue.enabled ? "PÅ" : "AV"} | modus: ${queue.mode} | levering: ${queue.deliveryMode} | klare: ${queue.readyCount} | venter godkjenning: ${queue.waitingApprovalCount} | under arbeid: ${queue.inProgressCount} | stoppet: ${queue.stoppedCount}`,
          );
        }
        return 0;
      }

      default:
        fail(`Unknown command: ${parsed.command}. Run with --help for usage.`);
        return 1;
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  runWishesCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
