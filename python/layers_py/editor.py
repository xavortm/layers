"""Semantic edit planners, syntax validation, auto-imports, diagnostics, and multi-file rename."""

from __future__ import annotations

import ast
import builtins
import keyword
import os
import re
from typing import Any, Dict, List, Optional, Set, Tuple

from util import SourceMap, full_sha, to_posix_rel
from workspace import (
    FileEntry,
    PythonWorkspace,
    _base_name,
    _extract_type_name,
)

BUILTIN_NAMES: Set[str] = set(dir(builtins)) | {
    "__name__",
    "__file__",
    "__doc__",
    "__package__",
    "__spec__",
    "__annotations__",
    "__builtins__",
    "__all__",
    "__debug__",
    "__loader__",
    "__cached__",
}

STDLIB_MODULES: Set[str] = {
    "abc", "argparse", "asyncio", "base64", "bisect", "collections", "concurrent",
    "configparser", "contextlib", "copy", "csv", "dataclasses", "datetime",
    "decimal", "difflib", "enum", "fnmatch", "functools", "glob", "gzip",
    "hashlib", "heapq", "hmac", "http", "importlib", "inspect", "io",
    "itertools", "json", "logging", "math", "operator", "os", "pathlib",
    "pickle", "platform", "pprint", "queue", "random", "re", "secrets",
    "shutil", "signal", "socket", "sqlite3", "ssl", "statistics", "string",
    "struct", "subprocess", "sys", "tempfile", "textwrap", "threading", "time",
    "tomllib", "traceback", "typing", "unittest", "urllib", "uuid", "warnings",
    "weakref", "xml", "zipfile",
}

STDLIB_SYMBOLS: Dict[str, str] = {
    "ABC": "abc",
    "abstractmethod": "abc",
    "dataclass": "dataclasses",
    "field": "dataclasses",
    "asdict": "dataclasses",
    "replace": "dataclasses",
    "Enum": "enum",
    "IntEnum": "enum",
    "StrEnum": "enum",
    "Flag": "enum",
    "auto": "enum",
    "Path": "pathlib",
    "PurePath": "pathlib",
    "Decimal": "decimal",
    "UUID": "uuid",
    "defaultdict": "collections",
    "Counter": "collections",
    "deque": "collections",
    "OrderedDict": "collections",
    "Any": "typing",
    "Annotated": "typing",
    "Callable": "typing",
    "ClassVar": "typing",
    "Dict": "typing",
    "Final": "typing",
    "Generic": "typing",
    "Iterable": "typing",
    "Iterator": "typing",
    "List": "typing",
    "Literal": "typing",
    "Mapping": "typing",
    "NamedTuple": "typing",
    "Optional": "typing",
    "Protocol": "typing",
    "Self": "typing",
    "Sequence": "typing",
    "Set": "typing",
    "Tuple": "typing",
    "TypeAlias": "typing",
    "TypedDict": "typing",
    "TypeVar": "typing",
    "Union": "typing",
}


def validate_py_syntax(abs_path: str, content: str) -> Dict[str, Any]:
    try:
        ast.parse(content, filename=abs_path)
        return {"ok": True}
    except SyntaxError as e:
        return {
            "ok": False,
            "line": e.lineno or 1,
            "message": e.msg or str(e),
        }


# --- Semantic Edit Planners ---


def _find_import_insert_py(text: str, smap: SourceMap) -> Tuple[int, bool]:
    """Return (py_offset, needs_leading_newline) after docstring & top-level imports."""
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return 0, False

    last_import_end_line = 0
    docstring_end_line = 0

    for idx, stmt in enumerate(tree.body):
        if (
            idx == 0
            and isinstance(stmt, ast.Expr)
            and isinstance(stmt.value, ast.Constant)
            and isinstance(stmt.value.value, str)
        ):
            docstring_end_line = stmt.end_lineno or stmt.lineno
            continue
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            last_import_end_line = stmt.end_lineno or stmt.lineno
            continue
        # Stop scanning once we hit non-import statements
        if last_import_end_line > 0:
            break

    if last_import_end_line > 0:
        line_idx = last_import_end_line - 1
        end_py = smap.line_py_starts[line_idx + 1]
        if end_py > 0 and not text[:end_py].endswith("\n"):
            return end_py, True
        return end_py, False

    if docstring_end_line > 0:
        line_idx = docstring_end_line - 1
        end_py = smap.line_py_starts[line_idx + 1]
        if end_py > 0 and not text[:end_py].endswith("\n"):
            return end_py, True
        return end_py, False

    # Skip shebang / encoding comments at top of file
    top_line = 0
    for i, line in enumerate(smap.lines[:3]):
        stripped = line.strip()
        if i == 0 and stripped.startswith("#!"):
            top_line = i + 1
        elif "coding:" in stripped or "coding=" in stripped:
            top_line = i + 1
        else:
            break
    if top_line > 0:
        return smap.line_py_starts[top_line], False
    return 0, False


