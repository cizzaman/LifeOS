#!/usr/bin/env python3
"""Lokal transkripsjon med NB-Whisper via faster-whisper eller mlx_whisper.

Brukes av LifeOS Voice Inbox (transcribe.ts). Returnerer alltid ren JSON pa stdout.
Diagnostikk og advarsler skrives kun til stderr.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import platform
import shutil
import subprocess
import sys
import wave
from pathlib import Path
from typing import Any


MLX_MODEL_MAP = {
    "NbAiLab/nb-whisper-tiny": "mlx-community/nb-whisper-tiny-mlx",
    "NbAiLab/nb-whisper-base": "mlx-community/nb-whisper-base-mlx",
    "NbAiLab/nb-whisper-small": "mlx-community/nb-whisper-small-mlx",
    "NbAiLab/nb-whisper-medium": "mlx-community/nb-whisper-medium-mlx",
    "NbAiLab/nb-whisper-large": "mlx-community/nb-whisper-large-mlx",
    "large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
}


def has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def detect_cuda_info() -> tuple[bool, str | None]:
    cuda_available = False
    gpu_name: str | None = None

    try:
        import ctranslate2  # type: ignore

        get_count = getattr(ctranslate2, "get_cuda_device_count", None)
        if callable(get_count) and get_count() > 0:
            cuda_available = True
    except Exception:
        pass

    if not cuda_available:
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                cuda_available = True
                gpu_name = torch.cuda.get_device_name(0)
        except Exception:
            pass

    if gpu_name is None and shutil.which("nvidia-smi"):
        try:
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
            ).strip()
            if out:
                gpu_name = out.splitlines()[0].strip()
        except Exception:
            pass

    return cuda_available, gpu_name


def wav_duration_seconds(path: Path) -> float:
    try:
        with wave.open(str(path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            if rate > 0:
                return round(frames / float(rate), 3)
    except Exception:
        pass
    return 0.0


def normalize_language(language: str | None) -> str | None:
    if not language:
        return None
    cleaned = language.strip().lower()
    if cleaned in ("", "auto", "none"):
        return None
    if cleaned in ("nb", "nn", "norwegian", "norsk"):
        return "no"
    return cleaned


def check_environment() -> dict[str, Any]:
    faster_ok = has_module("faster_whisper")
    mlx_ok = has_module("mlx_whisper")
    cuda_ok, gpu_name = detect_cuda_info()
    system = platform.system().lower()
    machine = platform.machine().lower()

    recommended = None
    if system == "darwin" and machine in ("arm64", "aarch64") and mlx_ok:
        recommended = "mlx_whisper"
    elif faster_ok:
        recommended = "faster-whisper"
    elif mlx_ok:
        recommended = "mlx_whisper"

    return {
        "python": sys.executable,
        "pythonVersion": platform.python_version(),
        "system": system,
        "machine": machine,
        "fasterWhisperAvailable": faster_ok,
        "mlxWhisperAvailable": mlx_ok,
        "cudaAvailable": cuda_ok,
        "gpuName": gpu_name,
        "recommendedBackend": recommended,
    }


def resolve_backend(requested: str) -> str:
    env = check_environment()
    if requested == "faster-whisper":
        if not env["fasterWhisperAvailable"]:
            raise RuntimeError(
                "faster-whisper er ikke installert i dette Python-miljoet."
            )
        return "faster-whisper"

    if requested == "mlx_whisper":
        if not env["mlxWhisperAvailable"]:
            raise RuntimeError(
                "mlx_whisper er ikke installert i dette Python-miljoet."
            )
        return "mlx_whisper"

    if env["recommendedBackend"]:
        return str(env["recommendedBackend"])

    raise RuntimeError(
        "Verken faster-whisper eller mlx_whisper er installert. "
        "Installer faster-whisper (Linux/CUDA/CPU) eller mlx-whisper (macOS Apple Silicon)."
    )


def transcribe_faster_whisper(
    input_path: Path,
    model_name: str,
    language: str | None,
    device: str,
    compute_type: str,
    beam_size: int,
) -> dict[str, Any]:
    from faster_whisper import WhisperModel  # type: ignore

    cuda_ok, _ = detect_cuda_info()

    target_device = device
    if target_device == "auto":
        target_device = "cuda" if cuda_ok else "cpu"

    target_compute = compute_type
    if target_compute == "auto":
        target_compute = "float16" if target_device == "cuda" else "int8"

    def run_once(dev: str, ctype: str) -> dict[str, Any]:
        model = WhisperModel(model_name, device=dev, compute_type=ctype)
        segments_iter, info = model.transcribe(
            str(input_path),
            language=language,
            beam_size=beam_size,
            vad_filter=True,
            condition_on_previous_text=True,
        )

        segments: list[dict[str, Any]] = []
        parts: list[str] = []
        for seg in segments_iter:
            seg_text = (seg.text or "").strip()
            if not seg_text:
                continue
            segments.append(
                {
                    "start": round(float(seg.start), 3),
                    "end": round(float(seg.end), 3),
                    "text": seg_text,
                }
            )
            parts.append(seg_text)

        duration = float(getattr(info, "duration", 0.0) or 0.0)
        if duration <= 0.0:
            duration = wav_duration_seconds(input_path)

        detected_lang = getattr(info, "language", None) or language or "no"

        return {
            "text": " ".join(parts).strip(),
            "language": str(detected_lang),
            "durationSeconds": round(duration, 3),
            "segments": segments,
            "model": model_name,
            "backend": f"faster-whisper:{dev}:{ctype}",
        }

    try:
        return run_once(target_device, target_compute)
    except Exception as exc:
        if target_device == "cuda" and device == "auto":
            print(
                f"Advarsel: CUDA-transkripsjon feilet ({exc}); faller tilbake til CPU int8.",
                file=sys.stderr,
            )
            return run_once("cpu", "int8")
        raise


def transcribe_mlx_whisper(
    input_path: Path,
    model_name: str,
    language: str | None,
) -> dict[str, Any]:
    import mlx_whisper  # type: ignore

    resolved_model = MLX_MODEL_MAP.get(model_name, model_name)
    kwargs: dict[str, Any] = {"path_or_hf_repo": resolved_model}
    if language:
        kwargs["language"] = language

    result = mlx_whisper.transcribe(str(input_path), **kwargs)
    raw_segments = result.get("segments") or []

    segments: list[dict[str, Any]] = []
    for seg in raw_segments:
        seg_text = str(seg.get("text", "")).strip()
        if not seg_text:
            continue
        segments.append(
            {
                "start": round(float(seg.get("start", 0.0)), 3),
                "end": round(float(seg.get("end", 0.0)), 3),
                "text": seg_text,
            }
        )

    duration = wav_duration_seconds(input_path)
    if duration <= 0.0 and segments:
        duration = float(segments[-1]["end"])

    text = str(result.get("text", "")).strip()
    if not text and segments:
        text = " ".join(s["text"] for s in segments).strip()

    detected_lang = str(result.get("language") or language or "no")

    return {
        "text": text,
        "language": detected_lang,
        "durationSeconds": round(duration, 3),
        "segments": segments,
        "model": resolved_model,
        "backend": "mlx_whisper:apple-silicon",
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Lokal NB-Whisper transkripsjon for LifeOS Voice Inbox."
    )
    parser.add_argument("--input", type=str, help="Sti til 16 kHz mono WAV-fil.")
    parser.add_argument(
        "--backend",
        choices=["auto", "faster-whisper", "mlx_whisper"],
        default="auto",
    )
    parser.add_argument(
        "--model",
        type=str,
        default="NbAiLab/nb-whisper-medium",
    )
    parser.add_argument("--language", type=str, default="auto")
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default="auto",
    )
    parser.add_argument(
        "--compute-type",
        choices=["auto", "float16", "int8", "int8_float16", "float32"],
        default="auto",
    )
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Sjekk tilgjengelige backends og skriv JSON til stdout.",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    # Sikre at HuggingFace cache holdes i ~/.cache og ikke i /tmp.
    os.environ.setdefault("HF_HOME", str(Path.home() / ".cache" / "huggingface"))

    args = parse_args(argv)

    if args.check:
        print(json.dumps(check_environment(), ensure_ascii=False))
        return 0

    if not args.input:
        print("Feil: --input er pakrevd nar --check ikke brukes.", file=sys.stderr)
        return 2

    input_path = Path(args.input).expanduser().resolve()
    if not input_path.is_file():
        print(f"Feil: Finner ikke lydfilen {input_path}", file=sys.stderr)
        return 2

    language = normalize_language(args.language)

    try:
        backend = resolve_backend(args.backend)
        if backend == "faster-whisper":
            result = transcribe_faster_whisper(
                input_path=input_path,
                model_name=args.model,
                language=language,
                device=args.device,
                compute_type=args.compute_type,
                beam_size=args.beam_size,
            )
        else:
            result = transcribe_mlx_whisper(
                input_path=input_path,
                model_name=args.model,
                language=language,
            )
    except Exception as exc:
        print(f"Transkripsjonsfeil: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
