#!/usr/bin/env python3
"""Local image-processing service for the texture-catalog normal-map loop."""
from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PureWindowsPath
from typing import Iterator
from urllib.parse import urlparse

import numpy as np
from PIL import Image, ImageEnhance, ImageFilter, UnidentifiedImageError

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
TEXTURES = REPO / "textures"
DEEPBUMP = REPO / "tools" / "DeepBump"
DEEPBUMP_CLI = DEEPBUMP / "cli.py"
DEEPBUMP_PYTHON = DEEPBUMP / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
OUTPUT_ROOT = HERE / "normal-loop-output"
EXPORTS_ROOT = HERE / "exports"
EXPORT_ID_PATTERN = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}_[A-Za-z0-9._-]{1,100}\.zip$")
PRESETS_FILE = HERE / "normal-presets.json"
MAX_UPLOAD_BYTES = 32 * 1024 * 1024
MAX_JSON_BYTES = 46 * 1024 * 1024
MAX_MANIFEST_BYTES = 4 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
MAX_PREVIEW_SIZE = 4096
MAX_ROUNDS = 999
PREVIEW_LIGHT_DIRECTIONS = ((0.78, -0.52, 0.35), (-0.78, 0.52, 0.35))

DEFAULT_PARAMETERS = {
    "overlap": "MEDIUM",
    "contrast": 1.0,
    "brightness": 1.0,
    "grayscale": 0.0,
    "pre_blur": 0.0,
    "normal_strength": 1.0,
    "normal_blur": 0.0,
    "detail": 0.0,
}
PARAMETER_LIMITS = {
    "contrast": (0.5, 1.8),
    "brightness": (0.6, 1.4),
    "grayscale": (0.0, 1.0),
    "pre_blur": (0.0, 3.0),
    "normal_strength": (0.25, 2.0),
    "normal_blur": (0.0, 2.0),
    "detail": (0.0, 1.0),
}
OVERLAPS = ("SMALL", "MEDIUM", "LARGE")


def _preset(overlap: str, *values: float) -> dict[str, float | str]:
    return dict(zip(DEFAULT_PARAMETERS, (overlap, *(float(value) for value in values))))


# Settings picked by eye. Order: contrast, brightness, grayscale, pre_blur, normal_strength, normal_blur, detail.
BUILT_IN_PRESETS = {
    "Default": dict(DEFAULT_PARAMETERS),
    "Rocky A": _preset("MEDIUM", 1.5, 1.1, 0.8, 0, 0.5, 0, 0.5),
    "Rocky B": _preset("SMALL", 1, 1, 0, 0, 0.8, 0.1, 1),
    "Earth": _preset("SMALL", 1.1, 0.9, 0.8, 0.2, 1.2, 0.5, 1),
    "Gravel A": _preset("SMALL", 1.2, 0.6, 0.5, 0.2, 0.8, 0.4, 0.6),
    "Gravel B": _preset("MEDIUM", 1.15, 0.85, 0, 0, 0.85, 0.05, 1),
}


class RequestError(ValueError):
    """An invalid client request that should be returned as a 4xx response."""


class GenerationCancelled(Exception):
    """Raised when a client cancels an active DeepBump request."""


_active_jobs: dict[str, dict[str, object]] = {}
_active_jobs_lock = threading.Lock()


def validate_parameters(
    proposed: object, fallback: object | None = None
) -> tuple[dict[str, float | str], list[str]]:
    """Return bounded parameters and warnings; unknown/bad values never reach DeepBump."""
    warnings: list[str] = []
    base = dict(DEFAULT_PARAMETERS)
    if isinstance(fallback, dict):
        for key in DEFAULT_PARAMETERS:
            value = fallback.get(key)
            if key == "overlap" and isinstance(value, str) and value.upper() in OVERLAPS:
                base[key] = value.upper()
            elif key in PARAMETER_LIMITS and isinstance(value, (int, float)) and not isinstance(value, bool):
                low, high = PARAMETER_LIMITS[key]
                if math.isfinite(float(value)):
                    base[key] = min(high, max(low, float(value)))

    if proposed is None:
        proposed = {}
    if not isinstance(proposed, dict):
        warnings.append("parameters must be an object; previous valid values were retained")
        return base, warnings

    for key in proposed:
        if key not in DEFAULT_PARAMETERS:
            warnings.append(f"unknown parameter {key!r} was ignored")

    result = dict(base)
    for key in DEFAULT_PARAMETERS:
        if key not in proposed:
            continue
        value = proposed[key]
        if key == "overlap":
            if isinstance(value, str) and value.upper() in OVERLAPS:
                result[key] = value.upper()
            else:
                warnings.append(f"invalid overlap {value!r}; retained {base[key]}")
            continue

        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
            warnings.append(f"invalid {key} value {value!r}; retained {base[key]}")
            continue
        low, high = PARAMETER_LIMITS[key]
        bounded = min(high, max(low, float(value)))
        if bounded != float(value):
            warnings.append(f"{key} value {value!r} was clamped to {bounded}")
        result[key] = bounded

    return result, warnings


