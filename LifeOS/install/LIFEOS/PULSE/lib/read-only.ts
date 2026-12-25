import { errorResponse } from "./security-headers";

export const READ_ONLY_POST_ALLOWLIST: readonly string[] = [
  "/api/search",
  "/api/ask/rules",
  "/api/system/readonly",
];

export const READ_ONLY_POST_PATTERNS: readonly RegExp[] = [
  /^\/api\/workshop\/[^/]+\/data$/,
  /^\/api\/dashboards\/[^/]+\/query$/,
];

export const READ_ONLY_GET_DENY_PATTERNS: readonly RegExp[] = [
  /^\/api\/wishes\/[^/]+\/attachments(?:\/|$)/,
  /^\/api\/export(?:\/|$)/,
  /^\/api\/docs\/pdf(?:\/|$)/,
  /^\/api\/dashboards\/[^/]+\/export(?:\/|$)/,
];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWLIST_SET = new Set(READ_ONLY_POST_ALLOWLIST);

const DEFAULT_MINUTES = 30;
const MIN_MINUTES = 1;
const MAX_MINUTES = 24 * 60;

export interface ReadOnlyState {
  active: boolean;
  permanent: boolean;
  expiresAt: string | null;
  remainingSeconds: number;
  startedBy: string | null;
}

interface TimedReadOnlySession {
  expiresAtMs: number;
  startedBy: string;
}

let activeSession: TimedReadOnlySession | null = null;

function isPermanentEnvEnabled(): boolean {
  const raw = (process.env.LIFEOS_READ_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function normalizePath(pathname: string): string {
  const clean = pathname.replace(/\/+$/, "");
  return clean || "/";
}

export function isReadOnlyPostAllowed(pathname: string): boolean {
  const clean = normalizePath(pathname);
  if (ALLOWLIST_SET.has(clean)) return true;
  return READ_ONLY_POST_PATTERNS.some((pattern) => pattern.test(clean));
}

export function getReadOnlyState(nowMs = Date.now()): ReadOnlyState {
  if (isPermanentEnvEnabled()) {
    return {
      active: true,
      permanent: true,
      expiresAt: null,
      remainingSeconds: 0,
      startedBy: "env",
    };
  }

  if (activeSession) {
    if (activeSession.expiresAtMs > nowMs) {
      return {
        active: true,
        permanent: false,
        expiresAt: new Date(activeSession.expiresAtMs).toISOString(),
        remainingSeconds: Math.max(1, Math.ceil((activeSession.expiresAtMs - nowMs) / 1000)),
        startedBy: activeSession.startedBy,
      };
    }
    activeSession = null;
  }

  return {
    active: false,
    permanent: false,
    expiresAt: null,
    remainingSeconds: 0,
    startedBy: null,
  };
}

export function isReadOnly(nowMs = Date.now()): boolean {
  return getReadOnlyState(nowMs).active;
}

export function enableReadOnly(
  minutes = DEFAULT_MINUTES,
  actor = "local-principal",
  nowMs = Date.now(),
): ReadOnlyState {
  const numeric = Number.isFinite(minutes) ? minutes : DEFAULT_MINUTES;
  const clampedMinutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, numeric));
  const cleanActor = actor.trim() || "local-principal";
  activeSession = {
    expiresAtMs: nowMs + Math.round(clampedMinutes * 60_000),
    startedBy: cleanActor,
  };
  return getReadOnlyState(nowMs);
}

export function disableReadOnly(_actor = "local-principal", nowMs = Date.now()): ReadOnlyState {
  activeSession = null;
  return getReadOnlyState(nowMs);
}

export function resetReadOnlyForTest(): void {
  activeSession = null;
}

export function checkReadOnlyBlock(
  method: string,
  pathname: string,
  nowMs = Date.now(),
): Response | null {
  const state = getReadOnlyState(nowMs);
  if (!state.active) return null;

  const upper = method.toUpperCase();
  const clean = normalizePath(pathname);

  if (MUTATING_METHODS.has(upper)) {
    if (upper === "POST" && isReadOnlyPostAllowed(clean)) {
      return null;
    }
    return errorResponse(
      403,
      "read_only_mode",
      "Pulse is in read-only mode. Mutating requests are disabled.",
      { permanent: state.permanent, expiresAt: state.expiresAt },
    );
  }

  if (READ_ONLY_GET_DENY_PATTERNS.some((pattern) => pattern.test(clean))) {
    return errorResponse(
      403,
      "read_only_mode",
      "Attachments and exports are disabled while read-only mode is active.",
      { permanent: state.permanent, expiresAt: state.expiresAt },
    );
  }

  return null;
}
