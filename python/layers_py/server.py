#!/usr/bin/env python3
"""Hot Python AST & semantic JSON-RPC worker for layers."""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Any, Dict

# Ensure sibling modules in python/layers_py are importable regardless of cwd
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from editor import (  # noqa: E402
    collect_diagnostics,
    compute_auto_imports,
    compute_rename,
    plan_py_create,
    plan_py_import,
    validate_py_syntax,
)
from workspace import PythonWorkspace  # noqa: E402


def handle_request(ws: PythonWorkspace, req: Dict[str, Any]) -> Dict[str, Any]:
    req_id = req.get("id")
    method = req.get("method", "")
    params = req.get("params") or {}

    try:
        if method == "project_files":
            files = sorted(fe.abs_path for fe in ws.files.values())
            return {"id": req_id, "result": {"files": files}}

        if method == "notify_file_changed":
            ws.notify_file_changed(params.get("absPath", ""), params.get("newContent"))
            return {"id": req_id, "result": {"ok": True}}

        if method == "reload_config":
            ws.scan_all_files()
            return {"id": req_id, "result": {"ok": True}}

        if method == "extract_all":
            return {"id": req_id, "result": ws.extract_all()}

        if method == "extract_symbols":
            rel_files = params.get("relFiles") or []
            return {"id": req_id, "result": ws.extract_symbols_for_files(rel_files)}

        if method == "extract_edges":
            rel_files = params.get("relFiles") or []
            return {"id": req_id, "result": {"edges": ws.extract_edges_for_files(rel_files)}}

        if method == "enclosing_scope":
            scope = ws.extract_enclosing_scope(
                params.get("symbolId", ""),
                params.get("omitLocalSymbolIds") or [],
            )
            return {"id": req_id, "result": {"scope": scope}}

        if method == "find_implementations":
            ids = ws.find_implementations(
                params.get("symbolId", ""),
                int(params.get("limit", 3)),
            )
            return {"id": req_id, "result": {"ids": ids}}

        if method == "validate_syntax":
            res = validate_py_syntax(params.get("absPath", ""), params.get("content", ""))
            return {"id": req_id, "result": res}

        if method == "plan_import":
            res = plan_py_import(params.get("text", ""), params.get("statement", ""))
            return {"id": req_id, "result": res}

        if method == "plan_create":
            res = plan_py_create(
                params.get("absPath", ""),
                params.get("text", ""),
                params.get("position", ""),
                bool(params.get("hasAnchor", False)),
                int(params.get("anchorStart", 0)),
                int(params.get("anchorEnd", 0)),
                int(params.get("anchorColumn", 0)),
                params.get("code", ""),
            )
            return {"id": req_id, "result": res}

        if method == "auto_imports":
            res = compute_auto_imports(ws, params.get("touchedAbs") or [])
            return {"id": req_id, "result": res}

        if method == "diagnostics":
            res = collect_diagnostics(ws, params.get("absFiles") or [])
            return {"id": req_id, "result": res}

        if method == "rename":
            res = compute_rename(ws, params.get("symbolId", ""), params.get("newName", ""))
            return {"id": req_id, "result": res}

        return {"id": req_id, "error": f"unknown method: {method}"}
    except Exception as exc:
        sys.stderr.write(traceback.format_exc())
        sys.stderr.flush()
        return {"id": req_id, "error": str(exc)}


def main() -> None:
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: server.py <rootDir>\n")
        sys.exit(2)

    root_dir = sys.argv[1]
    ws = PythonWorkspace(root_dir)

    stdin = sys.stdin
    stdout = sys.stdout
    for raw_line in stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            sys.stderr.write(f"invalid json: {e}\n")
            sys.stderr.flush()
            continue
        resp = handle_request(ws, req)
        stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
        stdout.flush()


if __name__ == "__main__":
    main()
