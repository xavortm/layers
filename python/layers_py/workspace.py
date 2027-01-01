"""Workspace state, Python AST symbol extraction, module resolution, and edge graph."""

from __future__ import annotations

import ast
import os
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

from util import IGNORED_DIRS, SourceMap, is_test_file, short_sha, to_posix_rel

ENUM_BASES = {"Enum", "IntEnum", "StrEnum", "Flag", "IntFlag", "ReprEnum"}
INTERFACE_BASES = {"Protocol", "ABC", "ABCMeta"}
TYPE_CALL_NAMES = {"TypeVar", "NewType", "ParamSpec", "TypeVarTuple", "TypedDict", "NamedTuple"}


@dataclass
class ImportBinding:
    """Represents a name bound by an import statement in a file."""
    local_name: str
    kind: str  # "module" | "symbol"
    module_path: str  # resolved dotted module path
    orig_name: Optional[str] = None  # for `from m import orig as local`
    lineno: int = 1
    is_aliased: bool = False


@dataclass
class FileEntry:
    rel_path: str
    abs_path: str
    module_name: str  # primary dotted module name (e.g. "app.ledger.service")
    alt_module_names: List[str]  # e.g. ["src.app.ledger.service"]
    is_pkg_init: bool
    is_test: bool
    content: str
    smap: SourceMap
    tree: Optional[ast.Module]
    parse_err: Optional[Tuple[int, str]]
    symbols: List[Dict[str, Any]] = field(default_factory=list)
    symbol_by_id: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    symbol_by_name: Dict[str, Dict[str, Any]] = field(default_factory=dict)  # top-level name -> sym
    sym_nodes: Dict[str, ast.AST] = field(default_factory=dict)  # sym_id -> AST node
    imports: Dict[str, ImportBinding] = field(default_factory=dict)  # local_name -> ImportBinding
    all_exports: Optional[Set[str]] = None
    # Class metadata for method/attribute/subclass resolution
    class_bases: Dict[str, List[str]] = field(default_factory=dict)  # class sym_id -> base names
    class_methods: Dict[str, Dict[str, str]] = field(default_factory=dict)  # class sym_id -> {method_name: method_sym_id}
    class_attrs: Dict[str, Dict[str, str]] = field(default_factory=dict)  # class sym_id -> {attr_name: type_name}


def _expr_to_str(node: Optional[ast.AST]) -> str:
    if node is None:
        return ""
    try:
        return ast.unparse(node)
    except Exception:
        return ""


def _base_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Subscript):
        return _base_name(node.value)
    return ""


def _format_func_signature(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    prefix = "async def " if isinstance(node, ast.AsyncFunctionDef) else "def "
    args_str = _expr_to_str(node.args)
    ret_str = f" -> {_expr_to_str(node.returns)}" if node.returns is not None else ""
    sig = f"{prefix}{node.name}({args_str}){ret_str}"
    if len(sig) > 160:
        sig = sig[:157] + "..."
    return sig


def _format_class_signature(node: ast.ClassDef) -> str:
    bases = [_expr_to_str(b) for b in node.bases]
    for kw in node.keywords:
        if kw.arg:
            bases.append(f"{kw.arg}={_expr_to_str(kw.value)}")
    decs = []
    for d in node.decorator_list:
        dname = _base_name(d.func if isinstance(d, ast.Call) else d)
        if dname == "dataclass":
            decs.append("@dataclass ")
            break
    base_part = f"({', '.join(bases)})" if bases else ""
    sig = f"{''.join(decs)}class {node.name}{base_part}"
    if len(sig) > 160:
        sig = sig[:157] + "..."
    return sig


def _find_contiguous_comment_start_line(lines: List[str], first_line: int, indent_col: int) -> int:
    """Walk upward from first_line (1-indexed) to include contiguous `#` doc-comments at the same indent."""
    cur = first_line
    while cur > 1:
        prev = lines[cur - 2]
        stripped = prev.lstrip(" \t")
        if not stripped.startswith("#"):
            break
        # Don't swallow shebangs, encoding cookies, or section dividers like `# ---`
        if cur - 1 == 1 and (stripped.startswith("#!") or "coding:" in stripped or "coding=" in stripped):
            break
        prev_indent = len(prev) - len(stripped)
        if prev_indent != indent_col:
            break
        cur -= 1
    return cur


def _find_name_utf16_offset(
    smap: SourceMap,
    node: ast.AST,
    name: str,
    keyword_prefix: Optional[str] = None,
) -> int:
    """Locate the UTF-16 offset of the declared identifier name on the node's header line."""
    lineno = getattr(node, "lineno", 1)
    col = getattr(node, "col_offset", 0)
    start_py = smap.pos_to_py(lineno, col)
    line_end_py = smap.line_end_py(lineno)
    header = smap.text[start_py:line_end_py]
    if keyword_prefix:
        m = re.search(rf"\b{re.escape(keyword_prefix)}\s+({re.escape(name)})\b", header)
        if m:
            return smap.py_to_utf16(start_py + m.start(1))
    m = re.search(rf"\b({re.escape(name)})\b", header)
    if m:
        return smap.py_to_utf16(start_py + m.start(1))
    return smap.py_to_utf16(start_py)


def _extract_all_exports(tree: ast.Module) -> Optional[Set[str]]:
    for stmt in tree.body:
        target_id = None
        val = None
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            target_id = stmt.targets[0].id
            val = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            target_id = stmt.target.id
            val = stmt.value
        if target_id == "__all__" and isinstance(val, (ast.List, ast.Tuple, ast.Set)):
            names: Set[str] = set()
            for elt in val.elts:
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                    names.add(elt.value)
            return names
    return None


def _extract_type_name(ann: Optional[ast.AST]) -> Optional[str]:
    """Extract the primary class/type name from a simple annotation like `Store`, `models.Store`, `Optional[Store]`."""
    if ann is None:
        return None
    if isinstance(ann, ast.Name):
        return ann.id
    if isinstance(ann, ast.Attribute):
        return ann.attr
    if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
        # String forward ref like "Store"
        m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_\.]*)", ann.value)
        if m:
            return m.group(1).split(".")[-1]
        return None
    if isinstance(ann, ast.Subscript):
        base = _base_name(ann.value)
        if base in ("Optional", "Annotated", "ClassVar", "Final"):
            if isinstance(ann.slice, ast.Tuple) and ann.slice.elts:
                return _extract_type_name(ann.slice.elts[0])
            return _extract_type_name(ann.slice)
        return base
    if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
        left = _extract_type_name(ann.left)
        if left and left != "None":
            return left
        return _extract_type_name(ann.right)
    return None


