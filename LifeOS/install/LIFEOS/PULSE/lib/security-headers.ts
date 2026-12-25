export const DEFAULT_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=()";

export interface SecurityHeadersOptions {
  pathname: string;
  isApi?: boolean;
  preserveCsp?: boolean;
  scriptHashes?: string[];
}

function formatCspHash(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^'sha(?:256|384|512)-[A-Za-z0-9+/=_-]+'$/.test(trimmed)) {
    return trimmed;
  }
  if (/^sha(?:256|384|512)-[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    return `'${trimmed}'`;
  }
  if (/^[A-Za-z0-9+/=_-]{32,128}$/.test(trimmed)) {
    return `'sha256-${trimmed}'`;
  }
  return null;
}

export function buildApiCsp(): string {
  return "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
}

export function buildDefaultCsp(scriptHashes?: string[]): string {
  const formattedHashes = (scriptHashes ?? [])
    .map(formatCspHash)
    .filter((h): h is string => h !== null);

  const scriptSrc = formattedHashes.length > 0
    ? `script-src 'self' ${formattedHashes.join(" ")}`
    : "script-src 'self' 'unsafe-inline'";

  return [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    scriptSrc,
    "connect-src 'self'",
    "frame-src 'self' blob:",
  ].join("; ");
}

function isApiPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/api" ||
    pathname.startsWith("/api/")
  );
}

function isHtmlContentType(headers: Headers): boolean {
  const ct = (headers.get("Content-Type") ?? "").toLowerCase();
  return ct.includes("text/html") || ct.includes("application/xhtml+xml");
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function applySecurityHeaders(
  response: Response,
  opts: SecurityHeadersOptions,
): Response {
  const headers = new Headers(response.headers);

  headers.set("X-Content-Type-Options", "nosniff");
  // No framework or server version leaks, whatever a module or proxy put on the response.
  headers.delete("X-Powered-By");
  headers.delete("Server");

  const existingReferrer = (headers.get("Referrer-Policy") ?? "").trim().toLowerCase();
  if (existingReferrer !== "no-referrer") {
    headers.set("Referrer-Policy", "same-origin");
  }

  headers.set("Permissions-Policy", DEFAULT_PERMISSIONS_POLICY);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");

  const isApi = opts.isApi ?? isApiPath(opts.pathname);
  const shouldPreserveCsp = opts.preserveCsp !== false && headers.has("Content-Security-Policy");
  if (!shouldPreserveCsp) {
    const hasScriptHashes = (opts.scriptHashes?.length ?? 0) > 0;
    if (isApi && !isHtmlContentType(headers) && !hasScriptHashes) {
      headers.set("Content-Security-Policy", buildApiCsp());
    } else {
      headers.set("Content-Security-Policy", buildDefaultCsp(opts.scriptHashes));
    }
  }

  if (isApi && !headers.has("Cache-Control")) {
    headers.set("Cache-Control", "private, no-store");
  }

  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  const body: Record<string, unknown> = {
    error: code,
    code,
    message,
  };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k === "stack" || k === "error" || k === "code" || k === "message") continue;
      body[k] = v;
    }
  }
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function readJsonBodyWithLimit<T = unknown>(
  req: Request,
  maxBytes = 256 * 1024,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const limit = Math.max(1, Math.floor(maxBytes));
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > limit) {
      return {
        ok: false,
        response: errorResponse(
          413,
          "payload_too_large",
          `Request body exceeds ${limit} bytes`,
          { maxBytes: limit },
        ),
      };
    }
  }

  if (!req.body) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body is empty"),
    };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          response: errorResponse(
            413,
            "payload_too_large",
            `Request body exceeds ${limit} bytes`,
            { maxBytes: limit },
          ),
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Failed to read request body"),
    };
  }

  if (totalBytes === 0) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body is empty"),
    };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  if (!text.trim()) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body is empty"),
    };
  }

  try {
    const parsed = JSON.parse(text) as T;
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Invalid JSON payload"),
    };
  }
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function safeLocalUrl(input: string, fallback = "/"): string {
  if (typeof input !== "string") return fallback;
  if (CONTROL_CHARS_RE.test(input) || input.includes("\\")) return fallback;

  const trimmed = input.trim();
  if (!trimmed) return fallback;
  if (SCHEME_PREFIX_RE.test(trimmed)) return fallback;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;

  try {
    const parsed = new URL(trimmed, "http://pulse.local");
    if (parsed.origin !== "http://pulse.local") return fallback;
    if (!parsed.pathname.startsWith("/")) return fallback;
  } catch {
    return fallback;
  }

  return trimmed;
}

const ROBOTS_BODY = "User-agent: *\nDisallow: /\n";

export function robotsTxtResponse(method: string): Response {
  const upper = method.toUpperCase();
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=UTF-8",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  };
  if (upper === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(ROBOTS_BODY, { status: 200, headers });
}
