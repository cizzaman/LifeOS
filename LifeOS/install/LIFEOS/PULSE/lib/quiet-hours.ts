/**
 * Configurable quiet-hours window (default 21:00–06:00 Europe/Oslo).
 *
 * Uses Intl.DateTimeFormat in the configured IANA timezone so day rollovers
 * and daylight-saving transitions (CET <-> CEST) are handled accurately
 * without external dependencies.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface QuietHoursConfig {
  enabled: boolean;
  quietFrom: string; // "HH:MM" (24h)
  quietUntil: string; // "HH:MM" (24h)
  timezone: string; // IANA timezone, e.g. "Europe/Oslo"
}

export const DEFAULT_QUIET_HOURS: Readonly<QuietHoursConfig> = Object.freeze({
  enabled: true,
  quietFrom: "21:00",
  quietUntil: "06:00",
  timezone: "Europe/Oslo",
});

export interface ParsedClockTime {
  hour: number;
  minute: number;
  totalMinutes: number;
}

const CLOCK_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function parseClockTime(value: string, fallback: string): ParsedClockTime {
  const match = CLOCK_RE.exec(value.trim());
  if (match) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return { hour, minute, totalMinutes: hour * 60 + minute };
  }
  const fbMatch = CLOCK_RE.exec(fallback.trim());
  const hour = fbMatch ? Number(fbMatch[1]) : 0;
  const minute = fbMatch ? Number(fbMatch[2]) : 0;
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

export function normalizeTimezone(tz?: string): string {
  const candidate = (tz ?? "").trim() || DEFAULT_QUIET_HOURS.timezone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

export function resolveQuietHoursConfig(
  override?: Partial<QuietHoursConfig>,
): QuietHoursConfig {
  const envEnabled = process.env.LIFEOS_QUIET_HOURS_ENABLED?.trim().toLowerCase();
  const enabledFromEnv =
    envEnabled === "0" || envEnabled === "false"
      ? false
      : envEnabled === "1" || envEnabled === "true"
        ? true
        : undefined;

  return {
    enabled: override?.enabled ?? enabledFromEnv ?? DEFAULT_QUIET_HOURS.enabled,
    quietFrom:
      override?.quietFrom?.trim() ||
      process.env.LIFEOS_QUIET_FROM?.trim() ||
      DEFAULT_QUIET_HOURS.quietFrom,
    quietUntil:
      override?.quietUntil?.trim() ||
      process.env.LIFEOS_QUIET_UNTIL?.trim() ||
      DEFAULT_QUIET_HOURS.quietUntil,
    timezone: normalizeTimezone(
      override?.timezone ?? process.env.LIFEOS_QUIET_TIMEZONE,
    ),
  };
}

export function loadQuietHoursFromFiles(
  pulseDir?: string,
  userTomlPath?: string,
): QuietHoursConfig {
  const merged: Partial<QuietHoursConfig> = {};

  const applySection = (filePath: string | undefined): void => {
    if (!filePath || !existsSync(filePath)) return;
    try {
      const parsed = Bun.TOML.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
      const notifications = parsed.notifications as Record<string, unknown> | undefined;
      const quiet = notifications?.quiet as Record<string, unknown> | undefined;
      if (!quiet) return;
      if (typeof quiet.enabled === "boolean") merged.enabled = quiet.enabled;
      if (typeof quiet.quiet_from === "string" && quiet.quiet_from.trim()) {
        merged.quietFrom = quiet.quiet_from.trim();
      }
      if (typeof quiet.quiet_until === "string" && quiet.quiet_until.trim()) {
        merged.quietUntil = quiet.quiet_until.trim();
      }
      if (typeof quiet.timezone === "string" && quiet.timezone.trim()) {
        merged.timezone = quiet.timezone.trim();
      }
    } catch {
      // Fail soft on malformed TOML; fall back to defaults.
    }
  };

  if (pulseDir) {
    applySection(join(pulseDir, "PULSE.toml"));
  }
  applySection(userTomlPath);

  return resolveQuietHoursConfig(merged);
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function getLocalDateParts(date: Date, timezone: string): LocalDateParts {
  const tz = normalizeTimezone(timezone);
  const parts = getFormatter(tz).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/**
 * Convert a local wall-clock timestamp in `timezone` into a UTC Date.
 * Two-pass offset refinement handles DST transitions accurately.
 */
function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const tz = normalizeTimezone(timezone);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;

  for (let i = 0; i < 3; i++) {
    const local = getLocalDateParts(new Date(guess), tz);
    const localAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
      0,
    );
    const diff = localAsUtc - targetAsUtc;
    if (diff === 0) break;
    guess -= diff;
  }

  return new Date(guess);
}

/**
 * Returns true if `now` falls inside the configured quiet-hours window
 * (e.g. 21:00–06:00 in Europe/Oslo, inclusive of start, exclusive of end).
 */
export function isQuietNow(
  now: Date = new Date(),
  cfg?: Partial<QuietHoursConfig>,
): boolean {
  const resolved = resolveQuietHoursConfig(cfg);
  if (!resolved.enabled) return false;

  const from = parseClockTime(resolved.quietFrom, DEFAULT_QUIET_HOURS.quietFrom);
  const until = parseClockTime(resolved.quietUntil, DEFAULT_QUIET_HOURS.quietUntil);

  if (from.totalMinutes === until.totalMinutes) return false;

  const local = getLocalDateParts(now, resolved.timezone);
  const nowMin = local.hour * 60 + local.minute;

  if (from.totalMinutes > until.totalMinutes) {
    // Overnight window (e.g. 21:00 -> 06:00)
    return nowMin >= from.totalMinutes || nowMin < until.totalMinutes;
  }

  // Same-day window (e.g. 13:00 -> 15:00)
  return nowMin >= from.totalMinutes && nowMin < until.totalMinutes;
}

/**
 * Returns the next UTC Date corresponding to `quietUntil` in `cfg.timezone`
 * strictly after `now`.
 */
export function nextWakeTime(
  now: Date = new Date(),
  cfg?: Partial<QuietHoursConfig>,
): Date {
  const resolved = resolveQuietHoursConfig(cfg);
  const until = parseClockTime(resolved.quietUntil, DEFAULT_QUIET_HOURS.quietUntil);
  const local = getLocalDateParts(now, resolved.timezone);

  const todayWake = zonedWallClockToUtc(
    local.year,
    local.month,
    local.day,
    until.hour,
    until.minute,
    resolved.timezone,
  );

  if (todayWake.getTime() > now.getTime()) {
    return todayWake;
  }

  // Advance one calendar day in local wall-clock terms
  const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  return zonedWallClockToUtc(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    until.hour,
    until.minute,
    resolved.timezone,
  );
}