def _is_already_imported(text: str, stmt_str: str) -> bool:
    try:
        new_mod = ast.parse(stmt_str)
        if not new_mod.body or not isinstance(new_mod.body[0], (ast.Import, ast.ImportFrom)):
            return stmt_str.strip() in text
        new_node = new_mod.body[0]
        tree = ast.parse(text)
    except SyntaxError:
        return stmt_str.strip() in text

    if isinstance(new_node, ast.Import):
        wanted = {(a.name, a.asname) for a in new_node.names}
        existing: Set[Tuple[str, Optional[str]]] = set()
        for s in tree.body:
            if isinstance(s, ast.Import):
                for a in s.names:
                    existing.add((a.name, a.asname))
        return wanted.issubset(existing)

    if isinstance(new_node, ast.ImportFrom):
        wanted_from = {(new_node.level, new_node.module, a.name, a.asname) for a in new_node.names}
        existing_from: Set[Tuple[int, Optional[str], str, Optional[str]]] = set()
        for s in tree.body:
            if isinstance(s, ast.ImportFrom):
                for a in s.names:
                    existing_from.add((s.level, s.module, a.name, a.asname))
        return wanted_from.issubset(existing_from)

    return False


def plan_py_import(text: str, statement: str) -> Dict[str, Any]:
    stmt = statement.strip()
    if not stmt:
        return {"ok": False, "error": "import statement is empty", "edits": []}
    if not (stmt.startswith("import ") or stmt.startswith("from ")):
        stmt = f"import {stmt}"

    if _is_already_imported(text, stmt):
        return {"ok": True, "edits": []}

    smap = SourceMap(text)
    insert_py, needs_nl = _find_import_insert_py(text, smap)
    u16 = smap.py_to_utf16(insert_py)

    prefix = "\n" if needs_nl else ""
    suffix = "\n"
    if insert_py == 0 and text.strip() and not text.startswith(("import ", "from ")):
        suffix = "\n\n"
    return {
        "ok": True,
        "edits": [{"start": u16, "end": u16, "replacement": f"{prefix}{stmt}{suffix}"}],
    }


def _detect_indent_step(text: str) -> str:
    for line in text.splitlines():
        if line.startswith("\t"):
            return "\t"
        m = re.match(r"^( +)\S", line)
        if m:
            n = len(m.group(1))
            if n in (2, 4):
                return " " * n
    return "    "


def _indent_py_block(code: str, prefix: str) -> str:
    lines = code.split("\n")
    # Dedent common leading whitespace of the input snippet first
    non_empty = [l for l in lines if l.strip()]
    if non_empty:
        min_indent = min(len(l) - len(l.lstrip(" \t")) for l in non_empty)
        if min_indent > 0:
            lines = [l[min_indent:] if len(l) >= min_indent else "" for l in lines]
    out: List[str] = []
    for l in lines:
        if l.strip():
            out.append(prefix + l)
        else:
            out.append("")
    return "\n".join(out)


def plan_py_create(
    abs_path: str,
    text: str,
    position: str,
    has_anchor: bool,
    anchor_start: int,
    anchor_end: int,
    anchor_column: int,
    code: str,
) -> Dict[str, Any]:
    smap = SourceMap(text)
    clean_code = code.strip("\r\n")

    if position == "top":
        insert_py, needs_nl = _find_import_insert_py(text, smap)
        u16 = smap.py_to_utf16(insert_py)
        lead = "\n\n" if (needs_nl or insert_py > 0) else ""
        trail = "\n\n" if insert_py < len(text) else "\n"
        return {
            "ok": True,
            "edits": [{"start": u16, "end": u16, "replacement": f"{lead}{clean_code}{trail}"}],
        }

    if position == "bottom":
        end_u16 = smap.py_to_utf16(len(text))
        if not text.strip():
            repl = f"{clean_code}\n"
        elif text.endswith("\n\n"):
            repl = f"{clean_code}\n"
        elif text.endswith("\n"):
            repl = f"\n{clean_code}\n"
        else:
            repl = f"\n\n{clean_code}\n"
        return {
            "ok": True,
            "edits": [{"start": end_u16, "end": end_u16, "replacement": repl}],
        }

    if position.startswith("after:"):
        if not has_anchor:
            return {"ok": False, "error": "after: position requires an anchor symbol", "edits": []}
        indent_char = "\t" if "\t" in text[: smap.utf16_to_py(anchor_start)] else " "
        indent_prefix = indent_char * anchor_column
        indented = _indent_py_block(clean_code, indent_prefix)
        sep = "\n\n"
        return {
            "ok": True,
            "edits": [{"start": anchor_end, "end": anchor_end, "replacement": f"{sep}{indented}"}],
        }

    if position.startswith("inside:"):
        if not has_anchor:
            return {"ok": False, "error": "inside: position requires an anchor symbol", "edits": []}
        try:
            tree = ast.parse(text, filename=abs_path)
        except SyntaxError as e:
            return {"ok": False, "error": f"Cannot parse file for inside: create: {e.msg}", "edits": []}

        anchor_start_py = smap.utf16_to_py(anchor_start)
        anchor_end_py = smap.utf16_to_py(anchor_end)

        # Locate the matching ClassDef or FunctionDef
        target_node: Optional[ast.AST] = None
        for node in ast.walk(tree):
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                ns = smap.pos_to_py(node.lineno, node.col_offset)
                ne = smap.pos_to_py(node.end_lineno or node.lineno, node.end_col_offset or 0)
                if ns >= anchor_start_py and ne <= anchor_end_py + 2:
                    if target_node is None or (ne - ns) > (
                        smap.pos_to_py(getattr(target_node, "end_lineno", 1), getattr(target_node, "end_col_offset", 0))
                        - smap.pos_to_py(getattr(target_node, "lineno", 1), getattr(target_node, "col_offset", 0))
                    ):
                        target_node = node

        if target_node is None or not getattr(target_node, "body", None):
            return {"ok": False, "error": "Could not locate container AST body for inside: create", "edits": []}

        body: List[ast.stmt] = target_node.body  # type: ignore[attr-defined]
        step = _detect_indent_step(text)
        # Determine child indent from existing body statements
        child_col = body[0].col_offset
        if child_col > anchor_column:
            line_text = smap.lines[body[0].lineno - 1]
            child_indent = line_text[: len(line_text) - len(line_text.lstrip(" \t"))]
        else:
            parent_line = smap.lines[target_node.lineno - 1]  # type: ignore[attr-defined]
            parent_indent = parent_line[: len(parent_line) - len(parent_line.lstrip(" \t"))]
            child_indent = parent_indent + step

        indented = _indent_py_block(clean_code, child_indent)

        # If body is solely `pass` or `...`, replace it cleanly
        if len(body) == 1 and (
            isinstance(body[0], ast.Pass)
            or (
                isinstance(body[0], ast.Expr)
                and isinstance(body[0].value, ast.Constant)
                and body[0].value.value is Ellipsis
            )
        ):
            p_start = smap.py_to_utf16(smap.line_start_py(body[0].lineno))
            p_end = smap.py_to_utf16(smap.line_end_py(body[0].end_lineno or body[0].lineno))
            return {
                "ok": True,
                "edits": [{"start": p_start, "end": p_end, "replacement": indented}],
            }

        last_stmt = body[-1]
        insert_py = smap.line_end_py(last_stmt.end_lineno or last_stmt.lineno)
        u16 = smap.py_to_utf16(insert_py)
        return {
            "ok": True,
            "edits": [{"start": u16, "end": u16, "replacement": f"\n\n{indented}"}],
        }

    return {"ok": False, "error": f"Unsupported create position: {position}", "edits": []}


