/**
 * 12-week flow statistics ("Inn og ut per uke") for Change Wishes (`F-094`).
 *
 * Operates exclusively on status transitions and timestamps — NEVER reads or
 * returns any user-authored wish text, title, description, filename, or reporter.
 */

import { isWishClosedStatus, type WishFlowSourceRecord } from "./wishes-db";

export const FLOW_WEEKS = 12;
export const FLOW_MIN_EVENTS = 10;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export interface WishFlowWeek {
  weekKey: string; // ISO week: YYYY-Www
  isoYear: number;
  isoWeek: number;
  weekStart: string; // YYYY-MM-DD (Monday UTC)
  opened: number;
  closed: number; // done + declined
  done: number;
  declined: number;
  openAtEnd: number;
  isCurrentWeek: boolean;
}

export interface WishFlowSummary {
  visible: boolean;
  minEvents: number;
  totalEvents: number;
  totalOpened: number;
  totalClosed: number;
  totalDone: number;
  totalDeclined: number;
  openBefore: number;
  medianLeadTimeHours: number | null;
  medianSampleSize: number;
  scale: number;
  weeks: WishFlowWeek[];
}

export function startOfIsoWeekUtcMs(ms: number): number {
  const d = new Date(ms);
  const day = d.getUTCDay() || 7; // Monday = 1 .. Sunday = 7
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (day - 1));
}

