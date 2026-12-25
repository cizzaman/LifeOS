/**
 * Operational Events HTTP API module (`GET /api/ops/events`).
 *
 * Serves sanitized audit and operations events from `lib/ops-events.ts`
 * together with the human-readable `EVENT_CATALOG`.
 */

import { EVENT_CATALOG, queryOpsEvents } from "../lib/ops-events";

const MODULE_NAME = "ops-events";

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  stateDir?: string;
} = {
  running: false,
  startedAt: null,
  stateDir: undefined,
};

export async function start(opts?: { stateDir?: string }): Promise<void> {
  moduleState.stateDir = opts?.stateDir;
  moduleState.running = true;
  moduleState.startedAt = new Date();
}

export async function stop(): Promise<void> {
  moduleState.running = false;
  moduleState.stateDir = undefined;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      catalogSize: Object.keys(EVENT_CATALOG).length,
    },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: { stateDir?: string },
): Promise<Response | null> {
  const method = req.method.toUpperCase();
  const stateDir = opts?.stateDir ?? moduleState.stateDir;

  if ((method === "GET" || method === "HEAD") && (pathname === "/api/ops/events" || pathname === "/api/ops/events/")) {
    const url = new URL(req.url);
    const category = url.searchParams.get("category")?.trim() || undefined;
    const severity = url.searchParams.get("severity")?.trim() || undefined;
    const eventType =
      url.searchParams.get("event_type")?.trim() ||
      url.searchParams.get("type")?.trim() ||
      undefined;
    const since = url.searchParams.get("since")?.trim() || undefined;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 100;

    const events = queryOpsEvents({
      category,
      severity,
      eventType,
      since,
      limit,
      stateDir,
    });

    return Response.json(
      {
        events,
        count: events.length,
        catalog: EVENT_CATALOG,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/api/ops/events/status") {
    return Response.json(health(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