# --- Scope Analysis (Shared by Auto-Imports & Diagnostics) ---


def _collect_target_names(target: ast.AST, out: Set[str]) -> None:
    if isinstance(target, ast.Name):
        out.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            _collect_target_names(elt, out)
    elif isinstance(target, ast.Starred):
        _collect_target_names(target.value, out)


def _collect_pattern_names(pattern: ast.AST, out: Set[str]) -> None:
    name = getattr(pattern, "name", None)
    if isinstance(name, str):
        out.add(name)
    rest = getattr(pattern, "rest", None)
    if isinstance(rest, str):
        out.add(rest)
    for child in ast.iter_child_nodes(pattern):
        _collect_pattern_names(child, out)


def _collect_scope_bindings(stmts: List[ast.stmt], include_nested_defs: bool = False) -> Set[str]:
    """Collect all names bound directly in a scope's statement list (excluding inner functions/classes)."""
    bound: Set[str] = set()

    def walk_stmt(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            bound.add(node.name)
            return
        if isinstance(node, ast.ClassDef):
            bound.add(node.name)
            return
        if isinstance(node, ast.Import):
            for a in node.names:
                bound.add(a.asname or a.name.split(".")[0])
            return
        if isinstance(node, ast.ImportFrom):
            for a in node.names:
                if a.name != "*":
                    bound.add(a.asname or a.name)
            return
        if isinstance(node, ast.Assign):
            for t in node.targets:
                _collect_target_names(t, bound)
        elif isinstance(node, ast.AnnAssign):
            _collect_target_names(node.target, bound)
        elif isinstance(node, ast.AugAssign):
            _collect_target_names(node.target, bound)
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            _collect_target_names(node.target, bound)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    _collect_target_names(item.optional_vars, bound)
        elif isinstance(node, ast.ExceptHandler):
            if node.name:
                bound.add(node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            bound.update(node.names)
        elif hasattr(ast, "TypeAlias") and isinstance(node, ast.TypeAlias):
            bound.add(node.name.id)
        elif hasattr(ast, "match_case") and isinstance(node, ast.match_case):
            _collect_pattern_names(node.pattern, bound)
        elif isinstance(node, ast.NamedExpr):
            _collect_target_names(node.target, bound)

        # Recurse into compound statements (if/try/for/with/while/match) but not nested defs/lambdas/comps
        if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return
        for child in ast.iter_child_nodes(node):
            walk_stmt(child)

    for s in stmts:
        walk_stmt(s)
    return bound


def _find_unbound_names(tree: ast.Module, fe: Optional[FileEntry] = None) -> List[Tuple[str, int]]:
    """Return list of (name, lineno) for Load-context ast.Name nodes not bound in any enclosing scope."""
    module_bindings = _collect_scope_bindings(tree.body) | BUILTIN_NAMES
    # If file has `from x import *`, skip undefined-name checks (wildcard imports hide names)
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom) and any(a.name == "*" for a in stmt.names):
            return []

    unbound: List[Tuple[str, int]] = []

    def visit(node: ast.AST, env: Set[str]) -> None:
        if isinstance(node, ast.Name):
            if isinstance(node.ctx, ast.Load) and node.id not in env:
                unbound.append((node.id, getattr(node, "lineno", 1)))
            return

        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            # Decorators, defaults, annotations are evaluated in outer env
            for d in node.decorator_list:
                visit(d, env)
            for d in node.args.defaults + [x for x in node.args.kw_defaults if x is not None]:
                visit(d, env)
            type_params = getattr(node, "type_params", None) or []
            tp_names = {getattr(tp, "name", "") for tp in type_params} - {""}
            ann_env = env | tp_names
            for arg in (
                node.args.posonlyargs
                + node.args.args
                + node.args.kwonlyargs
                + ([node.args.vararg] if node.args.vararg else [])
                + ([node.args.kwarg] if node.args.kwarg else [])
            ):
                if arg.annotation:
                    visit(arg.annotation, ann_env)
            if node.returns:
                visit(node.returns, ann_env)

            param_names = {
                arg.arg
                for arg in (
                    node.args.posonlyargs
                    + node.args.args
                    + node.args.kwonlyargs
                    + ([node.args.vararg] if node.args.vararg else [])
                    + ([node.args.kwarg] if node.args.kwarg else [])
                )
            }
            local_env = ann_env | param_names | _collect_scope_bindings(node.body)
            for s in node.body:
                visit(s, local_env)
            return

        if isinstance(node, ast.ClassDef):
            for d in node.decorator_list:
                visit(d, env)
            type_params = getattr(node, "type_params", None) or []
            tp_names = {getattr(tp, "name", "") for tp in type_params} - {""}
            cls_outer = env | tp_names
            for b in node.bases:
                visit(b, cls_outer)
            for kw in node.keywords:
                visit(kw.value, cls_outer)
            # Inside class body, class-level bindings are visible in class body statements,
            # while methods see outer env (not class body directly, except via self/Class)
            cls_body_env = cls_outer | _collect_scope_bindings(node.body)
            for s in node.body:
                if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    visit(s, cls_outer)
                else:
                    visit(s, cls_body_env)
            return

        if isinstance(node, ast.Lambda):
            for d in node.args.defaults + [x for x in node.args.kw_defaults if x is not None]:
                visit(d, env)
            param_names = {
                arg.arg
                for arg in (
                    node.args.posonlyargs
                    + node.args.args
                    + node.args.kwonlyargs
                    + ([node.args.vararg] if node.args.vararg else [])
                    + ([node.args.kwarg] if node.args.kwarg else [])
                )
            }
            visit(node.body, env | param_names)
            return

        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            comp_env = set(env)
            for gen in node.generators:
                visit(gen.iter, comp_env)
                _collect_target_names(gen.target, comp_env)
                for cond in gen.ifs:
                    visit(cond, comp_env)
            if isinstance(node, ast.DictComp):
                visit(node.key, comp_env)
                visit(node.value, comp_env)
            else:
                visit(node.elt, comp_env)
            return

        if isinstance(node, ast.Attribute):
            # Only visit the receiver expression, not `.attr`
            visit(node.value, env)
            return

        if isinstance(node, ast.ExceptHandler):
            if node.type:
                visit(node.type, env)
            sub_env = env | ({node.name} if node.name else set())
            for s in node.body:
                visit(s, sub_env)
            return

        for child in ast.iter_child_nodes(node):
            visit(child, env)

    for s in tree.body:
        visit(s, module_bindings)
    return unbound


# --- Auto-Imports ---


def compute_auto_imports(ws: PythonWorkspace, touched_abs: List[str]) -> Dict[str, Any]:
    applied: List[str] = []
    ambiguous: List[Dict[str, Any]] = []
    edits: List[Dict[str, str]] = []

    for abs_p in touched_abs:
        real_abs = os.path.realpath(os.path.abspath(abs_p))
        rel_p = to_posix_rel(ws.root_dir, real_abs)
        fe = ws.files.get(rel_p)
        if not fe or not fe.tree:
            continue

        unbound = _find_unbound_names(fe.tree, fe)
        if not unbound:
            continue

        seen_names: Set[str] = set()
        new_text = fe.content
        changed = False

        for name, _ in unbound:
            if name in seen_names:
                continue
            seen_names.add(name)

            # 1. Workspace exported symbols
            ws_cands = [
                mod for mod, _ in ws.exported_by_name.get(name, []) if mod != fe.module_name
            ]
            # Deduplicate modules
            ws_cands = sorted(set(ws_cands))

            stmt: Optional[str] = None
            if len(ws_cands) == 1:
                stmt = f"from {ws_cands[0]} import {name}"
            elif len(ws_cands) > 1:
                ambiguous.append(
                    {
                        "identifier": name,
                        "file": rel_p,
                        "candidates": [f"from {m} import {name}" for m in ws_cands],
                    }
                )
                continue
            elif name in STDLIB_SYMBOLS:
                stmt = f"from {STDLIB_SYMBOLS[name]} import {name}"
            elif name in STDLIB_MODULES:
                stmt = f"import {name}"

            if stmt:
                plan = plan_py_import(new_text, stmt)
                if plan["ok"] and plan["edits"]:
                    smap = SourceMap(new_text)
                    # Apply planned edits right-to-left
                    for pe in sorted(plan["edits"], key=lambda e: e["start"], reverse=True):
                        s_py = smap.utf16_to_py(pe["start"])
                        e_py = smap.utf16_to_py(pe["end"])
                        new_text = new_text[:s_py] + pe["replacement"] + new_text[e_py:]
                    applied.append(f"{rel_p}: {stmt}")
                    changed = True

        if changed:
            edits.append({"absPath": fe.abs_path, "newText": new_text})

    return {"applied": applied, "ambiguous": ambiguous, "edits": edits}


# --- Diagnostics ---


def _check_call_arity(
    call: ast.Call,
    target_fn: ast.FunctionDef | ast.AsyncFunctionDef,
    is_bound_method: bool,
) -> Optional[str]:
    """Validate positional & keyword argument counts against target_fn.args."""
    # Skip dynamic *args / **kwargs unpacking at call site
    if any(isinstance(a, ast.Starred) for a in call.args):
        return None
    if any(kw.arg is None for kw in call.keywords):
        return None

    args_spec = target_fn.args
    pos_params = list(args_spec.posonlyargs) + list(args_spec.args)
    if is_bound_method and pos_params:
        # Drop `self` or `cls` unless @staticmethod
        is_static = any(
            _base_name(d.func if isinstance(d, ast.Call) else d) == "staticmethod"
            for d in target_fn.decorator_list
        )
        if not is_static:
            pos_params = pos_params[1:]

    num_defaults = len(args_spec.defaults)
    # Note: defaults align with the LAST num_defaults of (posonlyargs + args)
    total_pos = len(pos_params)
    min_pos = max(0, total_pos - num_defaults)
    has_vararg = args_spec.vararg is not None
    has_kwarg = args_spec.kwarg is not None

    pos_names = [a.arg for a in pos_params]
    posonly_count = len(args_spec.posonlyargs) - (1 if (is_bound_method and len(args_spec.posonlyargs) > 0) else 0)
    kwonly_names = {a.arg for a in args_spec.kwonlyargs}
    required_kwonly = {
        a.arg for a, d in zip(args_spec.kwonlyargs, args_spec.kw_defaults) if d is None
    }

    n_pos_given = len(call.args)
    if not has_vararg and n_pos_given > total_pos:
        return f"{target_fn.name}() takes at most {total_pos} positional argument(s) but {n_pos_given} were given"

    provided_kw: Set[str] = set()
    for kw in call.keywords:
        assert kw.arg is not None
        if kw.arg in provided_kw:
            return f"{target_fn.name}() got multiple values for keyword argument '{kw.arg}'"
        provided_kw.add(kw.arg)
        if kw.arg not in pos_names[max(0, posonly_count):] and kw.arg not in kwonly_names and not has_kwarg:
            return f"{target_fn.name}() got an unexpected keyword argument '{kw.arg}'"

    # Check missing required positional params
    missing_pos: List[str] = []
    for idx in range(min_pos):
        pname = pos_names[idx]
        if idx >= n_pos_given and pname not in provided_kw:
            missing_pos.append(pname)
    if missing_pos:
        return f"{target_fn.name}() missing {len(missing_pos)} required argument(s): {', '.join(missing_pos)}"

    # Check missing required kw-only params
    missing_kw = sorted(required_kwonly - provided_kw)
    if missing_kw:
        return f"{target_fn.name}() missing required keyword-only argument(s): {', '.join(missing_kw)}"

    return None


def collect_diagnostics(ws: PythonWorkspace, abs_files: List[str]) -> Dict[str, Any]:
    diags: List[Dict[str, Any]] = []
    truncated = False
    limit = 40

    def add_diag(rel_file: str, line: int, code: str, message: str, sym_id: Optional[str] = None) -> None:
        nonlocal truncated
        if len(diags) >= limit:
            truncated = True
            return
        d: Dict[str, Any] = {
            "file": rel_file,
            "line": line,
            "code": code,
            "message": message,
        }
        if sym_id:
            d["symbol"] = sym_id
        diags.append(d)

    def enclosing_sym_id(fe: FileEntry, line: int) -> Optional[str]:
        best: Optional[Dict[str, Any]] = None
        for s in fe.symbols:
            if s["startLine"] <= line <= s["endLine"]:
                if best is None or (s["endLine"] - s["startLine"]) < (best["endLine"] - best["startLine"]):
                    best = s
        return best["id"] if best else None

    for abs_p in abs_files:
        if truncated:
            break
        real_abs = os.path.realpath(os.path.abspath(abs_p))
        rel_p = to_posix_rel(ws.root_dir, real_abs)
        fe = ws.files.get(rel_p)
        if not fe:
            continue

        # 1. Syntax error
        if fe.parse_err is not None:
            add_diag(rel_p, fe.parse_err[0], "PY0001", fe.parse_err[1])
            continue
        if fe.tree is None:
            continue

        # 2. Unresolved local imports (`from workspace_mod import missing`)
        for stmt in fe.tree.body:
            if isinstance(stmt, ast.ImportFrom):
                base_mod = ws._resolve_relative_module(fe, stmt.level, stmt.module)
                if base_mod in ws.module_to_rel:
                    for alias in stmt.names:
                        if alias.name == "*":
                            continue
                        sub_mod = f"{base_mod}.{alias.name}"
                        if sub_mod in ws.module_to_rel:
                            continue
                        if ws.resolve_symbol_in_module(base_mod, alias.name) is None:
                            add_diag(
                                rel_p,
                                stmt.lineno,
                                "PY0002",
                                f"Cannot import name '{alias.name}' from '{base_mod}'",
                            )

        # 3. Undefined names
        seen_undef: Set[Tuple[str, int]] = set()
        for name, line in _find_unbound_names(fe.tree, fe):
            if (name, line) in seen_undef:
                continue
            seen_undef.add((name, line))
            add_diag(
                rel_p,
                line,
                "PY0003",
                f"Name '{name}' is not defined",
                enclosing_sym_id(fe, line),
            )

        # 4. Call arity & missing workspace module attributes
        for sym in fe.symbols:
            if truncated:
                break
            sym_node = fe.sym_nodes.get(sym["id"])
            if sym_node is None:
                continue
            parent_cls_id = sym.get("parentId")
            local_var_types: Dict[str, str] = {}

            if isinstance(sym_node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for arg in sym_node.args.posonlyargs + sym_node.args.args + sym_node.args.kwonlyargs:
                    tname = _extract_type_name(arg.annotation)
                    if tname:
                        cid = ws._resolve_type_to_class_id(fe, tname)
                        if cid:
                            local_var_types[arg.arg] = cid
                for sub in ast.walk(sym_node):
                    if isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Name):
                        tname = _extract_type_name(sub.annotation)
                        if tname:
                            cid = ws._resolve_type_to_class_id(fe, tname)
                            if cid:
                                local_var_types[sub.target.id] = cid
                    elif isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
                        if isinstance(sub.value, ast.Call):
                            cname = _base_name(sub.value.func)
                            if cname:
                                cid = ws._resolve_type_to_class_id(fe, cname)
                                if cid:
                                    local_var_types[sub.targets[0].id] = cid

            # Walk statements inside symbol (skip nested methods when sym is ClassDef)
            walk_roots: List[ast.AST] = []
            if isinstance(sym_node, ast.ClassDef):
                walk_roots = [
                    it for it in sym_node.body if not isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                ]
            else:
                walk_roots = [sym_node]

            for wroot in walk_roots:
                for sub in ast.walk(wroot):
                    if truncated:
                        break
                    if isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name):
                        imp = fe.imports.get(sub.value.id)
                        if imp and imp.kind == "module" and imp.module_path in ws.module_to_rel:
                            if (
                                ws.resolve_symbol_in_module(imp.module_path, sub.attr) is None
                                and f"{imp.module_path}.{sub.attr}" not in ws.module_to_rel
                            ):
                                add_diag(
                                    rel_p,
                                    getattr(sub, "lineno", sym["startLine"]),
                                    "PY0005",
                                    f"Module '{imp.module_path}' has no attribute '{sub.attr}'",
                                    sym["id"],
                                )
                    if isinstance(sub, ast.Call):
                        target_id: Optional[str] = None
                        is_bound = False
                        fn = sub.func
                        if isinstance(fn, ast.Name):
                            target_id = ws.resolve_name_in_file(fe, fn.id)
                            is_bound = False
                        elif isinstance(fn, ast.Attribute):
                            if isinstance(fn.value, ast.Name):
                                vname = fn.value.id
                                if vname in ("self", "cls") and parent_cls_id:
                                    target_id = ws.resolve_class_method(parent_cls_id, fn.attr)
                                    is_bound = True
                                elif vname in local_var_types:
                                    target_id = ws.resolve_class_method(local_var_types[vname], fn.attr)
                                    is_bound = True
                                else:
                                    imp = fe.imports.get(vname)
                                    if imp and imp.kind == "module":
                                        target_id = ws.resolve_symbol_in_module(imp.module_path, fn.attr)
                                        is_bound = False
                            elif (
                                isinstance(fn.value, ast.Attribute)
                                and isinstance(fn.value.value, ast.Name)
                                and fn.value.value.id == "self"
                                and parent_cls_id
                            ):
                                tname = fe.class_attrs.get(parent_cls_id, {}).get(fn.value.attr)
                                if tname:
                                    cid = ws._resolve_type_to_class_id(fe, tname)
                                    if cid:
                                        target_id = ws.resolve_class_method(cid, fn.attr)
                                        is_bound = True

                        if target_id and target_id in ws.sym_by_id:
                            tsym = ws.sym_by_id[target_id]
                            tfe = ws.files.get(tsym["file"])
                            tnode = tfe.sym_nodes.get(target_id) if tfe else None
                            if isinstance(tnode, (ast.FunctionDef, ast.AsyncFunctionDef)):
                                err_msg = _check_call_arity(sub, tnode, is_bound)
                                if err_msg:
                                    add_diag(
                                        rel_p,
                                        getattr(sub, "lineno", sym["startLine"]),
                                        "PY0004",
                                        err_msg,
                                        sym["id"],
                                    )

    return {"diagnostics": diags, "truncated": truncated}