def validate_run_id(value: object | None) -> str:
    if value is None:
        return str(uuid.uuid4())
    if not isinstance(value, str):
        raise RequestError("runId must be a UUID")
    try:
        return str(uuid.UUID(value))
    except (ValueError, AttributeError) as exc:
        raise RequestError("runId must be a UUID") from exc


def validate_job_id(value: object | None) -> str:
    if value is None:
        return str(uuid.uuid4())
    if not isinstance(value, str):
        raise RequestError("jobId must be a UUID")
    try:
        return str(uuid.UUID(value))
    except (ValueError, AttributeError) as exc:
        raise RequestError("jobId must be a UUID") from exc


def safe_run_directory(
    run_id: object,
    output_root: Path = OUTPUT_ROOT,
    texture_root: Path = TEXTURES,
) -> Path:
    """Resolve one UUID-scoped run directory and reject output inside source textures."""
    normalized_id = validate_run_id(run_id)
    root = output_root.resolve()
    textures = texture_root.resolve()
    try:
        root.relative_to(textures)
    except ValueError:
        pass
    else:
        raise RequestError("normal-loop output must not be inside the source texture directory")
    run_dir = (root / normalized_id).resolve()
    try:
        run_dir.relative_to(root)
    except ValueError as exc:
        raise RequestError("run output path escapes the configured output directory") from exc
    return run_dir


def runtime_status(
    cli_path: Path = DEEPBUMP_CLI,
    python_path: Path = DEEPBUMP_PYTHON,
) -> dict[str, object]:
    missing = [str(path) for path in (cli_path, python_path) if not path.is_file()]
    return {
        "available": not missing,
        "missing": missing,
        "cli": str(cli_path),
        "python": str(python_path),
        "message": "DeepBump runtime is ready" if not missing else "DeepBump prerequisites are missing",
    }