def _collect_annotation_names(node: Optional[ast.AST], out: List[Tuple[str, int, Optional[str]]]) -> None:
    """Collect (name, lineno, qualifier_or_None) referenced in a type annotation AST."""
    if node is None:
        return
    if isinstance(node, ast.Name):
        out.append((node.id, getattr(node, "lineno", 1), None))
    elif isinstance(node, ast.Attribute):
        if isinstance(node.value, ast.Name):
            out.append((node.attr, getattr(node, "lineno", 1), node.value.id))
        else:
            _collect_annotation_names(node.value, out)
    elif isinstance(node, ast.Constant) and isinstance(node.value, str):
        # Forward reference string annotation
        try:
            sub = ast.parse(node.value, mode="eval").body
            _collect_annotation_names(sub, out)
        except SyntaxError:
            pass
    else:
        for child in ast.iter_child_nodes(node):
            _collect_annotation_names(child, out)


class PythonWorkspace:
    def __init__(self, root_dir: str) -> None:
        self.root_dir = os.path.realpath(os.path.abspath(root_dir))
        self.files: Dict[str, FileEntry] = {}  # rel_path -> FileEntry
        self.module_to_rel: Dict[str, str] = {}  # dotted module name -> rel_path
        self.sym_by_id: Dict[str, Dict[str, Any]] = {}
        self.exported_by_name: Dict[str, List[Tuple[str, str]]] = {}  # name -> [(module_name, sym_id)]
        self.src_roots: List[str] = [""]
        self._detect_src_roots()
        self.scan_all_files()

    def _detect_src_roots(self) -> None:
        roots = [""]
        src_dir = os.path.join(self.root_dir, "src")
        if os.path.isdir(src_dir):
            roots.append("src")
        self.src_roots = roots

    def _compute_module_names(self, rel_path: str) -> Tuple[str, List[str], bool]:
        is_init = os.path.basename(rel_path) == "__init__.py"
        names: List[str] = []

        def path_to_mod(p: str) -> str:
            if p.endswith("/__init__.py"):
                p = p[: -len("/__init__.py")]
            elif p == "__init__.py":
                return ""
            elif p.endswith(".py"):
                p = p[:-3]
            return p.replace("/", ".")

        # Prefer src-stripped module name as primary if under src/
        if rel_path.startswith("src/"):
            stripped = path_to_mod(rel_path[4:])
            full = path_to_mod(rel_path)
            if stripped:
                names.append(stripped)
            if full and full not in names:
                names.append(full)
        else:
            full = path_to_mod(rel_path)
            if full:
                names.append(full)

        primary = names[0] if names else ""
        alts = names[1:]
        return primary, alts, is_init

    def scan_all_files(self) -> None:
        self.files.clear()
        self.module_to_rel.clear()
        self.sym_by_id.clear()
        self.exported_by_name.clear()
        self._detect_src_roots()

        for dirpath, dirnames, filenames in os.walk(self.root_dir):
            # Prune ignored directories and nested git repos
            pruned: List[str] = []
            for d in dirnames:
                if d in IGNORED_DIRS or d.startswith("."):
                    continue
                full_d = os.path.join(dirpath, d)
                if os.path.exists(os.path.join(full_d, ".git")):
                    continue
                pruned.append(d)
            dirnames[:] = sorted(pruned)

            for fname in sorted(filenames):
                if not fname.endswith(".py"):
                    continue
                abs_p = os.path.join(dirpath, fname)
                rel_p = to_posix_rel(self.root_dir, abs_p)
                try:
                    with open(abs_p, "r", encoding="utf-8", newline="") as f:
                        content = f.read()
                except OSError:
                    continue
                self._index_file(rel_p, abs_p, content)

        self._rebuild_global_maps()

    def notify_file_changed(self, abs_path: str, new_content: Optional[str]) -> None:
        abs_p = os.path.realpath(os.path.abspath(abs_path))
        if not abs_p.startswith(self.root_dir + os.sep) and abs_p != self.root_dir:
            return
        rel_p = to_posix_rel(self.root_dir, abs_p)
        if not rel_p.endswith(".py"):
            return

        if new_content is None:
            if os.path.isfile(abs_p):
                try:
                    with open(abs_p, "r", encoding="utf-8", newline="") as f:
                        new_content = f.read()
                except OSError:
                    new_content = None

        if new_content is None:
            # Deleted
            self.files.pop(rel_p, None)
        else:
            self._index_file(rel_p, abs_p, new_content)

        self._rebuild_global_maps()

    def _rebuild_global_maps(self) -> None:
        self.module_to_rel.clear()
        self.sym_by_id.clear()
        self.exported_by_name.clear()

        for rel_p, fe in self.files.items():
            if fe.module_name:
                self.module_to_rel[fe.module_name] = rel_p
            for alt in fe.alt_module_names:
                if alt not in self.module_to_rel:
                    self.module_to_rel[alt] = rel_p
            for sym in fe.symbols:
                self.sym_by_id[sym["id"]] = sym
                if sym["exported"] and not sym.get("parentId") and not fe.is_test and fe.module_name:
                    self.exported_by_name.setdefault(sym["name"], []).append(
                        (fe.module_name, sym["id"])
                    )

        # Resolve relative imports now that module_to_rel is complete
        for fe in self.files.values():
            if fe.tree is not None:
                fe.imports = self._extract_imports(fe)

    def _index_file(self, rel_p: str, abs_p: str, content: str) -> FileEntry:
        mod_name, alt_mods, is_init = self._compute_module_names(rel_p)
        smap = SourceMap(content)
        tree: Optional[ast.Module] = None
        parse_err: Optional[Tuple[int, str]] = None
        try:
            tree = ast.parse(content, filename=abs_p)
        except SyntaxError as e:
            parse_err = (e.lineno or 1, e.msg or str(e))

        fe = FileEntry(
            rel_path=rel_p,
            abs_path=abs_p,
            module_name=mod_name,
            alt_module_names=alt_mods,
            is_pkg_init=is_init,
            is_test=is_test_file(rel_p),
            content=content,
            smap=smap,
            tree=tree,
            parse_err=parse_err,
        )
        if tree is not None:
            fe.all_exports = _extract_all_exports(tree)
            self._extract_file_symbols(fe)
        self.files[rel_p] = fe
        return fe

    def _resolve_relative_module(self, fe: FileEntry, level: int, module: Optional[str]) -> str:
        if level == 0:
            return module or ""
        # Current package parts
        if fe.is_pkg_init:
            pkg_parts = fe.module_name.split(".") if fe.module_name else []
        else:
            parts = fe.module_name.split(".") if fe.module_name else []
            pkg_parts = parts[:-1]

        up = level - 1
        if up > len(pkg_parts):
            base_parts: List[str] = []
        elif up == 0:
            base_parts = pkg_parts
        else:
            base_parts = pkg_parts[:-up]

        if module:
            return ".".join(base_parts + module.split(".")) if base_parts else module
        return ".".join(base_parts)

    def _extract_imports(self, fe: FileEntry) -> Dict[str, ImportBinding]:
        bindings: Dict[str, ImportBinding] = {}
        if fe.tree is None:
            return bindings
        for node in fe.tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    # If `import a.b` without asname, `a` is bound, and `a.b` can be accessed
                    bindings[local] = ImportBinding(
                        local_name=local,
                        kind="module",
                        module_path=alias.name if alias.asname else alias.name.split(".")[0],
                        lineno=node.lineno,
                        is_aliased=alias.asname is not None,
                    )
                    if not alias.asname and "." in alias.name:
                        bindings[alias.name] = ImportBinding(
                            local_name=alias.name,
                            kind="module",
                            module_path=alias.name,
                            lineno=node.lineno,
                            is_aliased=False,
                        )
            elif isinstance(node, ast.ImportFrom):
                base_mod = self._resolve_relative_module(fe, node.level, node.module)
                for alias in node.names:
                    if alias.name == "*":
                        # Star import from workspace module
                        target_rel = self.module_to_rel.get(base_mod)
                        if target_rel and target_rel in self.files:
                            target_fe = self.files[target_rel]
                            for sym_name, sym in target_fe.symbol_by_name.items():
                                if sym["exported"]:
                                    bindings[sym_name] = ImportBinding(
                                        local_name=sym_name,
                                        kind="symbol",
                                        module_path=base_mod,
                                        orig_name=sym_name,
                                        lineno=node.lineno,
                                        is_aliased=False,
                                    )
                        continue
                    local = alias.asname or alias.name
                    sub_mod = f"{base_mod}.{alias.name}" if base_mod else alias.name
                    if sub_mod in self.module_to_rel:
                        bindings[local] = ImportBinding(
                            local_name=local,
                            kind="module",
                            module_path=sub_mod,
                            orig_name=alias.name,
                            lineno=node.lineno,
                            is_aliased=alias.asname is not None,
                        )
                    else:
                        bindings[local] = ImportBinding(
                            local_name=local,
                            kind="symbol",
                            module_path=base_mod,
                            orig_name=alias.name,
                            lineno=node.lineno,
                            is_aliased=alias.asname is not None,
                        )
        return bindings

    def _is_exported(self, fe: FileEntry, name: str) -> bool:
        if fe.all_exports is not None:
            return name in fe.all_exports
        return not name.startswith("_")

    def _make_symbol(
        self,
        fe: FileEntry,
        sym_id: str,
        kind: str,
        name: str,
        node: ast.AST,
        signature: str,
        exported: bool,
        parent_id: Optional[str] = None,
        keyword_prefix: Optional[str] = None,
    ) -> Dict[str, Any]:
        smap = fe.smap
        # Start includes decorators if present
        decs = getattr(node, "decorator_list", None) or []
        first_node = decs[0] if decs else node
        raw_start_line = getattr(first_node, "lineno", 1)
        indent_col = getattr(node, "col_offset", 0)
        start_line = _find_contiguous_comment_start_line(smap.lines, raw_start_line, indent_col)

        end_line = getattr(node, "end_lineno", raw_start_line) or raw_start_line
        end_col = getattr(node, "end_col_offset", None)

        # Start at the node's indentation column on start_line (matching TS/Go: sym.start is after indent, sym.column is indent)
        start_py = smap.pos_to_py(start_line, indent_col)
        if end_col is not None:
            end_py = smap.pos_to_py(end_line, end_col)
        else:
            end_py = smap.line_end_py(end_line)

        code = fe.content[start_py:end_py]
        start_u16 = smap.py_to_utf16(start_py)
        end_u16 = smap.py_to_utf16(end_py)
        name_start_u16 = _find_name_utf16_offset(smap, node, name, keyword_prefix)

        sym: Dict[str, Any] = {
            "id": sym_id,
            "kind": kind,
            "name": name,
            "file": fe.rel_path,
            "start": start_u16,
            "end": end_u16,
            "nameStart": name_start_u16,
            "startLine": start_line,
            "endLine": end_line,
            "column": indent_col,
            "sha": short_sha(code),
            "signature": signature,
            "code": code,
            "exported": exported,
        }
        if parent_id:
            sym["parentId"] = parent_id
        fe.symbols.append(sym)
        fe.symbol_by_id[sym_id] = sym
        fe.sym_nodes[sym_id] = node
        if not parent_id:
            fe.symbol_by_name[name] = sym
        return sym

    def _extract_file_symbols(self, fe: FileEntry) -> None:
        if fe.tree is None:
            return
        seen_ids: Set[str] = set()

        def unique_id(base_id: str, lineno: int) -> str:
            if base_id not in seen_ids:
                seen_ids.add(base_id)
                return base_id
            alt = f"{base_id}@L{lineno}"
            seen_ids.add(alt)
            return alt

        for stmt in fe.tree.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                kind = "test" if (fe.is_test and stmt.name.startswith("test_")) else "function"
                sym_id = unique_id(f"{fe.rel_path}::{stmt.name}", stmt.lineno)
                sig = _format_func_signature(stmt)
                self._make_symbol(
                    fe,
                    sym_id,
                    kind,
                    stmt.name,
                    stmt,
                    sig,
                    self._is_exported(fe, stmt.name),
                    keyword_prefix="def",
                )
            elif isinstance(stmt, ast.ClassDef):
                base_names = [_base_name(b) for b in stmt.bases]
                base_names = [b for b in base_names if b]
                if any(b in ENUM_BASES for b in base_names):
                    ckind = "enum"
                elif any(b in INTERFACE_BASES for b in base_names):
                    ckind = "interface"
                else:
                    ckind = "class"
                cls_id = unique_id(f"{fe.rel_path}::{stmt.name}", stmt.lineno)
                sig = _format_class_signature(stmt)
                self._make_symbol(
                    fe,
                    cls_id,
                    ckind,
                    stmt.name,
                    stmt,
                    sig,
                    self._is_exported(fe, stmt.name),
                    keyword_prefix="class",
                )
                fe.class_bases[cls_id] = base_names
                methods_map: Dict[str, str] = {}
                attrs_map: Dict[str, str] = {}

                for item in stmt.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        mkind = "test" if (fe.is_test and item.name.startswith("test_")) else "method"
                        m_id = unique_id(f"{fe.rel_path}::{stmt.name}.{item.name}", item.lineno)
                        msig = _format_func_signature(item)
                        self._make_symbol(
                            fe,
                            m_id,
                            mkind,
                            item.name,
                            item,
                            msig,
                            self._is_exported(fe, stmt.name) and not item.name.startswith("_"),
                            parent_id=cls_id,
                            keyword_prefix="def",
                        )
                        methods_map[item.name] = m_id
                        # Inspect __init__ for self.attr: Type = ... or self.attr = param
                        if item.name == "__init__":
                            param_types: Dict[str, str] = {}
                            for arg in item.args.args + item.args.kwonlyargs:
                                tname = _extract_type_name(arg.annotation)
                                if tname:
                                    param_types[arg.arg] = tname
                            for sub in ast.walk(item):
                                if isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Attribute):
                                    if isinstance(sub.target.value, ast.Name) and sub.target.value.id == "self":
                                        tname = _extract_type_name(sub.annotation)
                                        if tname:
                                            attrs_map[sub.target.attr] = tname
                                elif isinstance(sub, ast.Assign):
                                    for tgt in sub.targets:
                                        if (
                                            isinstance(tgt, ast.Attribute)
                                            and isinstance(tgt.value, ast.Name)
                                            and tgt.value.id == "self"
                                        ):
                                            if isinstance(sub.value, ast.Name) and sub.value.id in param_types:
                                                attrs_map[tgt.attr] = param_types[sub.value.id]
                                            elif isinstance(sub.value, ast.Call):
                                                cname = _base_name(sub.value.func)
                                                if cname:
                                                    attrs_map[tgt.attr] = cname
                    elif isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                        tname = _extract_type_name(item.annotation)
                        if tname:
                            attrs_map[item.target.id] = tname
                    elif isinstance(item, ast.ClassDef):
                        n_id = unique_id(f"{fe.rel_path}::{stmt.name}.{item.name}", item.lineno)
                        self._make_symbol(
                            fe,
                            n_id,
                            "class",
                            item.name,
                            item,
                            _format_class_signature(item),
                            self._is_exported(fe, stmt.name) and not item.name.startswith("_"),
                            parent_id=cls_id,
                            keyword_prefix="class",
                        )
                fe.class_methods[cls_id] = methods_map
                fe.class_attrs[cls_id] = attrs_map

            elif hasattr(ast, "TypeAlias") and isinstance(stmt, ast.TypeAlias):
                # Python 3.12+ `type Foo = ...`
                tname = stmt.name.id
                sym_id = unique_id(f"{fe.rel_path}::{tname}", stmt.lineno)
                sig = f"type {tname} = {_expr_to_str(stmt.value)}"
                if len(sig) > 120:
                    sig = sig[:117] + "..."
                self._make_symbol(
                    fe, sym_id, "type", tname, stmt, sig, self._is_exported(fe, tname), keyword_prefix="type"
                )
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                vname = stmt.target.id
                ann_str = _expr_to_str(stmt.annotation)
                kind = "type" if ann_str in ("TypeAlias", "typing.TypeAlias") else "const"
                sym_id = unique_id(f"{fe.rel_path}::{vname}", stmt.lineno)
                val_str = f" = {_expr_to_str(stmt.value)}" if stmt.value is not None else ""
                sig = f"{vname}: {ann_str}{val_str}"
                if len(sig) > 120:
                    sig = sig[:117] + "..."
                self._make_symbol(fe, sym_id, kind, vname, stmt, sig, self._is_exported(fe, vname))
            elif isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                vname = stmt.targets[0].id
                if vname == "__all__":
                    continue
                kind = "const"
                if isinstance(stmt.value, ast.Call) and _base_name(stmt.value.func) in TYPE_CALL_NAMES:
                    kind = "type"
                sym_id = unique_id(f"{fe.rel_path}::{vname}", stmt.lineno)
                sig = f"{vname} = {_expr_to_str(stmt.value)}"
                if len(sig) > 120:
                    sig = sig[:117] + "..."
                self._make_symbol(fe, sym_id, kind, vname, stmt, sig, self._is_exported(fe, vname))

    # --- Resolution helpers ---

    def resolve_symbol_in_module(self, mod_name: str, sym_name: str, depth: int = 0) -> Optional[str]:
        if depth > 4:
            return None
        rel = self.module_to_rel.get(mod_name)
        if not rel or rel not in self.files:
            return None
        fe = self.files[rel]
        if sym_name in fe.symbol_by_name:
            return fe.symbol_by_name[sym_name]["id"]
        # Follow re-export in __init__.py or wrapper module
        imp = fe.imports.get(sym_name)
        if imp and imp.kind == "symbol":
            return self.resolve_symbol_in_module(imp.module_path, imp.orig_name or sym_name, depth + 1)
        return None

    def resolve_name_in_file(self, fe: FileEntry, name: str) -> Optional[str]:
        if name in fe.symbol_by_name:
            return fe.symbol_by_name[name]["id"]
        imp = fe.imports.get(name)
        if imp and imp.kind == "symbol":
            return self.resolve_symbol_in_module(imp.module_path, imp.orig_name or name)
        return None

    def resolve_class_method(self, class_sym_id: str, method_name: str, visited: Optional[Set[str]] = None) -> Optional[str]:
        if visited is None:
            visited = set()
        if class_sym_id in visited:
            return None
        visited.add(class_sym_id)
        sym = self.sym_by_id.get(class_sym_id)
        if not sym:
            return None
        fe = self.files.get(sym["file"])
        if not fe:
            return None
        methods = fe.class_methods.get(class_sym_id, {})
        if method_name in methods:
            return methods[method_name]
        for base_name in fe.class_bases.get(class_sym_id, []):
            base_id = self.resolve_name_in_file(fe, base_name)
            if base_id:
                found = self.resolve_class_method(base_id, method_name, visited)
                if found:
                    return found
        return None

    def _resolve_type_to_class_id(self, fe: FileEntry, type_name: str) -> Optional[str]:
        target_id = self.resolve_name_in_file(fe, type_name)
        if target_id and target_id in self.sym_by_id:
            if self.sym_by_id[target_id]["kind"] in ("class", "interface", "enum"):
                return target_id
        # Fallback: search by unique class name across workspace
        matches = [
            sid
            for _, sid in self.exported_by_name.get(type_name, [])
            if self.sym_by_id.get(sid, {}).get("kind") in ("class", "interface", "enum")
        ]
        if len(matches) == 1:
            return matches[0]
        return None

    # --- Edge Extraction ---

    def extract_all(self) -> Dict[str, Any]:
        symbols_by_file: Dict[str, List[Dict[str, Any]]] = {}
        for rel_p, fe in self.files.items():
            symbols_by_file[rel_p] = fe.symbols
        edges = self.extract_edges_for_files(list(self.files.keys()))
        return {"symbolsByFile": symbols_by_file, "edges": edges}

    def extract_symbols_for_files(self, rel_files: List[str]) -> Dict[str, List[Dict[str, Any]]]:
        out: Dict[str, List[Dict[str, Any]]] = {}
        for rel_p in rel_files:
            fe = self.files.get(rel_p)
            out[rel_p] = fe.symbols if fe else []
        return out

    def extract_edges_for_files(self, rel_files: List[str]) -> List[Dict[str, Any]]:
        edges: List[Dict[str, Any]] = []
        seen: Set[Tuple[str, str, int, bool]] = set()

        def add_edge(from_id: str, to_id: str, rel_file: str, line: int, is_type_ref: bool) -> None:
            if not to_id or from_id == to_id:
                return
            if to_id not in self.sym_by_id:
                return
            key = (from_id, to_id, line, is_type_ref)
            if key in seen:
                return
            seen.add(key)
            edges.append(
                {
                    "fromId": from_id,
                    "toId": to_id,
                    "file": rel_file,
                    "line": line,
                    "isTypeRef": is_type_ref,
                }
            )

        for rel_p in rel_files:
            fe = self.files.get(rel_p)
            if not fe or not fe.tree:
                continue

            for sym in fe.symbols:
                sym_id = sym["id"]
                node = fe.sym_nodes.get(sym_id)
                if node is None:
                    continue
                parent_cls_id = sym.get("parentId")

                # Collect local variable -> class_id map for method/function bodies
                local_var_types: Dict[str, str] = {}
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    # Parameter annotations & return annotation
                    for arg in (
                        node.args.posonlyargs
                        + node.args.args
                        + node.args.kwonlyargs
                        + ([node.args.vararg] if node.args.vararg else [])
                        + ([node.args.kwarg] if node.args.kwarg else [])
                    ):
                        ann_refs: List[Tuple[str, int, Optional[str]]] = []
                        _collect_annotation_names(arg.annotation, ann_refs)
                        for rname, rline, qual in ann_refs:
                            tid = self._resolve_qual_or_name(fe, qual, rname)
                            if tid:
                                add_edge(sym_id, tid, rel_p, rline, True)
                        tname = _extract_type_name(arg.annotation)
                        if tname:
                            cid = self._resolve_type_to_class_id(fe, tname)
                            if cid:
                                local_var_types[arg.arg] = cid

                    ret_refs: List[Tuple[str, int, Optional[str]]] = []
                    _collect_annotation_names(node.returns, ret_refs)
                    for rname, rline, qual in ret_refs:
                        tid = self._resolve_qual_or_name(fe, qual, rname)
                        if tid:
                            add_edge(sym_id, tid, rel_p, rline, True)

                    # Decorators
                    for dec in node.decorator_list:
                        self._extract_expr_edges(fe, sym_id, parent_cls_id, local_var_types, dec, add_edge)

                    # Pre-scan simple local assignments for variable type inference: `svc = LedgerService(...)` or `svc: LedgerService = ...`
                    for sub in ast.walk(node):
                        if isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Name):
                            tname = _extract_type_name(sub.annotation)
                            if tname:
                                cid = self._resolve_type_to_class_id(fe, tname)
                                if cid:
                                    local_var_types[sub.target.id] = cid
                        elif isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
                            if isinstance(sub.value, ast.Call):
                                cname = _base_name(sub.value.func)
                                if cname:
                                    cid = self._resolve_type_to_class_id(fe, cname)
                                    if cid:
                                        local_var_types[sub.targets[0].id] = cid

                    for stmt in node.body:
                        self._extract_expr_edges(fe, sym_id, parent_cls_id, local_var_types, stmt, add_edge)

                elif isinstance(node, ast.ClassDef):
                    for base in node.bases:
                        ann_refs = []
                        _collect_annotation_names(base, ann_refs)
                        for rname, rline, qual in ann_refs:
                            tid = self._resolve_qual_or_name(fe, qual, rname)
                            if tid:
                                add_edge(sym_id, tid, rel_p, rline, True)
                    for dec in node.decorator_list:
                        self._extract_expr_edges(fe, sym_id, sym_id, local_var_types, dec, add_edge)
                    # Class-level non-method statements (attribute annotations, defaults)
                    for item in node.body:
                        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                            self._extract_expr_edges(fe, sym_id, sym_id, local_var_types, item, add_edge)
                else:
                    self._extract_expr_edges(fe, sym_id, parent_cls_id, local_var_types, node, add_edge)

        return edges

    def _resolve_qual_or_name(self, fe: FileEntry, qual: Optional[str], name: str) -> Optional[str]:
        if qual:
            imp = fe.imports.get(qual)
            if imp and imp.kind == "module":
                return self.resolve_symbol_in_module(imp.module_path, name)
            return None
        return self.resolve_name_in_file(fe, name)

    def _extract_expr_edges(
        self,
        fe: FileEntry,
        sym_id: str,
        parent_cls_id: Optional[str],
        local_var_types: Dict[str, str],
        root: ast.AST,
        add_edge: Any,
    ) -> None:
        rel_p = fe.rel_path
        for sub in ast.walk(root):
            if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
                if sub.id in local_var_types:
                    continue
                tid = self.resolve_name_in_file(fe, sub.id)
                if tid:
                    tsym = self.sym_by_id.get(tid)
                    is_type = bool(tsym and tsym["kind"] in ("class", "interface", "enum", "type"))
                    add_edge(sym_id, tid, rel_p, getattr(sub, "lineno", 1), is_type)
            elif isinstance(sub, ast.Attribute) and isinstance(sub.ctx, ast.Load):
                line = getattr(sub, "lineno", 1)
                attr = sub.attr
                # Case 1: `mod.Symbol`
                if isinstance(sub.value, ast.Name):
                    vname = sub.value.id
                    if vname in ("self", "cls") and parent_cls_id:
                        mid = self.resolve_class_method(parent_cls_id, attr)
                        if mid:
                            add_edge(sym_id, mid, rel_p, line, False)
                        continue
                    imp = fe.imports.get(vname)
                    if imp and imp.kind == "module":
                        tid = self.resolve_symbol_in_module(imp.module_path, attr)
                        if tid:
                            tsym = self.sym_by_id.get(tid)
                            is_type = bool(tsym and tsym["kind"] in ("class", "interface", "enum", "type"))
                            add_edge(sym_id, tid, rel_p, line, is_type)
                        continue
                    if vname in local_var_types:
                        cid = local_var_types[vname]
                        mid = self.resolve_class_method(cid, attr)
                        if mid:
                            add_edge(sym_id, mid, rel_p, line, False)
                        continue
                    # Class.method static/class method call
                    cid = self.resolve_name_in_file(fe, vname)
                    if cid and self.sym_by_id.get(cid, {}).get("kind") in ("class", "interface", "enum"):
                        mid = self.resolve_class_method(cid, attr)
                        if mid:
                            add_edge(sym_id, mid, rel_p, line, False)
                        continue
                # Case 2: `self.store.get_account(...)`
                elif (
                    isinstance(sub.value, ast.Attribute)
                    and isinstance(sub.value.value, ast.Name)
                    and sub.value.value.id == "self"
                    and parent_cls_id
                ):
                    attr_name = sub.value.attr
                    tname = fe.class_attrs.get(parent_cls_id, {}).get(attr_name)
                    if tname:
                        cid = self._resolve_type_to_class_id(fe, tname)
                        if cid:
                            mid = self.resolve_class_method(cid, attr)
                            if mid:
                                add_edge(sym_id, mid, rel_p, line, False)
                # Case 3: chained dotted module `a.b.Symbol`
                else:
                    dotted = _expr_to_str(sub.value)
                    if dotted and dotted in self.module_to_rel:
                        tid = self.resolve_symbol_in_module(dotted, attr)
                        if tid:
                            add_edge(sym_id, tid, rel_p, line, False)

    # --- Enclosing Scope ---

    def extract_enclosing_scope(self, symbol_id: str, omit_local_ids: List[str]) -> str:
        sym = self.sym_by_id.get(symbol_id)
        if not sym:
            return ""
        fe = self.files.get(sym["file"])
        if not fe or not fe.tree:
            return ""

        omit_set = set(omit_local_ids)
        omit_set.add(symbol_id)
        blocks: List[str] = []

        # Collect top-level import lines
        import_lines: List[str] = []
        for stmt in fe.tree.body:
            if isinstance(stmt, (ast.Import, ast.ImportFrom)):
                s_py = fe.smap.line_start_py(stmt.lineno)
                e_py = fe.smap.line_end_py(stmt.end_lineno or stmt.lineno)
                import_lines.append(fe.content[s_py:e_py].strip())
        if import_lines:
            # If there are many imports (>12), filter to those referenced in sym["code"]
            if len(import_lines) > 12:
                code_tokens = set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", sym["code"]))
                filtered = [
                    il for il in import_lines if any(tok in il for tok in code_tokens)
                ]
                import_lines = filtered if filtered else import_lines[:10]
            blocks.append("\n".join(import_lines))

        # If method/nested inside a class, include class header + field annotations / __init__ signature
        parent_id = sym.get("parentId")
        if parent_id and parent_id in fe.symbol_by_id:
            parent_sym = fe.symbol_by_id[parent_id]
            parent_node = fe.sym_nodes.get(parent_id)
            if isinstance(parent_node, ast.ClassDef):
                cls_lines = [f"{parent_sym['signature']}:"]
                for item in parent_node.body:
                    if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                        cls_lines.append(f"    {_expr_to_str(item)}")
                    elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == "__init__":
                        init_id = fe.class_methods.get(parent_id, {}).get("__init__")
                        if init_id and init_id not in omit_set:
                            cls_lines.append(f"    {_format_func_signature(item)}: ...")
                blocks.append("\n".join(cls_lines))

        return "\n\n".join(blocks)

    # --- Implementations (subclasses + structural Protocol satisfaction) ---

    def find_implementations(self, symbol_id: str, limit: int) -> List[str]:
        target_sym = self.sym_by_id.get(symbol_id)
        if not target_sym:
            return []
        target_fe = self.files.get(target_sym["file"])
        if not target_fe:
            return []

        target_name = target_sym["name"]
        target_methods = {
            m for m in target_fe.class_methods.get(symbol_id, {}).keys() if not m.startswith("_")
        }
        is_protocol = "Protocol" in target_fe.class_bases.get(symbol_id, [])

        impls: List[str] = []
        seen: Set[str] = {symbol_id}

        for fe in self.files.values():
            for cid, bases in fe.class_bases.items():
                if cid in seen:
                    continue
                # Nominal inheritance check
                nominal = False
                for b in bases:
                    resolved = self.resolve_name_in_file(fe, b)
                    if resolved == symbol_id or b == target_name:
                        nominal = True
                        break
                if nominal:
                    seen.add(cid)
                    impls.append(cid)
                    if len(impls) >= limit:
                        return impls
                    continue

                # Structural Protocol check
                if is_protocol and target_methods:
                    cmethods = set(fe.class_methods.get(cid, {}).keys())
                    if target_methods.issubset(cmethods):
                        seen.add(cid)
                        impls.append(cid)
                        if len(impls) >= limit:
                            return impls

        return impls
