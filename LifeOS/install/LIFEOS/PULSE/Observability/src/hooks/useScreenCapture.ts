"use client";

import { useCallback, useEffect, useState } from "react";
import { safeLocalUrl } from "@/lib/palette/search-kit";

/** Maximum dimension (width or height) for captured screenshots so UI stays sharp and compact. */
export const MAX_CAPTURE_DIMENSION = 2560;
/** Switch from PNG to JPEG when PNG exceeds 8 MB so screenshots stay under the 10 MB upload limit. */
export const PNG_TO_JPEG_THRESHOLD_BYTES = 8 * 1024 * 1024;
/** Hard upload limit enforced by backend attachment validator. */
export const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
/** Settle delay after same-origin iframe finishes loading so charts/transitions render cleanly. */
export const IFRAME_SETTLE_MS = 1500;
/** Fallback settle delay when capturing user-selected screen/tab directly without iframe overlay. */
export const DIRECT_SETTLE_MS = 300;
/** Maximum wait time for same-origin iframe load event. */
export const IFRAME_LOAD_TIMEOUT_MS = 20_000;

interface ExtendedDisplayMediaOptions extends DisplayMediaStreamOptions {
  preferCurrentTab?: boolean;
  selfBrowserSurface?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
}

interface CaptureOverlayHandle {
  layer: HTMLDivElement;
  loaded: Promise<void>;
}

export interface UseScreenCaptureResult {
  /** True when the browser exposes `navigator.mediaDevices.getDisplayMedia`. */
  supported: boolean;
  /** True while a screen capture flow is in progress. */
  capturing: boolean;
  /** Human-readable error message from the latest failed capture attempt, or null. */
  error: string | null;
  clearError: () => void;
  /**
   * Capture a screenshot. If `localPath` is a valid same-origin route path (starting with `/`),
   * opens it in a fullscreen same-origin iframe and waits 1500ms after load before capturing.
   * Returns `null` if the user cancels the browser share prompt.
   */
  capture: (localPath?: string | null) => Promise<File | null>;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatCaptureTimestamp(now = new Date()): string {
  return (
    `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}` +
    `-${pad2(now.getHours())}${pad2(now.getMinutes())}`
  );
}

/** Scales width and height proportionally so neither exceeds `maxDim` (default 2560px). */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxDim = MAX_CAPTURE_DIMENSION,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(1, maxDim / width, maxDim / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function mountCaptureOverlay(safePath: string): CaptureOverlayHandle {
  const layer = document.createElement("div");
  layer.setAttribute("data-wish-capture-overlay", "true");
  layer.style.position = "fixed";
  layer.style.inset = "0";
  layer.style.zIndex = "9999";
  layer.style.background = "var(--bg)";
  layer.style.margin = "0";
  layer.style.padding = "0";

  const frame = document.createElement("iframe");
  frame.title = "Siden som tas skjermbilde av";
  frame.src = safePath;
  frame.style.width = "100%";
  frame.style.height = "100%";
  frame.style.border = "0";
  frame.style.display = "block";
  frame.style.background = "var(--bg)";

  layer.appendChild(frame);
  document.body.appendChild(layer);

  const loaded = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, IFRAME_LOAD_TIMEOUT_MS);
    frame.addEventListener("load", done, { once: true });
    frame.addEventListener("error", done, { once: true });
  });

  return { layer, loaded };
}

async function attachStreamToVideo(stream: MediaStream): Promise<HTMLVideoElement> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();

  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      video.addEventListener("loadeddata", done, { once: true });
      window.setTimeout(done, 3000);
    });
  }

  return video;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

async function renderFrameToFile(video: HTMLVideoElement): Promise<File | null> {
  if (video.videoWidth === 0 || video.videoHeight === 0) {
    throw new Error("Fant ingen aktiv videoramme å ta skjermbilde fra.");
  }

  const dims = computeScaledDimensions(video.videoWidth, video.videoHeight, MAX_CAPTURE_DIMENSION);
  const canvas = document.createElement("canvas");
  canvas.width = dims.width;
  canvas.height = dims.height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Nettleseren kunne ikke opprette tegneflate for skjermbilde.");
  }
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  const stamp = formatCaptureTimestamp();
  const png = await canvasToBlob(canvas, "image/png");
  if (png && png.size <= PNG_TO_JPEG_THRESHOLD_BYTES) {
    return new File([png], `skjermbilde-${stamp}.png`, { type: "image/png" });
  }

  const jpegHigh = await canvasToBlob(canvas, "image/jpeg", 0.9);
  if (jpegHigh && jpegHigh.size <= MAX_CAPTURE_BYTES) {
    return new File([jpegHigh], `skjermbilde-${stamp}.jpg`, { type: "image/jpeg" });
  }

  const jpegCompact = await canvasToBlob(canvas, "image/jpeg", 0.78);
  if (jpegCompact) {
    return new File([jpegCompact], `skjermbilde-${stamp}.jpg`, { type: "image/jpeg" });
  }

  return null;
}

export function useScreenCapture(): UseScreenCaptureResult {
  const [supported, setSupported] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const canCapture =
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function");
    setSupported(canCapture);
  }, []);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const capture = useCallback(async (localPath?: string | null): Promise<File | null> => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getDisplayMedia !== "function"
    ) {
      setError("Skjermbilde støttes ikke i denne nettleseren.");
      return null;
    }

    const safePath = localPath ? safeLocalUrl(localPath, "") : "";
    const useIframe = safePath.length > 0;

    setCapturing(true);
    setError(null);

    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;
    let overlay: CaptureOverlayHandle | null = null;

    try {
      if (useIframe) {
        overlay = mountCaptureOverlay(safePath);
      }

      const constraints: ExtendedDisplayMediaOptions = {
        video: { displaySurface: "browser" },
        audio: false,
        preferCurrentTab: useIframe,
        selfBrowserSurface: useIframe ? "include" : "exclude",
        surfaceSwitching: "exclude",
      };

      // Invoke immediately inside click gesture so user activation is preserved.
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      video = await attachStreamToVideo(stream);

      if (overlay) {
        await overlay.loaded;
        await waitMs(IFRAME_SETTLE_MS);
      } else {
        await waitMs(DIRECT_SETTLE_MS);
      }

      return await renderFrameToFile(video);
    } catch (err) {
      const errName = err instanceof Error ? err.name : "";
      if (errName === "NotAllowedError" || errName === "AbortError") {
        // User cancelled the browser share dialog — not an error.
        return null;
      }
      setError("Kunne ikke ta skjermbilde. Lim inn et bilde med Ctrl/⌘+V eller velg en fil.");
      return null;
    } finally {
      if (video) {
        try {
          video.pause();
          video.srcObject = null;
        } catch {
          // ignore cleanup failures
        }
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore track stop failures
          }
        }
      }
      if (overlay) {
        overlay.layer.remove();
      }
      setCapturing(false);
    }
  }, []);

  return {
    supported,
    capturing,
    error,
    clearError,
    capture,
  };
}

export default useScreenCapture;
