#!/usr/bin/env python3
"""Read-only MCP server (stdio) for the texture catalog.

Lets an agent list categories and tags, search and filter textures, and read the
details of one texture. It never writes catalog.json, never renders or deletes
anything, and needs only the Python standard library.

Usage:
    python mcp_server.py --folder "<texture folder that contains catalog.json>"
"""

import argparse
import json
import os
import sys
from collections import Counter

PROTOCOL_VERSION = "2025-11-25"
SUPPORTED_VERSIONS = {"2025-11-25", "2025-06-18"}
SERVER_INFO = {"name": "texture-catalog", "version": "1.0.0"}
CATALOG_FILE = "catalog.json"


class CatalogError(Exception):
    pass


def load_catalog(folder):
    path = os.path.join(folder, CATALOG_FILE)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        raise CatalogError(f"{CATALOG_FILE} not found in {folder}")
    except (OSError, json.JSONDecodeError) as error:
        raise CatalogError(f"Could not read {CATALOG_FILE}: {error}")
    if not isinstance(data, dict):
        raise CatalogError(f"{CATALOG_FILE} must contain a JSON object keyed by image path")
    return data


def as_list(value):
    if isinstance(value, list):
        return [str(item) for item in value if isinstance(item, (str, int, float)) and str(item).strip()]
    return []


def has_normal_map(entry):
    normal = entry.get("normalMap")
    return bool(isinstance(normal, dict) and normal.get("normalUrl"))


def summary(path, entry, matched_words=None):
    row = {
        "path": path,
        "category": entry.get("category", ""),
        "tags": as_list(entry.get("tags")),
        "material": entry.get("material", ""),
        "map_type": entry.get("map_type", ""),
        "tileable": entry.get("tileable", ""),
        "colors": as_list(entry.get("colors")),
        "description": entry.get("description", ""),
        "has_normal_map": has_normal_map(entry),
    }
    if matched_words is not None:
        row["matched_words"] = matched_words
    return row


def searchable_text(path, entry):
    parts = [path, entry.get("filename", ""), entry.get("description", ""), entry.get("category", ""),
             entry.get("material", ""), " ".join(as_list(entry.get("tags"))), " ".join(as_list(entry.get("colors")))]
    return " ".join(str(part) for part in parts).lower()


def list_categories(catalog, args):
    counts = Counter(str(entry.get("category", "") or "(none)") for entry in catalog.values())
    return [{"category": name, "count": count} for name, count in sorted(counts.items(), key=lambda item: (-item[1], item[0]))]


def list_tags(catalog, args):
    min_count = int(args.get("min_count", 1))
    limit = int(args.get("limit", 200))
    counts = Counter()
    for entry in catalog.values():
        counts.update({tag.lower() for tag in as_list(entry.get("tags"))})
    rows = [{"tag": tag, "count": count} for tag, count in counts.items() if count >= min_count]
    rows.sort(key=lambda row: (-row["count"], row["tag"]))
    return rows[:limit]


def search_textures(catalog, args):
    query_words = [word for word in str(args.get("query", "")).lower().split() if word]
    wanted_tags = [tag.lower() for tag in as_list(args.get("tags"))]
    category = str(args.get("category", "")).lower()
    material = str(args.get("material", "")).lower()
    map_type = str(args.get("map_type", "")).lower()
    tileable = str(args.get("tileable", "")).lower()
    normal_filter = args.get("has_normal_map")
    match_mode = str(args.get("match_mode", "all")).lower()
    if match_mode not in ("all", "any"):
        raise ValueError("match_mode must be 'all' or 'any'")
    limit = max(1, min(int(args.get("limit", 20)), 200))
    offset = max(0, int(args.get("offset", 0)))

    matches = []  # (path, matched_words) in ranking order
    for path in sorted(catalog):
        entry = catalog[path]
        if not isinstance(entry, dict):
            continue
        if category and str(entry.get("category", "")).lower() != category:
            continue
        if material and str(entry.get("material", "")).lower() != material:
            continue
        if map_type and str(entry.get("map_type", "")).lower() != map_type:
            continue
        if tileable and str(entry.get("tileable", "")).lower() != tileable:
            continue
        if normal_filter is not None and has_normal_map(entry) != bool(normal_filter):
            continue
        entry_tags = {tag.lower() for tag in as_list(entry.get("tags"))}
        if any(tag not in entry_tags for tag in wanted_tags):
            continue
        haystack = searchable_text(path, entry)
        matched = [word for word in query_words if word in haystack]
        if match_mode == "all" and len(matched) != len(query_words):
            continue
        if match_mode == "any" and query_words and not matched:
            continue
        matches.append((path, matched))

    if match_mode == "any":
        # Fullest matches first; equal scores keep path order.
        matches.sort(key=lambda item: (-len(item[1]), item[0]))

    page = matches[offset:offset + limit]
    return {
        "total": len(matches),
        "offset": offset,
        "limit": limit,
        "match_mode": match_mode,
        "results": [summary(path, catalog[path], matched) for path, matched in page],
    }