# --- Compiler-Grade Multi-File Rename ---


def _find_attr_name_span_u16(smap: SourceMap, node: ast.Attribute) -> Optional[Tuple[int, int]]:
    """Find the exact UTF-16 [start, end] span of `attr` in `expr.attr`."""
    end_line = getattr(node, "end_lineno", None)
    end_col = getattr(node, "end_col_offset", None)
    if end_line is None or end_col is None:
        return None
    end_py = smap.pos_to_py(end_line, end_col)
    start_py = end_py - len(node.attr)
    if start_py >= 0 and smap.text[start_py:end_py] == node.attr:
        return (smap.py_to_utf16(start_py), smap.py_to_utf16(end_py))
    return None


def _find_import_alias_span_u16(
    smap: SourceMap, stmt: ast.ImportFrom, alias: ast.alias
) -> Optional[Tuple[int, int]]:
    """Find the exact UTF-16 [start, end] span of `alias.name` inside `from mod import alias.name [as ...]`."""
    s_line = getattr(alias, "lineno", stmt.lineno)
    e_line = getattr(alias, "end_lineno", stmt.end_lineno or stmt.lineno)
    col = getattr(alias, "col_offset", 0)
    start_py = smap.pos_to_py(s_line, col)
    end_py = smap.line_end_py(e_line)
    segment = smap.text[start_py:end_py]
    # Look for `alias.name` after `import` if on the stmt line, or at start of alias span
    if segment.startswith(alias.name) and (
        len(segment) == len(alias.name) or not (segment[len(alias.name)].isalnum() or segment[len(alias.name)] == "_")
    ):
        return (smap.py_to_utf16(start_py), smap.py_to_utf16(start_py + len(alias.name)))
    m = re.search(rf"\b({re.escape(alias.name)})\b", segment)
    if m:
        p = start_py + m.start(1)
        return (smap.py_to_utf16(p), smap.py_to_utf16(p + len(alias.name)))
    return None


