#!/usr/bin/env python3
"""
Local audio transcription runner for LifeOS Tex / Relay.

Uses faster-whisper (CTranslate2) on NVIDIA CUDA (for example an RTX 4070 Ti)
or CPU fallback. Audio stays 100% local and all temporary WAV conversions are written
under ~/.cache/lifeos-relay/audio/ (never /tmp).

Examples:
  uv run --with faster-whisper nb_whisper_runner.py --input voice.ogg
  python3 nb_whisper_runner.py --input voice.caf --model NbAiLab/nb-whisper-medium --language auto
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

# Official NbAiLab/nb-whisper-{small,medium,large} repos already include CTranslate2
# model.bin at the repo root (the -ct2 suffix repos return 404 on HuggingFace).
MODEL_ALIASES: dict[str, str] = {
    "NbAiLab/nb-whisper-medium": "NbAiLab/nb-whisper-medium",
    "NbAiLab/nb-whisper-large": "NbAiLab/nb-whisper-large",
    "NbAiLab/nb-whisper-small": "NbAiLab/nb-whisper-small",
    "nb-whisper-medium": "NbAiLab/nb-whisper-medium",
    "nb-whisper-large": "NbAiLab/nb-whisper-large",
    "nb-whisper-small": "NbAiLab/nb-whisper-small",
}

NATIVE_WAV_EXTENSIONS = {".wav"}


def resolve_cache_dir(raw_cache_dir: str | None) -> Path:
    base = raw_cache_dir or os.environ.get("LIFEOS_RELAY_CACHE_DIR") or "~/.cache/lifeos-relay"
    path = Path(base).expanduser().resolve()
    (path / "audio").mkdir(parents=True, exist_ok=True)
    (path / "models").mkdir(parents=True, exist_ok=True)
    return path


def has_cuda_gpu() -> bool:
    try:
        import ctranslate2  # type: ignore

        if hasattr(ctranslate2, "get_cuda_device_count"):
            return int(ctranslate2.get_cuda_device_count()) > 0
    except Exception:
        pass

    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return False
    try:
        res = subprocess.run(
            [nvidia_smi, "-L"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
        return res.returncode == 0 and bool(res.stdout.strip())
    except Exception:
        return False


def resolve_device_and_compute(requested_device: str) -> tuple[str, str]:
    device = requested_device.lower().strip()
    if device == "auto":
        device = "cuda" if has_cuda_gpu() else "cpu"
    if device == "cuda":
        return "cuda", "float16"
    return "cpu", "int8"


def convert_to_wav_16k(input_path: Path, audio_cache_dir: Path) -> tuple[Path, bool]:
    """
    Convert any audio format (.caf, .ogg, .m4a, .opus, .mp3, .webm, etc.)
    into 16kHz mono 16-bit PCM WAV inside ~/.cache/lifeos-relay/audio/.
    Returns (wav_path, should_delete_after).
    """
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        if input_path.suffix.lower() in NATIVE_WAV_EXTENSIONS:
            return input_path, False
        raise RuntimeError(
            "ffmpeg is required to convert audio notes (.caf/.ogg/.m4a/.opus/.mp3) to 16kHz WAV."
        )

    out_path = audio_cache_dir / f"tx-{uuid.uuid4().hex[:12]}.wav"
    cmd = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(input_path),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-sample_fmt",
        "s16",
        str(out_path),
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if res.returncode != 0 or not out_path.exists():
        err = res.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg conversion failed for {input_path}: {err}")
    return out_path, True


def resolve_model_name(requested_model: str) -> str:
    cleaned = requested_model.strip()
    return MODEL_ALIASES.get(cleaned, cleaned)


def transcribe(
    input_path: Path,
    model_name: str,
    language: str,
    requested_device: str,
    cache_dir: Path,
) -> dict[str, object]:
    if not input_path.exists():
        raise FileNotFoundError(f"Audio file not found: {input_path}")

    try:
        from faster_whisper import WhisperModel  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "faster-whisper is not installed. Run via `uv run --with faster-whisper` "
            "or install it into ~/.cache/lifeos-relay/venv."
        ) from exc

    wav_path, cleanup = convert_to_wav_16k(input_path, cache_dir / "audio")
    device, compute_type = resolve_device_and_compute(requested_device)
    resolved_model = resolve_model_name(model_name)

    try:
        try:
            model = WhisperModel(
                resolved_model,
                device=device,
                compute_type=compute_type,
                download_root=str(cache_dir / "models"),
            )
        except Exception as primary_err:
            # If a custom CT2 alias fails (for example offline or unavailable repo),
            # try the original name or fall back to standard medium model.
            fallback_candidates = [m for m in (model_name, "medium") if m != resolved_model]
            model = None
            last_err: Exception = primary_err
            for candidate in fallback_candidates:
                try:
                    model = WhisperModel(
                        candidate,
                        device=device,
                        compute_type=compute_type,
                        download_root=str(cache_dir / "models"),
                    )
                    resolved_model = candidate
                    break
                except Exception as err:
                    last_err = err
            if model is None:
                raise last_err

        lang_arg = None if language == "auto" else language
        segments, info = model.transcribe(
            str(wav_path),
            language=lang_arg,
            beam_size=5,
            vad_filter=True,
        )
        parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
        text = " ".join(parts).strip()

        return {
            "text": text,
            "language": getattr(info, "language", lang_arg or "unknown"),
            "language_probability": round(float(getattr(info, "language_probability", 0.0)), 4),
            "duration_seconds": round(float(getattr(info, "duration", 0.0)), 3),
            "model": resolved_model,
            "device": device,
            "backend": "faster-whisper",
        }
    finally:
        if cleanup:
            try:
                wav_path.unlink(missing_ok=True)
            except OSError:
                pass


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Local faster-whisper / NB-Whisper transcription runner for LifeOS Relay."
    )
    parser.add_argument("--input", required=True, help="Path to local audio file")
    parser.add_argument(
        "--model",
        default="NbAiLab/nb-whisper-medium",
        help="Whisper model ID (default: NbAiLab/nb-whisper-medium)",
    )
    parser.add_argument(
        "--language",
        default="auto",
        choices=["auto", "no", "en"],
        help="Language code or auto-detect (default: auto)",
    )
    parser.add_argument(
        "--device",
        default="auto",
        choices=["auto", "cuda", "cpu"],
        help="Execution device (default: auto)",
    )
    parser.add_argument(
        "--cache-dir",
        default=None,
        help="Cache directory for models and temporary WAV files (default: ~/.cache/lifeos-relay)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    try:
        cache_dir = resolve_cache_dir(args.cache_dir)
        result = transcribe(
            input_path=Path(args.input).expanduser().resolve(),
            model_name=args.model,
            language=args.language,
            requested_device=args.device,
            cache_dir=cache_dir,
        )
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0
    except Exception as exc:
        sys.stderr.write(f"[nb_whisper_runner] {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