def decode_upload(value: object, name: str) -> bytes:
    if not isinstance(value, str):
        raise RequestError(f"{name} must be a base64-encoded image")
    encoded = value
    if value.startswith("data:"):
        header, separator, encoded = value.partition(",")
        if not separator or ";base64" not in header.casefold():
            raise RequestError(f"{name} must be a base64 data URL")
    if len(encoded) > ((MAX_UPLOAD_BYTES + 2) // 3) * 4 + 8:
        raise RequestError(f"{name} exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB upload limit")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise RequestError(f"{name} is not valid base64") from exc
    if not data:
        raise RequestError(f"{name} is empty")
    if len(data) > MAX_UPLOAD_BYTES:
        raise RequestError(f"{name} exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB upload limit")
    return data


def safe_filename(value: object) -> str:
    if not isinstance(value, str):
        return "selected-image"
    name = PureWindowsPath(value).name
    name = re.sub(r"[^A-Za-z0-9._ -]+", "_", name).strip(" .")
    return name[:160] or "selected-image"


@contextmanager
def temporary_uploads(albedo: bytes, reference: bytes | None = None) -> Iterator[tuple[Path, Path | None]]:
    """Write request images only to an ephemeral directory, never to the output tree."""
    with tempfile.TemporaryDirectory(prefix="normal-loop-input-") as temporary_dir:
        folder = Path(temporary_dir)
        albedo_path = folder / "albedo.upload"
        albedo_path.write_bytes(albedo)
        reference_path = None
        if reference is not None:
            reference_path = folder / "reference.upload"
            reference_path.write_bytes(reference)
        yield albedo_path, reference_path


def load_rgb(path: Path) -> Image.Image:
    try:
        with Image.open(path) as image:
            if image.width < 1 or image.height < 1 or image.width * image.height > MAX_IMAGE_PIXELS:
                raise RequestError(f"image dimensions exceed the {MAX_IMAGE_PIXELS:,}-pixel limit")
            image.load()
            return image.convert("RGB")
    except RequestError:
        raise
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise RequestError(f"unsupported or invalid image: {path.name}") from exc


def preprocess_image(image: Image.Image, parameters: dict[str, float | str]) -> Image.Image:
    result = image.convert("RGB")
    grayscale = float(parameters["grayscale"])
    if grayscale:
        gray = result.convert("L").convert("RGB")
        result = Image.blend(result, gray, grayscale)
    result = ImageEnhance.Contrast(result).enhance(float(parameters["contrast"]))
    result = ImageEnhance.Brightness(result).enhance(float(parameters["brightness"]))
    blur = float(parameters["pre_blur"])
    if blur:
        result = result.filter(ImageFilter.GaussianBlur(radius=blur))
    return result


def _normalize(vectors: np.ndarray) -> np.ndarray:
    lengths = np.linalg.norm(vectors, axis=2, keepdims=True)
    return vectors / np.maximum(lengths, 1e-6)


def _decode_normals(image: Image.Image) -> np.ndarray:
    vectors = np.asarray(image.convert("RGB"), dtype=np.float32) / 127.5 - 1.0
    return _normalize(vectors)


def _encode_normals(vectors: np.ndarray) -> Image.Image:
    rgb = np.clip((vectors + 1.0) * 127.5, 0, 255).astype(np.uint8)
    return Image.fromarray(rgb, mode="RGB")


def _blur_normals(vectors: np.ndarray, radius: float) -> np.ndarray:
    if radius <= 0:
        return vectors
    encoded = _encode_normals(vectors).filter(ImageFilter.GaussianBlur(radius=radius))
    return _decode_normals(encoded)


def postprocess_normal(image: Image.Image, parameters: dict[str, float | str]) -> Image.Image:
    vectors = _decode_normals(image)
    blur = float(parameters["normal_blur"])
    if blur:
        vectors = _blur_normals(vectors, blur)
    detail = float(parameters["detail"])
    if detail:
        low_frequency = _blur_normals(vectors, 2.0)
        vectors = _normalize(vectors + detail * (vectors - low_frequency))
    strength = float(parameters["normal_strength"])
    vectors[..., :2] *= strength
    vectors = _normalize(vectors)
    return _encode_normals(vectors)


AO_DIRECTIONS = 8
AO_STEPS = 6
AO_SENSITIVITY = 4.0


def compute_ao(height: Image.Image) -> Image.Image:
    """Approximate ambient occlusion from a height map: a point is darker the more its neighbours rise above it."""
    gray = np.asarray(height.convert("L"), dtype=np.float32) / 255.0
    rows, cols = np.indices(gray.shape)
    radius = max(4, min(gray.shape) // 32)
    occlusion = np.zeros_like(gray)
    for direction in range(AO_DIRECTIONS):
        angle = 2.0 * np.pi * direction / AO_DIRECTIONS
        strongest_rise = np.zeros_like(gray)
        for step in range(1, AO_STEPS + 1):
            distance = radius * step / AO_STEPS
            sample_rows = np.clip(np.rint(rows + distance * np.sin(angle)).astype(int), 0, gray.shape[0] - 1)
            sample_cols = np.clip(np.rint(cols + distance * np.cos(angle)).astype(int), 0, gray.shape[1] - 1)
            strongest_rise = np.maximum(strongest_rise, gray[sample_rows, sample_cols] - gray)
        occlusion += np.clip(strongest_rise * AO_SENSITIVITY, 0.0, 1.0)
    ao = 1.0 - occlusion / AO_DIRECTIONS
    return Image.fromarray(np.clip(np.rint(ao * 255), 0, 255).astype(np.uint8), mode="L")


def preview_size(source_size: tuple[int, int]) -> tuple[int, int]:
    width, height = source_size
    scale = min(1.0, MAX_PREVIEW_SIZE / max(width, height))
    return max(1, round(width * scale)), max(1, round(height * scale))


def lit_preview(source: Image.Image, normal: Image.Image, direction: tuple[float, float, float]) -> Image.Image:
    target_size = preview_size(source.size)
    display_normal = normal.convert("RGB")
    if display_normal.size != target_size:
        display_normal = display_normal.resize(target_size, Image.Resampling.BILINEAR)
    vectors = _decode_normals(display_normal)
    light = np.asarray(direction, dtype=np.float32)
    light /= np.linalg.norm(light)
    diffuse = np.maximum(0.0, np.sum(vectors * light, axis=2))
    intensity = np.clip(0.5 * (0.28 + 0.72 * diffuse), 0.0, 1.0)
    output = np.repeat(intensity[..., None], 3, axis=2)
    return Image.fromarray(np.round(output * 255).astype(np.uint8), mode="RGB")


def normal_distance_degrees(candidate: Image.Image, reference: Image.Image) -> float:
    target_size = candidate.size
    resized = reference.convert("RGB").resize(target_size, Image.Resampling.BILINEAR)
    first = _decode_normals(candidate)
    second = _decode_normals(resized)
    cosine = np.clip(np.sum(first * second, axis=2), -1.0, 1.0)
    return float(np.degrees(np.arccos(cosine)).mean())


def _write_json(path: Path, payload: dict[str, object]) -> None:
    temporary_path = path.with_suffix(path.suffix + ".tmp")
    temporary_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary_path.replace(path)


@contextmanager
def registered_job(job_id: str) -> Iterator[dict[str, object]]:
    job: dict[str, object] = {"cancel": threading.Event(), "process": None}
    with _active_jobs_lock:
        if job_id in _active_jobs:
            raise RequestError("jobId is already active")
        _active_jobs[job_id] = job
    try:
        yield job
    finally:
        with _active_jobs_lock:
            _active_jobs.pop(job_id, None)


def cancel_job(job_id: str) -> bool:
    with _active_jobs_lock:
        job = _active_jobs.get(job_id)
        if job is None:
            return False
        cancel_event = job["cancel"]
        assert isinstance(cancel_event, threading.Event)
        cancel_event.set()
        process = job.get("process")
        if isinstance(process, subprocess.Popen) and process.poll() is None:
            process.terminate()
        return True


def run_deepbump(source: Path, destination: Path, overlap: str, job: dict[str, object]) -> str:
    return _run_deepbump_cli([str(source), str(destination), "color_to_normals", "--color_to_normals-overlap", overlap], destination, job)


def run_deepbump_height(normal_path: Path, destination: Path, job: dict[str, object]) -> str:
    return _run_deepbump_cli([str(normal_path), str(destination), "normals_to_height"], destination, job)


def _run_deepbump_cli(arguments: list[str], destination: Path, job: dict[str, object]) -> str:
    status = runtime_status()
    if not status["available"]:
        raise RuntimeError(
            "DeepBump is unavailable; expected CLI at " + str(DEEPBUMP_CLI)
            + " and its Python environment at " + str(DEEPBUMP_PYTHON)
        )
    cancel_event = job["cancel"]
    assert isinstance(cancel_event, threading.Event)
    if cancel_event.is_set():
        raise GenerationCancelled("generation was stopped")

    command = [str(DEEPBUMP_PYTHON), str(DEEPBUMP_CLI), *arguments]
    environment = os.environ.copy()
    environment["PYTHONIOENCODING"] = "utf-8"
    process = subprocess.Popen(
        command,
        cwd=DEEPBUMP,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    with _active_jobs_lock:
        job["process"] = process
        if cancel_event.is_set() and process.poll() is None:
            process.terminate()

    output = ""
    while True:
        if cancel_event.is_set() and process.poll() is None:
            process.terminate()
        try:
            output, _ = process.communicate(timeout=0.15)
            break
        except subprocess.TimeoutExpired:
            continue
    if cancel_event.is_set():
        if process.poll() is None:
            process.kill()
            process.wait()
        raise GenerationCancelled("generation was stopped")
    if process.returncode != 0 or not destination.is_file() or destination.stat().st_size == 0:
        raise RuntimeError("DeepBump failed: " + output[-5000:])
    return output[-5000:]


def _prepare_request(payload: dict[str, object]) -> tuple[bytes, bytes | None, str, dict[str, float | str], list[str]]:
    albedo = decode_upload(payload.get("imageBase64"), "imageBase64")
    reference_value = payload.get("referenceBase64")
    reference = decode_upload(reference_value, "referenceBase64") if reference_value is not None else None
    parameters, warnings = validate_parameters(payload.get("parameters"), payload.get("fallbackParameters"))
    return albedo, reference, safe_filename(payload.get("filename")), parameters, warnings


def _round_number(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > MAX_ROUNDS:
        raise RequestError(f"roundNumber must be an integer from 1 to {MAX_ROUNDS}")
    return value


def generate_round(payload: dict[str, object], job: dict[str, object]) -> dict[str, object]:
    albedo_bytes, reference_bytes, filename, parameters, warnings = _prepare_request(payload)
    run_id = validate_run_id(payload.get("runId"))
    round_number = _round_number(payload.get("roundNumber"))
    map_only = payload.get("mapOnly") is True
    run_dir = safe_run_directory(run_id, OUTPUT_ROOT)
    output_root = OUTPUT_ROOT.resolve()
    if run_dir == output_root or run_dir.is_relative_to(TEXTURES.resolve()):
        raise RequestError("invalid output directory")
    output_root.mkdir(parents=True, exist_ok=True)
    run_dir.mkdir(parents=True, exist_ok=True)

    final_dir = run_dir / f"round-{round_number:02d}"
    if final_dir.exists():
        raise RequestError(f"round {round_number} already has artifacts in this run")
    staging_dir = run_dir / f".round-{round_number:02d}-{uuid.uuid4().hex}.tmp"
    staging_dir.mkdir()
    started = time.perf_counter()
    timestamp = datetime.now(timezone.utc).isoformat()
    try:
        with temporary_uploads(albedo_bytes, reference_bytes) as (albedo_path, reference_path):
            albedo = load_rgb(albedo_path)
            # Full resolution, so the picked candidate is what gets saved.
            preprocessed = preprocess_image(albedo, parameters)
            preprocessed_path = staging_dir / "preprocessed.png"
            raw_path = staging_dir / "deepbump-raw.png"
            normal_path = staging_dir / "normal.png"
            preprocessed.save(preprocessed_path, format="PNG")
            diagnostics = run_deepbump(preprocessed_path, raw_path, str(parameters["overlap"]), job)
            if job["cancel"].is_set():
                raise GenerationCancelled("generation was stopped")

            with Image.open(raw_path) as raw_normal:
                normal = postprocess_normal(raw_normal.convert("RGB"), parameters)
            normal.save(normal_path, format="PNG")
            height_path = staging_dir / "height.png"
            height_diagnostics = run_deepbump_height(normal_path, height_path, job)
            if job["cancel"].is_set():
                raise GenerationCancelled("generation was stopped")
            with Image.open(height_path) as raw_height:
                height_map = raw_height.convert("L")
            compute_ao(height_map).save(staging_dir / "ao.png", format="PNG")
            if map_only:
                preprocessed_path.unlink(missing_ok=True)
                raw_path.unlink(missing_ok=True)
            else:
                preview_a_path = staging_dir / "preview-light-a.png"
                preview_b_path = staging_dir / "preview-light-b.png"
                lit_preview(albedo, normal, PREVIEW_LIGHT_DIRECTIONS[0]).save(preview_a_path, format="PNG")
                lit_preview(albedo, normal, PREVIEW_LIGHT_DIRECTIONS[1]).save(preview_b_path, format="PNG")

            reference_distance = None
            if reference_path is not None:
                reference_image = load_rgb(reference_path)
                reference_distance = normal_distance_degrees(normal, reference_image)

        elapsed = time.perf_counter() - started
        round_metadata: dict[str, object] = {
            "runId": run_id,
            "roundNumber": round_number,
            "sourceFilename": filename,
            "createdAt": timestamp,
            "parameters": parameters,
            "parameterWarnings": warnings,
            "width": normal.width,
            "height": normal.height,
            "generationSeconds": round(elapsed, 3),
            "referenceMeanAngularDistanceDegrees": reference_distance,
            "deepBumpOutput": diagnostics,
            "heightDeepBumpOutput": height_diagnostics,
            "artifacts": {"normal": "normal.png", "height": "height.png", "ao": "ao.png"} if map_only else {
                "preprocessed": "preprocessed.png",
                "rawNormal": "deepbump-raw.png",
                "normal": "normal.png",
                "height": "height.png",
                "ao": "ao.png",
                "previewLightA": "preview-light-a.png",
                "previewLightB": "preview-light-b.png",
            },
        }
        _write_json(staging_dir / "round.json", round_metadata)
        staging_dir.rename(final_dir)
    except BaseException:
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    relative_base = f"/normal-loop-output/{run_id}/round-{round_number:02d}"
    return {
        **round_metadata,
        "outputDirectory": relative_base,
        "normalUrl": relative_base + "/normal.png",
        "heightUrl": relative_base + "/height.png",
        "aoUrl": relative_base + "/ao.png",
        **({} if map_only else {
            "previewLightAUrl": relative_base + "/preview-light-a.png",
            "previewLightBUrl": relative_base + "/preview-light-b.png",
        }),
        "roundMetadataUrl": relative_base + "/round.json",
    }


def _validate_manifest_values(value: object, depth: int = 0) -> None:
    if depth > 24:
        raise RequestError("run manifest is nested too deeply")
    if isinstance(value, dict):
        forbidden = {"referencefilename", "referencepath", "referenceimage", "referencedata", "referencebytes", "albedobase64", "imagedata"}
        for key, nested in value.items():
            normalized_key = str(key).casefold()
            if "base64" in normalized_key or normalized_key in forbidden:
                raise RequestError("run manifest must not contain image or reference bytes/paths")
            _validate_manifest_values(nested, depth + 1)
    elif isinstance(value, list):
        if len(value) > 10_000:
            raise RequestError("run manifest contains too many values")
        for nested in value:
            _validate_manifest_values(nested, depth + 1)
    elif isinstance(value, str) and re.search(r"data:image/[^,;]+;base64,", value, re.IGNORECASE):
        raise RequestError("run manifest must not contain image data URLs")


def save_run_manifest(run_id: object, manifest: object) -> dict[str, object]:
    normalized_id = validate_run_id(run_id)
    if not isinstance(manifest, dict):
        raise RequestError("manifest must be a JSON object")
    manifest_id = manifest.get("runId")
    if manifest_id is not None and validate_run_id(manifest_id) != normalized_id:
        raise RequestError("manifest runId does not match the request")
    _validate_manifest_values(manifest)
    try:
        serialized = json.dumps(manifest, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    except (TypeError, ValueError) as exc:
        raise RequestError("manifest must contain only finite JSON values") from exc
    if len(serialized.encode("utf-8")) > MAX_MANIFEST_BYTES:
        raise RequestError("manifest exceeds the 4 MiB limit")

    run_dir = safe_run_directory(normalized_id, OUTPUT_ROOT)
    if not run_dir.is_dir():
        raise RequestError("run output directory does not exist")
    manifest_rounds = manifest.get("rounds", [])
    if not isinstance(manifest_rounds, list) or len(manifest_rounds) > MAX_ROUNDS:
        raise RequestError(f"manifest rounds must be an array of at most {MAX_ROUNDS} entries")

    for entry in manifest_rounds:
        if not isinstance(entry, dict):
            raise RequestError("each manifest round must be an object")
        _round_number(entry.get("roundNumber"))

    _write_json(run_dir / "run-manifest.json", manifest)
    return {"runId": normalized_id, "manifestUrl": f"/normal-loop-output/{normalized_id}/run-manifest.json"}


def save_winner(run_id: object, round_number: object) -> dict[str, object]:
    """Save one generated candidate as the run's result. Saving again replaces the previous result."""
    normalized_id = validate_run_id(run_id)
    number = _round_number(round_number)
    run_dir = safe_run_directory(normalized_id, OUTPUT_ROOT)
    round_dir = run_dir / f"round-{number:02d}"
    if not (round_dir / "normal.png").is_file() or not (round_dir / "round.json").is_file():
        raise RequestError(f"round {number} does not exist in this run")
    metadata = json.loads((round_dir / "round.json").read_text(encoding="utf-8"))
    final_dir = run_dir / "final"
    final_dir.mkdir(exist_ok=True)
    temporary_path = final_dir / "normal.png.tmp"
    shutil.copyfile(round_dir / "normal.png", temporary_path)
    temporary_path.replace(final_dir / "normal.png")
    winner = {
        "runId": normalized_id,
        "roundNumber": number,
        "sourceFilename": metadata.get("sourceFilename"),
        "savedAt": datetime.now(timezone.utc).isoformat(),
        "parameters": metadata.get("parameters"),
        "normal": "normal.png",
    }
    _write_json(final_dir / "winner.json", winner)
    return {**winner, "normalUrl": f"/normal-loop-output/{normalized_id}/final/normal.png"}


def store_maps(payload: dict[str, object], output_root: Path = OUTPUT_ROOT) -> dict[str, object]:
    """Keep the normal, height and AO maps of a replaced image as one new run, laid out like a generated round.

    Everything is validated and written to a staging folder first; the run only appears once all three maps are in.
    """
    run_id = validate_run_id(payload.get("runId"))
    parameters, _warnings = validate_parameters(payload.get("parameters"))
    filename = safe_filename(payload.get("filename"))
    kinds = {kind: decode_upload(payload.get(kind), kind) for kind in ("normal", "height", "ao")}
    sizes: set[tuple[int, int]] = set()
    for kind, data in kinds.items():
        try:
            with Image.open(io.BytesIO(data)) as image:
                if image.format != "PNG":
                    raise RequestError(f"{kind} must be a PNG")
                sizes.add(image.size)
                image.load()
        except (UnidentifiedImageError, OSError) as exc:
            raise RequestError(f"{kind} is not a readable PNG") from exc
    if len(sizes) != 1:
        raise RequestError("normal, height and AO maps must have the same size")
    width, height = sizes.pop()

    run_dir = safe_run_directory(run_id, output_root)
    round_dir = run_dir / "round-01"
    if round_dir.exists():
        raise RequestError("this run already has maps")
    output_root.resolve().mkdir(parents=True, exist_ok=True)
    run_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = run_dir / f".store-{uuid.uuid4().hex}.tmp"
    staging_dir.mkdir()
    timestamp = datetime.now(timezone.utc).isoformat()
    try:
        for kind, data in kinds.items():
            (staging_dir / f"{kind}.png").write_bytes(data)
        _write_json(staging_dir / "round.json", {
            "runId": run_id,
            "roundNumber": 1,
            "sourceFilename": filename,
            "createdAt": timestamp,
            "parameters": parameters,
            "width": width,
            "height": height,
            "replacedOriginal": True,
            "artifacts": {"normal": "normal.png", "height": "height.png", "ao": "ao.png"},
        })
        staging_dir.rename(round_dir)
    except BaseException:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    relative_base = f"/normal-loop-output/{run_id}/round-01"
    return {
        "runId": run_id,
        "createdAt": timestamp,
        "parameters": parameters,
        "normalUrl": relative_base + "/normal.png",
        "heightUrl": relative_base + "/height.png",
        "aoUrl": relative_base + "/ao.png",
    }


def _export_path(export_id: object, root: Path) -> Path:
    """Resolve an export id to a file directly inside the exports folder, or refuse it."""
    if not isinstance(export_id, str) or not EXPORT_ID_PATTERN.fullmatch(export_id):
        raise RequestError("invalid export id")
    resolved_root = root.resolve()
    path = (resolved_root / export_id).resolve()
    if path.parent != resolved_root:
        raise RequestError("invalid export id")
    return path


def save_export(payload: dict[str, object], root: Path = EXPORTS_ROOT) -> dict[str, object]:
    """Keep a downloaded Godot ZIP in the export history. The folder is outside textures/ and git-ignored."""
    name = payload.get("name")
    data_base64 = payload.get("zipBase64")
    if not isinstance(name, str) or not name.strip():
        raise RequestError("name is required")
    if not isinstance(data_base64, str) or not data_base64:
        raise RequestError("zipBase64 is required")
    try:
        data = base64.b64decode(data_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise RequestError("zipBase64 is not valid base64") from exc
    if not data.startswith(b"PK\x03\x04"):
        raise RequestError("the export is not a ZIP file")
    base_name = re.sub(r"\.zip$", "", name.strip(), flags=re.IGNORECASE)
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", base_name)[:80].strip("._") or "export"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    export_id = f"{stamp}-{uuid.uuid4().hex[:6]}_{stem}.zip"
    root.mkdir(parents=True, exist_ok=True)
    path = _export_path(export_id, root)
    temporary = path.with_suffix(".zip.tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)
    return {"id": export_id, "name": f"{stem}.zip", "size": len(data), "createdAt": datetime.now(timezone.utc).isoformat()}


def list_exports(root: Path = EXPORTS_ROOT) -> dict[str, object]:
    if not root.is_dir():
        return {"exports": []}
    entries = []
    for path in root.iterdir():
        if not path.is_file() or not EXPORT_ID_PATTERN.fullmatch(path.name):
            continue
        entries.append({"id": path.name, "name": path.name.split("_", 1)[1], "size": path.stat().st_size, "createdAt": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()})
    entries.sort(key=lambda entry: str(entry["id"]), reverse=True)
    return {"exports": entries}


def delete_export(export_id: object, root: Path = EXPORTS_ROOT) -> dict[str, object]:
    path = _export_path(export_id, root)
    if not path.is_file():
        return {"id": export_id, "deleted": False}
    path.unlink()
    return {"id": export_id, "deleted": True}


def delete_runs(run_ids: object) -> dict[str, object]:
    """Delete generated catalog runs. Runs of the tuning page are kept."""
    if not isinstance(run_ids, list) or len(run_ids) > 10_000:
        raise RequestError("runIds must be an array")
    deleted: list[str] = []
    kept: list[str] = []
    for run_id in run_ids:
        normalized_id = validate_run_id(str(run_id))
        run_dir = safe_run_directory(normalized_id, OUTPUT_ROOT)
        if not run_dir.is_dir():
            continue
        # Only the tuning page writes a manifest or a final folder.
        if (run_dir / "final").exists() or (run_dir / "run-manifest.json").exists():
            kept.append(normalized_id)
            continue
        shutil.rmtree(run_dir)
        deleted.append(normalized_id)
    return {"deleted": deleted, "kept": kept}


def _saved_presets() -> list[dict[str, object]]:
    if not PRESETS_FILE.is_file():
        return []
    content = json.loads(PRESETS_FILE.read_text(encoding="utf-8"))
    presets = content.get("presets") if isinstance(content, dict) else None
    if not isinstance(presets, list) or not all(
        isinstance(preset, dict) and isinstance(preset.get("name"), str) for preset in presets
    ):
        raise ValueError(f"{PRESETS_FILE.name} is not a valid preset file")
    return [{"name": preset["name"], "parameters": validate_parameters(preset.get("parameters"))[0]} for preset in presets]


def settings_options() -> dict[str, object]:
    """Everything the page needs to build its controls."""
    built_in = [{"name": name, "parameters": parameters} for name, parameters in BUILT_IN_PRESETS.items()]
    return {"presets": built_in + _saved_presets(), "limits": PARAMETER_LIMITS, "overlaps": OVERLAPS}


def _is_loopback_origin(origin: str) -> bool:
    parsed = urlparse(origin)
    return parsed.scheme in ("http", "https") and parsed.hostname in ("localhost", "127.0.0.1", "::1")


class NormalLoopHandler(SimpleHTTPRequestHandler):
    server_version = "NormalLoopLocal/1.0"

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, directory=str(HERE), **kwargs)

    def end_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin and _is_loopback_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
        super().end_headers()

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/api/health":
            self._send_json(200, runtime_status())
            return
        if urlparse(self.path).path == "/api/exports":
            self._send_json(200, list_exports())
            return
        if urlparse(self.path).path == "/api/exports/file":
            self._send_export_file()
            return
        if self.path == "/api/presets":
            try:
                self._send_json(200, settings_options())
            except (OSError, ValueError) as exc:
                self._send_json(500, {"error": f"{PRESETS_FILE.name} could not be read: {exc}"})
            return
        super().do_GET()

    def do_POST(self) -> None:
        routes = {
            "/api/generate": self._generate,
            "/api/save": self._save_winner,
            "/api/cancel": self._cancel,
            "/api/delete-runs": self._delete_runs,
            "/api/store-maps": self._store_maps,
            "/api/manifest": self._save_manifest,
            "/api/exports/save": self._save_export,
            "/api/exports/delete": self._delete_export,
        }
        handler = routes.get(urlparse(self.path).path)
        if handler is None:
            self._send_json(404, {"error": "unknown API route"})
            return
        try:
            handler()
        except RequestError as exc:
            self._send_json(400, {"error": str(exc)})
        except GenerationCancelled as exc:
            self._send_json(409, {"error": str(exc), "cancelled": True})
        except (RuntimeError, OSError, ValueError) as exc:
            self._send_json(500, {"error": str(exc)})

    def _read_json(self) -> dict[str, object]:
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise RequestError("invalid Content-Length") from exc
        if content_length < 1 or content_length > MAX_JSON_BYTES:
            raise RequestError("request body is empty or exceeds the upload limit")
        try:
            payload = json.loads(self.rfile.read(content_length))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise RequestError("request body must be valid JSON") from exc
        if not isinstance(payload, dict):
            raise RequestError("request body must be a JSON object")
        return payload

    def _send_json(self, status: int, payload: dict[str, object]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _generate(self) -> None:
        payload = self._read_json()
        job_id = validate_job_id(payload.get("jobId"))
        with registered_job(job_id) as job:
            result = generate_round(payload, job)
        result["jobId"] = job_id
        self._send_json(200, result)

    def _save_winner(self) -> None:
        payload = self._read_json()
        self._send_json(200, save_winner(payload.get("runId"), payload.get("roundNumber")))

    def _delete_runs(self) -> None:
        self._send_json(200, delete_runs(self._read_json().get("runIds")))

    def _store_maps(self) -> None:
        self._send_json(200, store_maps(self._read_json()))

    def _save_export(self) -> None:
        self._send_json(200, save_export(self._read_json()))

    def _delete_export(self) -> None:
        self._send_json(200, delete_export(self._read_json().get("id")))

    def _send_export_file(self) -> None:
        from urllib.parse import parse_qs

        export_id = parse_qs(urlparse(self.path).query).get("id", [""])[0]
        try:
            path = _export_path(export_id, EXPORTS_ROOT)
        except RequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        if not path.is_file():
            self._send_json(404, {"error": "export not found"})
            return
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _cancel(self) -> None:
        payload = self._read_json()
        job_id = validate_job_id(payload.get("jobId"))
        self._send_json(200, {"jobId": job_id, "cancelled": cancel_job(job_id)})

    def _save_manifest(self) -> None:
        payload = self._read_json()
        result = save_run_manifest(payload.get("runId"), payload.get("manifest"))
        self._send_json(200, result)

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), fmt % args))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=("127.0.0.1", "localhost"), default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    try:
        OUTPUT_ROOT.mkdir(parents=True, exist_ok=True)
        safe_run_directory(str(uuid.uuid4()))
        server = ThreadingHTTPServer((args.host, args.port), NormalLoopHandler)
    except OSError as exc:
        print(f"Unable to start normal-loop helper: {exc}", file=sys.stderr)
        return 1
    print(f"Normal-map loop helper: http://{args.host}:{args.port}/normal-loop.html")
    status = runtime_status()
    print(str(status["message"]))
    if not status["available"]:
        print("Missing: " + ", ".join(status["missing"]), file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Stopping normal-loop helper")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())