def _collect_unshadowed_name_spans(
    fe: FileEntry,
    tree: ast.Module,
    target_name: str,
) -> List[Tuple[int, int]]:
    """Collect UTF-16 spans of all `ast.Name(id=target_name)` bound to module scope (not shadowed locally)."""
    spans: List[Tuple[int, int]] = []
    smap = fe.smap

    def visit(node: ast.AST, shadowed: bool) -> None:
        if isinstance(node, ast.Name):
            if not shadowed and node.id == target_name:
                sp = smap.pos_to_py(node.lineno, node.col_offset)
                ep = sp + len(target_name)
                if smap.text[sp:ep] == target_name:
                    spans.append((smap.py_to_utf16(sp), smap.py_to_utf16(ep)))
            return

        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for d in node.decorator_list:
                visit(d, shadowed)
            for d in node.args.defaults + [x for x in node.args.kw_defaults if x is not None]:
                visit(d, shadowed)
            for arg in (
                node.args.posonlyargs
                + node.args.args
                + node.args.kwonlyargs
                + ([node.args.vararg] if node.args.vararg else [])
                + ([node.args.kwarg] if node.args.kwarg else [])
            ):
                if arg.annotation:
                    visit(arg.annotation, shadowed)
            if node.returns:
                visit(node.returns, shadowed)

            param_names = {
                a.arg
                for a in (
                    node.args.posonlyargs
                    + node.args.args
                    + node.args.kwonlyargs
                    + ([node.args.vararg] if node.args.vararg else [])
                    + ([node.args.kwarg] if node.args.kwarg else [])
                )
            }
            local_bound = _collect_scope_bindings(node.body)
            # Check if `global target_name` is declared
            is_global = any(
                isinstance(s, ast.Global) and target_name in s.names for s in ast.walk(node)
            )
            inner_shadowed = shadowed or (not is_global and (target_name in param_names or target_name in local_bound))
            for s in node.body:
                visit(s, inner_shadowed)
            return

        if isinstance(node, ast.ClassDef):
            for d in node.decorator_list:
                visit(d, shadowed)
            for b in node.bases:
                visit(b, shadowed)
            for kw in node.keywords:
                visit(kw.value, shadowed)
            for s in node.body:
                visit(s, shadowed)
            return

        if isinstance(node, ast.Attribute):
            visit(node.value, shadowed)
            return

        for child in ast.iter_child_nodes(node):
            visit(child, shadowed)

    for s in tree.body:
        visit(s, False)
    return spans