export function isoWeekInfo(mondayUtcMs: number): {
  isoYear: number;
  isoWeek: number;
  weekKey: string;
  weekStart: string;
} {
  const monday = new Date(mondayUtcMs);
  const thursday = new Date(mondayUtcMs + 3 * DAY_MS);
  const isoYear = thursday.getUTCFullYear();
  const jan4 = Date.UTC(isoYear, 0, 4);
  const jan4Day = new Date(jan4).getUTCDay() || 7;
  const week1Monday = jan4 - (jan4Day - 1) * DAY_MS;
  const isoWeek = Math.floor((mondayUtcMs - week1Monday) / WEEK_MS) + 1;
  const weekKey = `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
  const weekStart = monday.toISOString().slice(0, 10);
  return { isoYear, isoWeek, weekKey, weekStart };
}

export function computeNiceFlowScale(largest: number): number {
  const target = Math.max(2, Math.ceil(largest));
  const steps = [10, 12, 15, 20, 25, 30, 40, 50, 60, 80];
  for (let power = 1; power < 1e9; power *= 10) {
    for (const step of steps) {
      const scaled = step * power;
      if (scaled % 10 === 0 && scaled / 10 >= target) {
        return scaled / 10;
      }
    }
  }
  return target;
}

interface StatusTransition {
  atMs: number;
  fromStatus: string | null;
  toStatus: string;
}

function extractHistory(record: WishFlowSourceRecord): StatusTransition[] {
  const transitions: StatusTransition[] = [];
  for (const ev of record.events) {
    if (!ev.toStatus) continue;
    const atMs = Date.parse(ev.createdAt);
    if (!Number.isFinite(atMs)) continue;
    transitions.push({
      atMs,
      fromStatus: ev.fromStatus,
      toStatus: ev.toStatus,
    });
  }
  transitions.sort((a, b) => a.atMs - b.atMs);

  const lastStatus =
    transitions.length === 0 ? "new" : transitions[transitions.length - 1]!.toStatus;
  if (isWishClosedStatus(record.status) && !isWishClosedStatus(lastStatus)) {
    const fallbackMs = Date.parse(record.closedAt ?? record.updatedAt ?? record.createdAt);
    if (Number.isFinite(fallbackMs)) {
      transitions.push({
        atMs: fallbackMs,
        fromStatus: lastStatus,
        toStatus: record.status,
      });
    }
  }

  return transitions;
}

function countOpenAt(
  histories: ReadonlyArray<{ createdMs: number; transitions: readonly StatusTransition[] }>,
  atMs: number,
): number {
  let open = 0;
  for (const item of histories) {
    if (item.createdMs > atMs) continue;
    let status = "new";
    for (const tr of item.transitions) {
      if (tr.atMs > atMs) break;
      status = tr.toStatus;
    }
    if (!isWishClosedStatus(status)) {
      open++;
    }
  }
  return open;
}

export function computeWishFlow(
  records: readonly WishFlowSourceRecord[],
  nowMs = Date.now(),
): WishFlowSummary {
  const currentMonday = startOfIsoWeekUtcMs(nowMs);
  const firstMonday = currentMonday - (FLOW_WEEKS - 1) * WEEK_MS;

  const weekStarts: number[] = [];
  const weeks: WishFlowWeek[] = [];

  for (let i = 0; i < FLOW_WEEKS; i++) {
    const startMs = firstMonday + i * WEEK_MS;
    weekStarts.push(startMs);
    const info = isoWeekInfo(startMs);
    weeks.push({
      weekKey: info.weekKey,
      isoYear: info.isoYear,
      isoWeek: info.isoWeek,
      weekStart: info.weekStart,
      opened: 0,
      closed: 0,
      done: 0,
      declined: 0,
      openAtEnd: 0,
      isCurrentWeek: i === FLOW_WEEKS - 1,
    });
  }

  const windowEndMs = currentMonday + WEEK_MS;
  const resolveWeekIndex = (atMs: number): number | null => {
    if (atMs < firstMonday || atMs >= windowEndMs) return null;
    const idx = Math.floor((atMs - firstMonday) / WEEK_MS);
    return idx >= 0 && idx < FLOW_WEEKS ? idx : null;
  };

  const histories: Array<{ createdMs: number; transitions: StatusTransition[] }> = [];
  const doneLeadHours: number[] = [];

  for (const record of records) {
    const createdMs = Date.parse(record.createdAt);
    if (!Number.isFinite(createdMs)) continue;

    const transitions = extractHistory(record);
    histories.push({ createdMs, transitions });

    const openedIdx = resolveWeekIndex(createdMs);
    if (openedIdx !== null) {
      weeks[openedIdx]!.opened++;
    }

    for (const tr of transitions) {
      if (!isWishClosedStatus(tr.toStatus)) continue;
      if (tr.fromStatus && isWishClosedStatus(tr.fromStatus)) continue;

      const closedIdx = resolveWeekIndex(tr.atMs);
      if (closedIdx === null) continue;

      const bucket = weeks[closedIdx]!;
      bucket.closed++;
      if (tr.toStatus === "done") {
        bucket.done++;
        const hours = Math.max(0, (tr.atMs - createdMs) / 3_600_000);
        doneLeadHours.push(hours);
      } else {
        bucket.declined++;
      }
    }
  }

  for (let i = 0; i < FLOW_WEEKS; i++) {
    const weekEndMs = weeks[i]!.isCurrentWeek ? nowMs : weekStarts[i]! + WEEK_MS - 1;
    weeks[i]!.openAtEnd = countOpenAt(histories, weekEndMs);
  }

  const openBefore = countOpenAt(histories, firstMonday - 1);
  const totalOpened = weeks.reduce((sum, w) => sum + w.opened, 0);
  const totalClosed = weeks.reduce((sum, w) => sum + w.closed, 0);
  const totalDone = weeks.reduce((sum, w) => sum + w.done, 0);
  const totalDeclined = weeks.reduce((sum, w) => sum + w.declined, 0);
  const totalEvents = totalOpened + totalClosed;

  let medianLeadTimeHours: number | null = null;
  if (doneLeadHours.length > 0) {
    doneLeadHours.sort((a, b) => a - b);
    const mid = Math.floor(doneLeadHours.length / 2);
    const rawMedian =
      doneLeadHours.length % 2 === 1
        ? doneLeadHours[mid]!
        : (doneLeadHours[mid - 1]! + doneLeadHours[mid]!) / 2;
    medianLeadTimeHours = Math.round(rawMedian * 10) / 10;
  }

  const maxBar = weeks.reduce((m, w) => Math.max(m, w.opened, w.closed), 0);

  return {
    visible: totalEvents >= FLOW_MIN_EVENTS,
    minEvents: FLOW_MIN_EVENTS,
    totalEvents,
    totalOpened,
    totalClosed,
    totalDone,
    totalDeclined,
    openBefore,
    medianLeadTimeHours,
    medianSampleSize: doneLeadHours.length,
    scale: computeNiceFlowScale(maxBar),
    weeks,
  };
}