def get_texture(catalog, args, folder):
    path = str(args.get("path", ""))
    if path not in catalog or not isinstance(catalog[path], dict):
        raise CatalogError(f"No catalog entry for path: {path}")
    entry = dict(catalog[path])
    root = os.path.abspath(folder)
    file_path = os.path.normpath(os.path.join(root, path))
    if os.path.commonpath([root, file_path]) != root:
        raise CatalogError("Path leaves the texture folder")
    normal = entry.get("normalMap") if isinstance(entry.get("normalMap"), dict) else None
    return {
        "path": path,
        "file_exists": os.path.isfile(file_path),
        "details": entry,
        "normal_map": {
            "url": normal.get("normalUrl", ""),
            "run_id": normal.get("runId", ""),
            "generated_at": normal.get("generatedAt", ""),
        } if normal else None,
        "normal_map_runs": as_list(entry.get("normalMapRuns")),
    }


TOOLS = {
    "list_categories": {
        "description": "List every texture category with how many textures use it.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "handler": list_categories,
    },
    "list_tags": {
        "description": "List tags with their usage count, most used first.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "min_count": {"type": "integer", "minimum": 1, "default": 1},
                "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "default": 200},
            },
            "additionalProperties": False,
        },
        "handler": list_tags,
    },
    "search_textures": {
        "description": "Search textures. The catalog text is in English, so search with short English keywords such as 'bark', 'tree' or 'dark', not German or long sentences. match_mode 'all' (default) requires every query word; 'any' returns textures matching at least one word, fullest matches first. Each result lists matched_words. Every tag in tags must be present. Other filters must match exactly.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "English keywords. Example: 'dark bark'."},
                "match_mode": {"type": "string", "enum": ["all", "any"], "default": "all"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "category": {"type": "string"},
                "material": {"type": "string"},
                "map_type": {"type": "string"},
                "tileable": {"type": "string"},
                "has_normal_map": {"type": "boolean"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 20},
                "offset": {"type": "integer", "minimum": 0, "default": 0},
            },
            "additionalProperties": False,
        },
        "handler": search_textures,
    },
    "get_texture": {
        "description": "Get the full catalog entry of one texture by its catalog path, including its normal map information.",
        "inputSchema": {
            "type": "object",
            "properties": {"path": {"type": "string", "description": "Catalog key, for example 'bunker_green-camo.jpg'."}},
            "required": ["path"],
            "additionalProperties": False,
        },
        "handler": get_texture,
    },
}


def tool_definitions():
    return [{"name": name, "description": tool["description"], "inputSchema": tool["inputSchema"]} for name, tool in TOOLS.items()]


def call_tool(folder, name, arguments):
    if name not in TOOLS:
        raise CatalogError(f"Unknown tool: {name}")
    catalog = load_catalog(folder)
    handler = TOOLS[name]["handler"]
    if name == "get_texture":
        return handler(catalog, arguments, folder)
    return handler(catalog, arguments)


def response(request_id, result):
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def error(request_id, code, message):
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def handle(message, folder):
    """Return a response dict, or None for notifications."""
    method = message.get("method")
    request_id = message.get("id")
    is_request = "id" in message
    if not is_request:
        return None
    params = message.get("params") or {}

    if method == "initialize":
        requested = params.get("protocolVersion")
        version = requested if requested in SUPPORTED_VERSIONS else PROTOCOL_VERSION
        return response(request_id, {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": "Read-only access to the texture catalog. Start with list_categories or search_textures. Use get_texture for details. Nothing is modified.",
        })
    if method == "ping":
        return response(request_id, {})
    if method == "tools/list":
        return response(request_id, {"tools": tool_definitions()})
    if method == "tools/call":
        name = params.get("name", "")
        arguments = params.get("arguments") or {}
        try:
            result = call_tool(folder, name, arguments)
        except CatalogError as problem:
            return response(request_id, {"content": [{"type": "text", "text": str(problem)}], "isError": True})
        except (ValueError, TypeError) as problem:
            return response(request_id, {"content": [{"type": "text", "text": f"Invalid arguments: {problem}"}], "isError": True})
        return response(request_id, {
            "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=2)}],
            "isError": False,
        })
    return error(request_id, -32601, f"Method not found: {method}")


def serve(folder, stdin=sys.stdin, stdout=sys.stdout):
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            out = error(None, -32700, "Parse error")
        else:
            if not isinstance(message, dict):
                out = error(None, -32600, "Invalid request")
            else:
                out = handle(message, folder)
        if out is not None:
            stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
            stdout.flush()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read-only MCP server for the texture catalog.")
    parser.add_argument("--folder", required=True, help="Texture folder that contains catalog.json")
    args = parser.parse_args(argv)
    if not os.path.isfile(os.path.join(args.folder, CATALOG_FILE)):
        print(f"{CATALOG_FILE} not found in {args.folder}", file=sys.stderr)
        return 2
    serve(args.folder)
    return 0


if __name__ == "__main__":
    sys.exit(main())
