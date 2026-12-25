#!/usr/bin/env python3
"""
linux/transcribe_whisper.py

Local GPU-accelerated speech-to-text transcription helper for LifeOS Dictation
on Linux / Omarchy. Uses faster-whisper with NbAiLab/nb-whisper-medium by
default and automatically falls back from CUDA float16 to CPU int8 if CUDA is
unavailable.

All model caches remain under ~/.cache/ (never /tmp).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any


def resolve_cache_dir() -> Path:
    home = Path(os.environ.get("HOME") or str(Path.home()))
    cache_dir = Path(os.environ.get("HF_HOME") or (home / ".cache" / "huggingface"))
    cache_dir.mkdir(parents=True, exist_ok=True)
    return cache_dir


def transcribe_audio(
    audio_path: Path,
    model_id: str = "NbAiLab/nb-whisper-medium",
    language: str | None = "no",
    device: str = "auto",
    compute_type: str = "auto",
    beam_size: int = 5,
    vad_filter: bool = True,
) -> dict[str, Any]:
    if not audio_path.is_file():
        return {"ok": False, "error": f"audio file not found: {audio_path}"}

    try:
        from faster_whisper import WhisperModel  # type: ignore[import-not-found]
    except ImportError as exc:
        return {
            "ok": False,
            "error": (
                f"faster-whisper not installed ({exc}). "
                "Run with ~/.local/share/lifeos-voice-inbox/.venv/bin/python3 or via: "
                "uv run --with faster-whisper --with 'av<16' python3 transcribe_whisper.py ..."
            ),
        }

    cache_dir = resolve_cache_dir()
    started = time.monotonic()

    chosen_device = device
    chosen_compute = compute_type
    if chosen_device == "auto":
        chosen_device = "cuda"
    if chosen_compute == "auto":
        chosen_compute = "float16" if chosen_device == "cuda" else "int8"

    model: Any = None
    try:
        model = WhisperModel(
            model_id,
            device=chosen_device,
            compute_type=chosen_compute,
            download_root=str(cache_dir),
        )
    except Exception:
        if chosen_device != "cpu":
            chosen_device = "cpu"
            chosen_compute = "int8"
            model = WhisperModel(
                model_id,
                device=chosen_device,
                compute_type=chosen_compute,
                download_root=str(cache_dir),
            )
        else:
            raise

    lang_arg = None if (not language or language == "auto") else language
    segments, info = model.transcribe(
        str(audio_path),
        language=lang_arg,
        beam_size=beam_size,
        vad_filter=vad_filter,
        condition_on_previous_text=False,
    )

    parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
    transcript = " ".join(parts).strip()
    elapsed_ms = int((time.monotonic() - started) * 1000)

    return {
        "ok": True,
        "text": transcript,
        "language": getattr(info, "language", lang_arg or "unknown"),
        "duration_s": round(float(getattr(info, "duration", 0.0)), 3),
        "elapsed_ms": elapsed_ms,
        "device": chosen_device,
        "compute_type": chosen_compute,
        "model": model_id,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Transcribe WAV audio locally using faster-whisper")
    parser.add_argument("--audio", required=True, help="Path to 16 kHz WAV recording")
    parser.add_argument("--model", default="NbAiLab/nb-whisper-medium")
    parser.add_argument("--language", default="no", help="ISO language code or 'auto'")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    parser.add_argument("--compute-type", default="auto")
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument("--no-vad", action="store_true")
    args = parser.parse_args(argv)

    result = transcribe_audio(
        audio_path=Path(args.audio).expanduser().resolve(),
        model_id=args.model,
        language=args.language,
        device=args.device,
        compute_type=args.compute_type,
        beam_size=args.beam_size,
        vad_filter=not args.no_vad,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
