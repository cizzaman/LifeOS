#!/usr/bin/env python3
"""
preroll_audio.py

Lightweight rolling PCM ring-buffer daemon and one-shot recorder for LifeOS
DictationPreroll. Captures continuous 16 kHz mono 16-bit PCM audio in memory
(~32 KB/sec) so the last `preroll_ms` (default 350 ms) before a pedal or hotkey
press are stitched seamlessly ahead of the live recording.

All sockets and recordings live under ~/.cache/lifeos-dictation/ (never /tmp).
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path
from typing import Any

SAMPLE_RATE = 16000
CHANNELS = 1
SAMPLE_WIDTH_BYTES = 2  # 16-bit signed little-endian PCM
BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * SAMPLE_WIDTH_BYTES
FRAME_CHUNK_BYTES = 640  # 20 ms chunks at 16 kHz mono s16le


def default_cache_dir() -> Path:
    home = Path(os.environ.get("HOME") or str(Path.home()))
    return home / ".cache" / "lifeos-dictation"


def ensure_safe_cache_dir(cache_dir: Path) -> Path:
    resolved = cache_dir.expanduser().resolve()
    if str(resolved) == "/tmp" or str(resolved).startswith("/tmp/"):
        raise ValueError("cache_dir must not reside under /tmp; use ~/.cache/lifeos-dictation")
    resolved.mkdir(parents=True, exist_ok=True)
    return resolved


def detect_capture_command(preferred_device: str | None = None) -> tuple[str, list[str]] | None:
    """Detect the fastest native PCM audio capture command for the current OS."""
    system = platform.system().lower()

    if system == "linux":
        pw_record = shutil.which("pw-record")
        if pw_record:
            cmd = [
                pw_record,
                "--format=s16",
                f"--rate={SAMPLE_RATE}",
                f"--channels={CHANNELS}",
            ]
            if preferred_device:
                cmd.extend(["--target", preferred_device])
            cmd.append("-")
            return ("pw-record", cmd)

        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            device = preferred_device or "default"
            cmd = [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "pulse",
                "-i",
                device,
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                str(CHANNELS),
                "-f",
                "s16le",
                "-",
            ]
            return ("ffmpeg-pulse", cmd)
        return None

    if system == "darwin":
        sox = shutil.which("sox")
        if sox:
            cmd = [
                sox,
                "-q",
                "-d",
                "-t",
                "raw",
                "-r",
                str(SAMPLE_RATE),
                "-c",
                str(CHANNELS),
                "-b",
                "16",
                "-e",
                "signed-integer",
                "-",
            ]
            return ("sox-coreaudio", cmd)

        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            device = preferred_device or ":0"
            cmd = [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "avfoundation",
                "-i",
                device,
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                str(CHANNELS),
                "-f",
                "s16le",
                "-",
            ]
            return ("ffmpeg-avfoundation", cmd)
        return None

    return None


def stitch_preroll_wav(
    preroll_pcm: bytes,
    live_pcm: bytes,
    output_path: Path,
    sample_rate: int = SAMPLE_RATE,
    channels: int = CHANNELS,
    sample_width: int = SAMPLE_WIDTH_BYTES,
) -> dict[str, Any]:
    """Write preroll + live PCM bytes atomically into a standard WAV file."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    frame_size = channels * sample_width
    aligned_preroll = preroll_pcm[: len(preroll_pcm) - (len(preroll_pcm) % frame_size)]
    aligned_live = live_pcm[: len(live_pcm) - (len(live_pcm) % frame_size)]
    combined = aligned_preroll + aligned_live

    tmp_path = output_path.with_suffix(f"{output_path.suffix}.{os.getpid()}.tmp")
    with wave.open(str(tmp_path), "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(sample_width)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(combined)
    os.replace(tmp_path, output_path)

    bytes_per_sec = sample_rate * frame_size
    preroll_ms = int((len(aligned_preroll) / bytes_per_sec) * 1000) if bytes_per_sec else 0
    total_ms = int((len(combined) / bytes_per_sec) * 1000) if bytes_per_sec else 0
    return {
        "output": str(output_path),
        "bytes": len(combined),
        "preroll_ms": preroll_ms,
        "duration_ms": total_ms,
    }


class RollingPcmBuffer:
    """Fixed-duration ring buffer of raw PCM chunks."""

    def __init__(self, ring_seconds: float = 2.0) -> None:
        self.max_bytes = max(FRAME_CHUNK_BYTES, int(ring_seconds * BYTES_PER_SECOND))
        self._chunks: collections.deque[bytes] = collections.deque()
        self._size = 0

    def push(self, chunk: bytes) -> None:
        if not chunk:
            return
        self._chunks.append(chunk)
        self._size += len(chunk)
        while self._size > self.max_bytes and self._chunks:
            dropped = self._chunks.popleft()
            self._size -= len(dropped)

    def snapshot(self, preroll_ms: int) -> bytes:
        if preroll_ms <= 0 or not self._chunks:
            return b""
        wanted_bytes = int((preroll_ms / 1000.0) * BYTES_PER_SECOND)
        frame_size = CHANNELS * SAMPLE_WIDTH_BYTES
        wanted_bytes -= wanted_bytes % frame_size
        data = b"".join(self._chunks)
        if len(data) <= wanted_bytes:
            return data
        return data[-wanted_bytes:]

    def clear(self) -> None:
        self._chunks.clear()
        self._size = 0

    @property
    def buffered_ms(self) -> int:
        return int((self._size / BYTES_PER_SECOND) * 1000)


class PrerollDaemon:
    """Maintains a live rolling PCM buffer and serves start/stop/cancel over a UNIX socket."""

    def __init__(
        self,
        cache_dir: Path,
        socket_path: Path,
        ring_seconds: float = 2.0,
        preferred_device: str | None = None,
    ) -> None:
        self.cache_dir = ensure_safe_cache_dir(cache_dir)
        self.socket_path = socket_path
        self.ring = RollingPcmBuffer(ring_seconds=ring_seconds)
        self.preferred_device = preferred_device

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._recording = False
        self._active_output: Path | None = None
        self._active_preroll: bytes = b""
        self._active_live: list[bytes] = []
        self._source_name = "none"
        self._capture_proc: subprocess.Popen[bytes] | None = None

    def _capture_loop(self) -> None:
        while not self._stop_event.is_set():
            detected = detect_capture_command(self.preferred_device)
            if not detected:
                self._source_name = "unavailable"
                time.sleep(2.0)
                continue

            source_name, cmd = detected
            self._source_name = source_name
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                )
                self._capture_proc = proc
                stdout = proc.stdout
                if stdout is None:
                    time.sleep(1.0)
                    continue

                while not self._stop_event.is_set():
                    chunk = stdout.read(FRAME_CHUNK_BYTES)
                    if not chunk:
                        break
                    with self._lock:
                        self.ring.push(chunk)
                        if self._recording:
                            self._active_live.append(chunk)
            except OSError:
                time.sleep(1.0)
            finally:
                if self._capture_proc is not None:
                    try:
                        self._capture_proc.terminate()
                        self._capture_proc.wait(timeout=1.0)
                    except Exception:
                        try:
                            self._capture_proc.kill()
                        except Exception:
                            pass
                    self._capture_proc = None

            if not self._stop_event.is_set():
                time.sleep(0.5)

    def handle_command(self, request: dict[str, Any]) -> dict[str, Any]:
        cmd = str(request.get("cmd", "")).strip().lower()

        if cmd in ("ping", "status"):
            with self._lock:
                return {
                    "ok": True,
                    "recording": self._recording,
                    "buffered_ms": self.ring.buffered_ms,
                    "source": self._source_name,
                    "output": str(self._active_output) if self._active_output else None,
                }

        if cmd == "start":
            preroll_ms = int(request.get("preroll_ms", 350))
            raw_output = request.get("output")
            if raw_output:
                output_path = Path(str(raw_output)).expanduser().resolve()
            else:
                output_path = self.cache_dir / f"dictation-{int(time.time() * 1000)}.wav"

            if str(output_path) == "/tmp" or str(output_path).startswith("/tmp/"):
                return {"ok": False, "error": "output path must not be under /tmp"}

            with self._lock:
                self._active_preroll = self.ring.snapshot(preroll_ms)
                self._active_live = []
                self._active_output = output_path
                self._recording = True
                captured_preroll_ms = int((len(self._active_preroll) / BYTES_PER_SECOND) * 1000)

            return {
                "ok": True,
                "recording": True,
                "output": str(output_path),
                "preroll_ms": captured_preroll_ms,
                "source": self._source_name,
            }

        if cmd == "stop":
            with self._lock:
                if not self._recording or self._active_output is None:
                    return {"ok": False, "error": "not currently recording"}
                preroll_bytes = self._active_preroll
                live_bytes = b"".join(self._active_live)
                output_path = self._active_output
                self._recording = False
                self._active_preroll = b""
                self._active_live = []
                self._active_output = None

            result = stitch_preroll_wav(preroll_bytes, live_bytes, output_path)
            return {"ok": True, **result}

        if cmd == "cancel":
            with self._lock:
                was_recording = self._recording
                self._recording = False
                self._active_preroll = b""
                self._active_live = []
                self._active_output = None
            return {"ok": True, "cancelled": was_recording}

        return {"ok": False, "error": f"unknown command: {cmd}"}

    def serve_forever(self) -> None:
        if self.socket_path.exists():
            try:
                self.socket_path.unlink()
            except OSError:
                pass

        capture_thread = threading.Thread(target=self._capture_loop, daemon=True)
        capture_thread.start()

        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(str(self.socket_path))
        os.chmod(self.socket_path, 0o600)
        server.listen(16)
        server.settimeout(0.5)

        def _handle_sig(_signum: int, _frame: Any) -> None:
            self._stop_event.set()

        signal.signal(signal.SIGTERM, _handle_sig)
        signal.signal(signal.SIGINT, _handle_sig)

        try:
            while not self._stop_event.is_set():
                try:
                    conn, _ = server.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break

                with conn:
                    conn.settimeout(2.0)
                    raw = b""
                    while b"\n" not in raw and len(raw) < 65536:
                        part = conn.recv(4096)
                        if not part:
                            break
                        raw += part
                    try:
                        req = json.loads(raw.decode("utf-8").strip() or "{}")
                        resp = self.handle_command(req)
                    except Exception as exc:
                        resp = {"ok": False, "error": str(exc)}
                    conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
        finally:
            self._stop_event.set()
            server.close()
            if self.socket_path.exists():
                try:
                    self.socket_path.unlink()
                except OSError:
                    pass
            if self._capture_proc is not None:
                try:
                    self._capture_proc.terminate()
                except Exception:
                    pass


