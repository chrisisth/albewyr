#!/usr/bin/env python3
"""Generate normal maps and optional height maps from catalog albedo images."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path, PurePosixPath, PureWindowsPath

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
TEXTURES = REPO / "textures"
CATALOG = TEXTURES / "catalog_backup.json"
DEEPBUMP = REPO / "tools" / "DeepBump"
DEEPBUMP_CLI = DEEPBUMP / "cli.py"
DEEPBUMP_PYTHON = DEEPBUMP / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
DEFAULT_OUTPUT = HERE / "output"


def catalog_key(value: str) -> str:
    """Normalize a catalog-relative path and reject paths outside the texture root."""
    value = value.strip().replace("\\", "/")
    posix_path = PurePosixPath(value)
    windows_path = PureWindowsPath(value)
    if (
        not value
        or posix_path.is_absolute()
        or windows_path.is_absolute()
        or windows_path.drive
        or ".." in posix_path.parts
    ):
        raise ValueError(f"not a safe catalog-relative path: {value!r}")
    return posix_path.as_posix()


def is_albedo(entry: dict) -> bool:
    return str(entry.get("map_type", "")).casefold() == "albedo"


def select_entries(
    catalog: dict,
    category: str | None,
    material: str | None,
    explicit_paths: list[str],
) -> list[tuple[str, dict]]:
    if not category and not material and not explicit_paths:
        raise ValueError("choose --category, --material, or at least one --path")

    selected: dict[str, dict] = {}
    if category or material:
        for key, entry in catalog.items():
            if not isinstance(entry, dict) or not is_albedo(entry):
                continue
            if category and str(entry.get("category", "")).casefold() != category.casefold():
                continue
            if material and str(entry.get("material", "")).casefold() != material.casefold():
                continue
            selected[key] = entry

    for raw_path in explicit_paths:
        key = catalog_key(raw_path)
        entry = catalog.get(key)
        if entry is None:
            raise ValueError(f"catalog has no entry for {key!r}")
        if not isinstance(entry, dict) or not is_albedo(entry):
            raise ValueError(f"catalog entry is not an albedo: {key!r}")
        selected[key] = entry

    if not selected:
        raise ValueError("no albedo entries matched the requested selection")
    return sorted(selected.items())


def source_for_key(texture_root: Path, key: str) -> Path:
    source = (texture_root / Path(*PurePosixPath(key).parts)).resolve()
    try:
        source.relative_to(texture_root)
    except ValueError as exc:
        raise ValueError(f"catalog path resolves outside the texture root: {key!r}") from exc
    if not source.is_file():
        raise ValueError(f"source image does not exist: {source}")
    return source


def output_for_key(output_root: Path, key: str, suffix: str) -> Path:
    relative = Path(*PurePosixPath(key).parts)
    return output_root / relative.parent / f"{relative.stem}_{suffix}.png"


def display_path(path: Path) -> str:
    try:
        return path.relative_to(REPO).as_posix()
    except ValueError:
        return str(path)


def run_deepbump(source: Path, destination: Path, operation: str, options: list[str]) -> bool:
    command = [
        str(DEEPBUMP_PYTHON),
        str(DEEPBUMP_CLI),
        str(source),
        str(destination),
        operation,
        *options,
    ]
    environment = os.environ.copy()
    environment["PYTHONIOENCODING"] = "utf-8"
    result = subprocess.run(command, cwd=DEEPBUMP, env=environment, check=False)
    if result.returncode != 0 or not destination.is_file() or destination.stat().st_size == 0:
        if destination.is_file():
            destination.unlink()
        return False
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--category", help="select catalog albedos with this category")
    parser.add_argument("--material", help="select catalog albedos with this material")
    parser.add_argument(
        "--path",
        action="append",
        default=[],
        metavar="RELATIVE_PATH",
        help="include an exact catalog-relative path; may be repeated",
    )
    parser.add_argument(
        "--catalog", type=Path, default=CATALOG, help="catalog JSON (default: textures/catalog_backup.json)"
    )
    parser.add_argument("--textures", type=Path, default=TEXTURES, help="texture root for catalog paths")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="separate output root")
    parser.add_argument(
        "--overlap", choices=("SMALL", "MEDIUM", "LARGE"), default="MEDIUM", help="DeepBump tile overlap"
    )
    parser.add_argument("--height", action="store_true", help="also generate a height map from each normal map")
    parser.add_argument(
        "--height-seamless",
        choices=("TRUE", "FALSE"),
        default="FALSE",
        help="whether the normal input for height generation is seamless (default: FALSE)",
    )
    parser.add_argument("--dry-run", action="store_true", help="list selected inputs and outputs without processing")
    args = parser.parse_args()

    try:
        catalog_path = args.catalog.resolve()
        texture_root = args.textures.resolve()
        output_root = args.output.resolve()
        if not catalog_path.is_file():
            raise ValueError(f"catalog file does not exist: {catalog_path}")
        if not texture_root.is_dir():
            raise ValueError(f"texture root does not exist: {texture_root}")
        try:
            output_root.relative_to(texture_root)
        except ValueError:
            pass
        else:
            raise ValueError("output root must not be inside the source texture root")

        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        if not isinstance(catalog, dict):
            raise ValueError("catalog JSON must contain an object keyed by relative paths")
        entries = select_entries(catalog, args.category, args.material, args.path)

        if not args.dry_run:
            if not DEEPBUMP_CLI.is_file() or not DEEPBUMP_PYTHON.is_file():
                raise ValueError("DeepBump CLI or its isolated Python environment is missing")
            output_root.mkdir(parents=True, exist_ok=True)

        completed = 0
        failures = 0
        for key, _entry in entries:
            try:
                source = source_for_key(texture_root, key)
            except ValueError as exc:
                print(f"ERROR {key}: {exc}", file=sys.stderr)
                failures += 1
                continue

            normal_output = output_for_key(output_root, key, "normal")
            height_output = output_for_key(output_root, key, "height") if args.height else None
            if normal_output.exists() or (height_output is not None and height_output.exists()):
                print(f"SKIP existing output for {key}", file=sys.stderr)
                failures += 1
                continue

            if args.dry_run:
                description = f"{display_path(source)} -> {display_path(normal_output)}"
                if height_output is not None:
                    description += f" + {display_path(height_output)}"
                print(f"DRY RUN {description}")
                completed += 1
                continue

            normal_output.parent.mkdir(parents=True, exist_ok=True)
            if not run_deepbump(
                source,
                normal_output,
                "color_to_normals",
                ["--color_to_normals-overlap", args.overlap],
            ):
                print(f"ERROR normal generation failed for {key}", file=sys.stderr)
                failures += 1
                continue

            if height_output is not None and not run_deepbump(
                normal_output,
                height_output,
                "normals_to_height",
                ["--normals_to_height-seamless", args.height_seamless],
            ):
                print(f"ERROR height generation failed for {key}; normal map was kept", file=sys.stderr)
                failures += 1
                continue

            print(f"OK {key} -> {display_path(normal_output)}")
            if height_output is not None:
                print(f"OK {key} -> {display_path(height_output)}")
            completed += 1

        print(f"{completed} {'planned' if args.dry_run else 'generated'}, {failures} failed")
        return 1 if failures else 0
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        parser.error(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())