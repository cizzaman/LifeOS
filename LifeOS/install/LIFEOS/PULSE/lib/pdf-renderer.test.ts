import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildChromiumArgs,
  buildPdfCsp,
  buildSanitizedReportDocument,
  detectChromiumBinary,
  generateRenderNonce,
  handleExportPdfRequest,
  inlineLocalAssets,
  isPdfRendererAvailable,
  PDF_MAX_CONCURRENT_SLOTS,
  PdfRenderError,
  PdfSlotLimiter,
  renderHtmlToPdf,
  sanitizePdfFilename,
  sanitizeReportHtml,
  type ChromiumExecContext,
} from "./pdf-renderer";
import { enableReadOnly, resetReadOnlyForTest } from "./read-only";

const FAKE_PDF_BYTES = new Uint8Array(Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n"));

let tmpBase: string;

beforeEach(() => {
  const cacheRoot = join(homedir(), ".cache", "lifeos-test-tmp");
  mkdirSync(cacheRoot, { recursive: true });
  tmpBase = mkdtempSync(join(cacheRoot, "pdf-renderer-"));
  resetReadOnlyForTest();
});

afterEach(() => {
  resetReadOnlyForTest();
  rmSync(tmpBase, { recursive: true, force: true });
});

describe("pdf-renderer availability and Chromium flags", () => {
  test("isPdfRendererAvailable returns false when disabled or binary missing", () => {
    expect(isPdfRendererAvailable({ enabled: false })).toBe(false);
    expect(isPdfRendererAvailable({ enabled: true, chromiumBin: null })).toBe(false);
    expect(
      isPdfRendererAvailable({
        enabled: true,
        env: { LIFEOS_CHROMIUM_BIN: "none" },
      }),
    ).toBe(false);
    expect(
      isPdfRendererAvailable({
        enabled: true,
        env: { LIFEOS_CHROMIUM_BIN: join(tmpBase, "does-not-exist-chromium") },
      }),
    ).toBe(false);
  });

  test("detectChromiumBinary resolves explicit existing binary", () => {
    const fakeBin = join(tmpBase, "fake-chromium");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    expect(detectChromiumBinary({ enabled: true, chromiumBin: fakeBin })).toBe(fakeBin);
    expect(
      detectChromiumBinary({ enabled: true, env: { LIFEOS_CHROMIUM_BIN: fakeBin } }),
    ).toBe(fakeBin);
    expect(detectChromiumBinary({ enabled: false, chromiumBin: fakeBin })).toBeNull();
  });

  test("buildChromiumArgs enforces network isolation via --host-resolver-rules=MAP * ~NOTFOUND", () => {
    const args = buildChromiumArgs("/tmp/doc.html", "/tmp/out.pdf");
    expect(args).toContain("--headless=new");
    expect(args).toContain("--disable-gpu");
    expect(args).toContain("--no-sandbox");
    expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND");
    expect(args).toContain("--disable-background-networking");
    expect(args).toContain("--print-to-pdf=/tmp/out.pdf");
    expect(args).toContain("file:///tmp/doc.html");
  });
});

describe("pdf-renderer asset inlining and per-render CSP nonce", () => {
  test("inlines local CSS, fonts, and images as data: URIs while stripping external URLs and escapes", () => {
    const assetsDir = join(tmpBase, "assets");
    const outsideDir = join(tmpBase, "outside");
    mkdirSync(join(assetsDir, "fonts"), { recursive: true });
    mkdirSync(join(assetsDir, "css"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const fontBytes = Buffer.from("wOF2-test-font-bytes");
    writeFileSync(join(assetsDir, "fonts", "test.woff2"), fontBytes);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(assetsDir, "logo.png"), pngBytes);

    // Create secret file outside asset root + symlink pointing to it inside asset root
    const outsideSecret = join(outsideDir, "secret.css");
    writeFileSync(outsideSecret, "body { content: 'LEAKED_SECRET'; }");
    symlinkSync(outsideSecret, join(assetsDir, "css", "escaped.css"));

    writeFileSync(
      join(assetsDir, "css", "print.css"),
      [
        '@import url("https://evil.example/remote.css");',
        "@font-face { font-family: 'TestFont'; src: url('/fonts/test.woff2') format('woff2'); }",
        ".bg-external { background: url('https://tracker.example/pixel.png'); }",
        ".ok { color: #191919; }",
      ].join("\n"),
    );

    const inputHtml = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="/css/print.css">
  <link rel="stylesheet" href="https://cdn.example/bootstrap.css">
  <link rel="stylesheet" href="/css/escaped.css">
  <link rel="stylesheet" href="/../outside/secret.css">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <script src="https://evil.example/exfil.js"></script>
  <script>alert('xss')</script>
</head>
<body>
  <img src="/logo.png" alt="local">
  <img src="https://evil.example/beacon.png" alt="remote">
  <iframe src="https://evil.example/frame"></iframe>
</body>
</html>`;

    const res = inlineLocalAssets(inputHtml, { assetRoots: [assetsDir] });

    // Strict per-render CSP nonce
    expect(res.nonce.length).toBeGreaterThanOrEqual(16);
    expect(res.csp).toContain("default-src 'none'");
    expect(res.csp).toContain("connect-src 'none'");
    expect(res.csp).toContain("font-src data:");
    expect(res.csp).toContain("img-src data:");
    expect(res.csp).toContain(`style-src 'nonce-${res.nonce}'`);
    expect(res.csp).toContain(`script-src 'nonce-${res.nonce}'`);
    expect(res.html).toContain(`<meta http-equiv="Content-Security-Policy" content="`);

    // Local CSS, font, and image inlined as data: URIs with nonce
    expect(res.html).toContain(`<style nonce="${res.nonce}">`);
    expect(res.html).toContain(`data:font/woff2;base64,${fontBytes.toString("base64")}`);
    expect(res.html).toContain(`data:image/png;base64,${pngBytes.toString("base64")}`);
    expect(res.inlinedAssets.length).toBe(3);

    // External URLs, scripts, iframes, and symlink/traversal escapes completely blocked
    expect(res.html).not.toContain("evil.example");
    expect(res.html).not.toContain("cdn.example");
    expect(res.html).not.toContain("tracker.example");
    expect(res.html).not.toContain("fonts.googleapis.com");
    expect(res.html).not.toContain("LEAKED_SECRET");
    expect(res.html).not.toContain("<script");
    expect(res.html).not.toContain("<iframe");
    expect(res.strippedExternalUrls.length).toBeGreaterThanOrEqual(4);
  });

  test("generates distinct CSP nonces across renders", () => {
    const n1 = generateRenderNonce();
    const n2 = generateRenderNonce();
    expect(n1).not.toBe(n2);
    expect(buildPdfCsp(n1)).not.toBe(buildPdfCsp(n2));
  });
});

describe("pdf-renderer 2-slot semaphore, timeout, and graceful 501", () => {
  test("enforces 2-slot concurrency limit and returns 503 pdf_busy for 3rd concurrent render", async () => {
    const limiter = new PdfSlotLimiter(PDF_MAX_CONCURRENT_SLOTS);
    expect(limiter.capacity).toBe(2);

    const gates: Array<() => void> = [];
    const observedArgs: string[][] = [];

    const blockingRunner = (ctx: ChromiumExecContext): Promise<Uint8Array> => {
      observedArgs.push(ctx.args);
      return new Promise<Uint8Array>((resolve) => {
        gates.push(() => resolve(FAKE_PDF_BYTES));
      });
    };

    const p1 = renderHtmlToPdf("<html><body>1</body></html>", {
      enabled: true,
      limiter,
      runner: blockingRunner,
      tempBaseDir: join(tmpBase, "work"),
      queueWaitMs: 60,
    });
    const p2 = renderHtmlToPdf("<html><body>2</body></html>", {
      enabled: true,
      limiter,
      runner: blockingRunner,
      tempBaseDir: join(tmpBase, "work"),
      queueWaitMs: 60,
    });

    // Give both promises a tick to acquire slots
    await Bun.sleep(15);
    expect(limiter.inFlight).toBe(2);

    // 3rd render must hit 503 pdf_busy while the 2 slots stay busy
    let busyErr: unknown = null;
    try {
      await renderHtmlToPdf("<html><body>3</body></html>", {
        enabled: true,
        limiter,
        runner: blockingRunner,
        tempBaseDir: join(tmpBase, "work"),
        queueWaitMs: 40,
      });
    } catch (err) {
      busyErr = err;
    }

    expect(busyErr).toBeInstanceOf(PdfRenderError);
    expect((busyErr as PdfRenderError).status).toBe(503);
    expect((busyErr as PdfRenderError).code).toBe("pdf_busy");

    // Release first 2 renders and verify slots return to 0
    for (const release of gates) release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.bytes).toEqual(FAKE_PDF_BYTES);
    expect(r2.bytes).toEqual(FAKE_PDF_BYTES);
    expect(r1.nonce).not.toBe(r2.nonce);
    expect(limiter.inFlight).toBe(0);
    expect(observedArgs.every((a) => a.includes("--host-resolver-rules=MAP * ~NOTFOUND"))).toBe(true);
  });

  test("returns 503 pdf_timeout and releases slot when runner exceeds timeoutMs", async () => {
    const limiter = new PdfSlotLimiter(2);
    const hangingRunner = (): Promise<Uint8Array> => new Promise(() => {});

    let err: unknown = null;
    try {
      await renderHtmlToPdf("<html><body>slow</body></html>", {
        enabled: true,
        limiter,
        runner: hangingRunner,
        timeoutMs: 40,
        tempBaseDir: join(tmpBase, "work"),
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(PdfRenderError);
    expect((err as PdfRenderError).status).toBe(503);
    expect((err as PdfRenderError).code).toBe("pdf_timeout");
    expect(limiter.inFlight).toBe(0);
  });

  test("throws 501 pdf_unavailable when Chromium is missing or module is disabled", async () => {
    await expect(
      renderHtmlToPdf("<html><body>hi</body></html>", {
        enabled: true,
        chromiumBin: null,
      }),
    ).rejects.toMatchObject({ status: 501, code: "pdf_unavailable" });

    await expect(
      renderHtmlToPdf("<html><body>hi</body></html>", {
        enabled: false,
      }),
    ).rejects.toMatchObject({ status: 501, code: "pdf_unavailable" });
  });
});

describe("handleExportPdfRequest (POST /api/export/pdf)", () => {
  test("returns graceful 501 when Chromium is not configured or module disabled", async () => {
    const req = new Request("http://127.0.0.1:31337/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Rapport", columns: ["A"], rows: [["1"]] }),
    });

    const respMissing = await handleExportPdfRequest(req, {
      enabled: true,
      chromiumBin: null,
    });
    expect(respMissing.status).toBe(501);
    const bodyMissing = (await respMissing.json()) as Record<string, unknown>;
    expect(bodyMissing.error).toBe("pdf_unavailable");
    expect(bodyMissing.code).toBe("pdf_unavailable");
    expect(bodyMissing.fallback).toBe("browser_print");

    const req2 = new Request("http://127.0.0.1:31337/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Rapport", columns: ["A"], rows: [["1"]] }),
    });
    const respDisabled = await handleExportPdfRequest(req2, { enabled: false });
    expect(respDisabled.status).toBe(501);
  });

  test("blocks POST /api/export/pdf with 403 in read-only mode", async () => {
    enableReadOnly(10, "tester");
    const req = new Request("http://127.0.0.1:31337/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Rapport", columns: ["A"], rows: [["1"]] }),
    });

    const resp = await handleExportPdfRequest(req, {
      enabled: true,
      runner: async () => FAKE_PDF_BYTES,
    });
    expect(resp.status).toBe(403);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.code).toBe("read_only_mode");
  });

  test("sanitizes HTML report and returns PDF with security headers", async () => {
    let capturedHtml = "";
    let capturedArgs: string[] = [];

    const req = new Request("http://127.0.0.1:31337/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Statusrapport <script>evil()</script>",
        filename: "../../unsafe/report name!.pdf",
        orientation: "landscape",
        columns: ["Felt", "Verdi"],
        rows: [["<b>OK</b>", 42]],
        html: '<p onclick="evil()">Hei</p><script>steal()</script><img src="https://evil.example/x.png"><a href="javascript:alert(1)">lenke</a>',
      }),
    });

    const resp = await handleExportPdfRequest(req, {
      enabled: true,
      tempBaseDir: join(tmpBase, "export"),
      runner: async (ctx) => {
        capturedHtml = ctx.html;
        capturedArgs = ctx.args;
        return FAKE_PDF_BYTES;
      },
    });

    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("application/pdf");
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp.headers.get("cache-control")).toBe("private, no-store");
    expect(resp.headers.get("content-disposition")).toBe('attachment; filename="unsafe-report-name.pdf"');

    // Verify sanitization and network isolation
    expect(capturedHtml).toContain("Hei");
    expect(capturedHtml).toContain("&lt;b&gt;OK&lt;/b&gt;");
    expect(capturedHtml).not.toContain("<script");
    expect(capturedHtml).not.toContain("onclick");
    expect(capturedHtml).not.toContain("javascript:");
    expect(capturedHtml).not.toContain("evil.example");
    expect(capturedHtml).toContain("A4 landscape");
    expect(capturedArgs).toContain("--host-resolver-rules=MAP * ~NOTFOUND");
  });

  test("sanitizeReportHtml and sanitizePdfFilename handle edge cases", () => {
    const clean = sanitizeReportHtml(
      '<div onerror="x()"><iframe src="http://x"></iframe><a href="javascript:void(0)">ok</a></div>',
    );
    expect(clean).not.toContain("onerror");
    expect(clean).not.toContain("<iframe");
    expect(clean).not.toContain("javascript:");
    expect(clean).toContain("ok");

    expect(sanitizePdfFilename(".../..")).toBe("lifeos-export.pdf");
    expect(sanitizePdfFilename("Min Rapport 2026")).toBe("Min-Rapport-2026.pdf");

    const doc = buildSanitizedReportDocument({
      title: "Test",
      sections: [{ heading: "H1", body: "Body & <tag>" }],
    });
    expect(doc).toContain("Body &amp; &lt;tag&gt;");
  });
});