def send_socket_command(socket_path: Path, payload: dict[str, Any], timeout: float = 2.0) -> dict[str, Any]:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(timeout)
    try:
        client.connect(str(socket_path))
        client.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        raw = b""
        while b"\n" not in raw:
            chunk = client.recv(4096)
            if not chunk:
                break
            raw += chunk
        return json.loads(raw.decode("utf-8").strip() or "{}")
    finally:
        client.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LifeOS DictationPreroll audio daemon and CLI")
    parser.add_argument(
        "--cache-dir",
        default=str(default_cache_dir()),
        help="Cache directory for socket and WAV clips (default: ~/.cache/lifeos-dictation)",
    )
    parser.add_argument(
        "--socket",
        default=None,
        help="Path to UNIX socket (default: <cache-dir>/preroll.sock)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    serve_p = sub.add_parser("serve", help="Run rolling PCM ring-buffer daemon")
    serve_p.add_argument("--ring-seconds", type=float, default=2.0)
    serve_p.add_argument("--device", default=None)

    sub.add_parser("ping", help="Check if preroll daemon is alive")
    sub.add_parser("status", help="Inspect daemon ring-buffer status")

    start_p = sub.add_parser("start", help="Start recording with preroll prefix")
    start_p.add_argument("--preroll-ms", type=int, default=350)
    start_p.add_argument("--output", default=None)

    sub.add_parser("stop", help="Stop recording and write WAV output")
    sub.add_parser("cancel", help="Cancel recording without writing output")

    args = parser.parse_args(argv)
    cache_dir = ensure_safe_cache_dir(Path(args.cache_dir))
    socket_path = Path(args.socket).expanduser().resolve() if args.socket else cache_dir / "preroll.sock"

    if args.command == "serve":
        daemon = PrerollDaemon(
            cache_dir=cache_dir,
            socket_path=socket_path,
            ring_seconds=args.ring_seconds,
            preferred_device=args.device,
        )
        daemon.serve_forever()
        return 0

    payload: dict[str, Any] = {"cmd": args.command}
    if args.command == "start":
        payload["preroll_ms"] = args.preroll_ms
        if args.output:
            payload["output"] = args.output

    try:
        resp = send_socket_command(socket_path, payload)
        print(json.dumps(resp))
        return 0 if resp.get("ok") else 1
    except OSError as exc:
        print(json.dumps({"ok": False, "error": f"preroll daemon unreachable: {exc}"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