def compute_rename(ws: PythonWorkspace, symbol_id: str, new_name: str) -> Dict[str, Any]:
    if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", new_name) or keyword.iskeyword(new_name):
        return {"ok": False, "error": f"Invalid Python identifier: {new_name}", "totalLocations": 0}

    sym = ws.sym_by_id.get(symbol_id)
    if not sym:
        return {"ok": False, "error": f"Symbol not found: {symbol_id}", "totalLocations": 0}

    old_name = sym["name"]
    if old_name == new_name:
        return {"ok": True, "totalLocations": 0, "editsByFile": {}, "fileHashes": {}}

    def_fe = ws.files.get(sym["file"])
    if not def_fe or not def_fe.tree:
        return {"ok": False, "error": f"Defining file not parsed: {sym['file']}", "totalLocations": 0}

    edits_by_file: Dict[str, List[Dict[str, Any]]] = {}
    seen_spans: Dict[str, Set[Tuple[int, int]]] = {}

    def add_span(fe: FileEntry, start_u16: int, end_u16: int) -> None:
        s_set = seen_spans.setdefault(fe.abs_path, set())
        if (start_u16, end_u16) in s_set:
            return
        s_set.add((start_u16, end_u16))
        edits_by_file.setdefault(fe.abs_path, []).append(
            {"start": start_u16, "end": end_u16, "replacement": new_name}
        )

    parent_cls_id = sym.get("parentId")

    if parent_cls_id:
        # --- Method rename ---
        # Collect target class + any subclasses/implementations that define or inherit this method
        related_classes: Set[str] = {parent_cls_id}
        for impl_id in ws.find_implementations(parent_cls_id, 50):
            related_classes.add(impl_id)

        # 1. Rename definition in defining class (and overriding subclasses)
        for cid in related_classes:
            csym = ws.sym_by_id.get(cid)
            if not csym:
                continue
            cfe = ws.files.get(csym["file"])
            if not cfe:
                continue
            mid = cfe.class_methods.get(cid, {}).get(old_name)
            if mid and mid in cfe.symbol_by_id:
                msym = cfe.symbol_by_id[mid]
                ns = msym["nameStart"]
                add_span(cfe, ns, ns + len(old_name))

        # 2. Rename attribute accesses across all workspace files
        for fe in ws.files.values():
            if not fe.tree:
                continue
            for fsym in fe.symbols:
                fnode = fe.sym_nodes.get(fsym["id"])
                if fnode is None:
                    continue
                fparent = fsym.get("parentId")
                local_var_types: Dict[str, str] = {}
                if isinstance(fnode, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    for arg in fnode.args.posonlyargs + fnode.args.args + fnode.args.kwonlyargs:
                        tname = _extract_type_name(arg.annotation)
                        if tname:
                            cid = ws._resolve_type_to_class_id(fe, tname)
                            if cid:
                                local_var_types[arg.arg] = cid
                    for sub in ast.walk(fnode):
                        if isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Name):
                            tname = _extract_type_name(sub.annotation)
                            if tname:
                                cid = ws._resolve_type_to_class_id(fe, tname)
                                if cid:
                                    local_var_types[sub.target.id] = cid
                        elif isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
                            if isinstance(sub.value, ast.Call):
                                cname = _base_name(sub.value.func)
                                if cname:
                                    cid = ws._resolve_type_to_class_id(fe, cname)
                                    if cid:
                                        local_var_types[sub.targets[0].id] = cid

                for sub in ast.walk(fnode):
                    if not isinstance(sub, ast.Attribute) or sub.attr != old_name:
                        continue
                    matched = False
                    if isinstance(sub.value, ast.Name):
                        vname = sub.value.id
                        if vname in ("self", "cls") and fparent in related_classes:
                            matched = True
                        elif vname in local_var_types and local_var_types[vname] in related_classes:
                            matched = True
                        else:
                            cid = ws.resolve_name_in_file(fe, vname)
                            if cid in related_classes:
                                matched = True
                    elif (
                        isinstance(sub.value, ast.Attribute)
                        and isinstance(sub.value.value, ast.Name)
                        and sub.value.value.id == "self"
                        and fparent
                    ):
                        tname = fe.class_attrs.get(fparent, {}).get(sub.value.attr)
                        if tname:
                            cid = ws._resolve_type_to_class_id(fe, tname)
                            if cid in related_classes:
                                matched = True
                    if matched:
                        span = _find_attr_name_span_u16(fe.smap, sub)
                        if span:
                            add_span(fe, span[0], span[1])
    else:
        # --- Top-level symbol rename (function, class, const, type) ---
        def_mod = def_fe.module_name
        # 1. Definition name in defining file
        ns = sym["nameStart"]
        add_span(def_fe, ns, ns + len(old_name))

        # 2. All unshadowed Name references in defining file
        for sp, ep in _collect_unshadowed_name_spans(def_fe, def_fe.tree, old_name):
            add_span(def_fe, sp, ep)

        # 3. References in all other workspace files
        for fe in ws.files.values():
            if fe.rel_path == def_fe.rel_path or not fe.tree:
                continue

            imported_unaliased = False
            for stmt in fe.tree.body:
                if isinstance(stmt, ast.ImportFrom):
                    base_mod = ws._resolve_relative_module(fe, stmt.level, stmt.module)
                    for alias in stmt.names:
                        if alias.name == old_name:
                            resolved = ws.resolve_symbol_in_module(base_mod, alias.name)
                            if resolved == symbol_id:
                                span = _find_import_alias_span_u16(fe.smap, stmt, alias)
                                if span:
                                    add_span(fe, span[0], span[1])
                                if alias.asname is None:
                                    imported_unaliased = True

            if imported_unaliased:
                for sp, ep in _collect_unshadowed_name_spans(fe, fe.tree, old_name):
                    add_span(fe, sp, ep)

            # Check `mod.old_name` attribute accesses
            for sub in ast.walk(fe.tree):
                if isinstance(sub, ast.Attribute) and sub.attr == old_name and isinstance(sub.value, ast.Name):
                    imp = fe.imports.get(sub.value.id)
                    if imp and imp.kind == "module":
                        if ws.resolve_symbol_in_module(imp.module_path, old_name) == symbol_id:
                            span = _find_attr_name_span_u16(fe.smap, sub)
                            if span:
                                add_span(fe, span[0], span[1])

    # Sort spans descending per file and compute fileHashes
    total = 0
    file_hashes: Dict[str, str] = {}
    for abs_p, spans in edits_by_file.items():
        spans.sort(key=lambda e: e["start"], reverse=True)
        total += len(spans)
        rel_p = to_posix_rel(ws.root_dir, abs_p)
        fe = ws.files.get(rel_p)
        if fe:
            file_hashes[abs_p] = full_sha(fe.content)

    return {
        "ok": True,
        "totalLocations": total,
        "editsByFile": edits_by_file,
        "fileHashes": file_hashes,
    }
