use crate::util::{
    canonicalize_best_effort, detect_indent_step, full_sha, indent_block, is_valid_py_ident,
    to_posix_rel, SourceMap,
};
use crate::workspace::{
    collect_local_assigned_names, collect_local_var_types_in_stmts, extract_type_name,
    find_whole_word, iter_all_args, iter_args_with_defaults, resolve_relative_module,
    visit_expr_children, visit_pattern_exprs, visit_stmt_exprs, FileEntry, FuncParamInfo,
    PythonWorkspace,
};
use rayon::prelude::*;
use rustpython_parser::{
    ast::{self, Constant, Expr, ExprContext, Pattern, Ranged, Stmt},
    Parse,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

const BUILTINS: &[&str] = &[
    "ArithmeticError", "AssertionError", "AttributeError", "BaseException", "BaseExceptionGroup",
    "BlockingIOError", "BrokenPipeError", "BufferError", "BytesWarning", "ChildProcessError",
    "ConnectionAbortedError", "ConnectionError", "ConnectionRefusedError", "ConnectionResetError",
    "DeprecationWarning", "EOFError", "Ellipsis", "EncodingWarning", "EnvironmentError", "Exception",
    "ExceptionGroup", "False", "FileExistsError", "FileNotFoundError", "FloatingPointError",
    "FutureWarning", "GeneratorExit", "IOError", "ImportError", "ImportWarning", "IndentationError",
    "IndexError", "InterruptedError", "IsADirectoryError", "KeyError", "KeyboardInterrupt",
    "LookupError", "MemoryError", "ModuleNotFoundError", "NameError", "None", "NotADirectoryError",
    "NotImplemented", "NotImplementedError", "OSError", "OverflowError", "PendingDeprecationWarning",
    "PermissionError", "ProcessLookupError", "RecursionError", "ReferenceError", "ResourceWarning",
    "RuntimeError", "RuntimeWarning", "StopAsyncIteration", "StopIteration", "SyntaxError",
    "SyntaxWarning", "SystemError", "SystemExit", "TabError", "TimeoutError", "True", "TypeError",
    "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
    "UnicodeTranslateError", "UnicodeWarning", "UserWarning", "ValueError", "Warning",
    "ZeroDivisionError", "__all__", "__annotations__", "__build_class__", "__builtins__",
    "__cached__", "__debug__", "__doc__", "__file__", "__import__", "__loader__", "__name__",
    "__package__", "__spec__", "abs", "aiter", "all", "anext", "any", "ascii", "bin", "bool",
    "breakpoint", "bytearray", "bytes", "callable", "chr", "classmethod", "compile", "complex",
    "copyright", "credits", "delattr", "dict", "dir", "divmod", "enumerate", "eval", "exec", "exit",
    "filter", "float", "format", "frozenset", "getattr", "globals", "hasattr", "hash", "help", "hex",
    "id", "input", "int", "isinstance", "issubclass", "iter", "len", "license", "list", "locals",
    "map", "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow", "print",
    "property", "quit", "range", "repr", "reversed", "round", "set", "setattr", "slice", "sorted",
    "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip",
];

const STDLIB_MODULES: &[&str] = &[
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
];

fn stdlib_symbol_module(name: &str) -> Option<&'static str> {
    match name {
        "ABC" | "abstractmethod" => Some("abc"),
        "dataclass" | "field" | "asdict" | "replace" => Some("dataclasses"),
        "Enum" | "IntEnum" | "StrEnum" | "Flag" | "auto" => Some("enum"),
        "Path" | "PurePath" => Some("pathlib"),
        "Decimal" => Some("decimal"),
        "UUID" => Some("uuid"),
        "defaultdict" | "Counter" | "deque" | "OrderedDict" => Some("collections"),
        "Any" | "Annotated" | "Callable" | "ClassVar" | "Dict" | "Final" | "Generic"
        | "Iterable" | "Iterator" | "List" | "Literal" | "Mapping" | "NamedTuple"
        | "Optional" | "Protocol" | "Self" | "Sequence" | "Set" | "Tuple"
        | "TypeAlias" | "TypedDict" | "TypeVar" | "Union" => Some("typing"),
        _ => None,
    }
}

fn is_builtin(name: &str) -> bool {
    BUILTINS.binary_search(&name).is_ok()
}

fn is_stdlib_module(name: &str) -> bool {
    STDLIB_MODULES.binary_search(&name).is_ok()
}

#[derive(Serialize)]
pub struct SyntaxCheckResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct PlannedEdit {
    pub start: usize,
    pub end: usize,
    pub replacement: String,
}

#[derive(Serialize)]
pub struct PlanEditResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub edits: Vec<PlannedEdit>,
}

#[derive(Serialize)]
pub struct AmbiguousImport {
    pub identifier: String,
    pub file: String,
    pub candidates: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoImportFileEdit {
    pub abs_path: String,
    pub new_text: String,
}

#[derive(Serialize)]
pub struct AutoImportResult {
    pub applied: Vec<String>,
    pub ambiguous: Vec<AmbiguousImport>,
    pub edits: Vec<AutoImportFileEdit>,
}

#[derive(Clone, Serialize)]
pub struct CompactDiagnostic {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    pub line: usize,
    pub code: String,
    pub message: String,
}

#[derive(Serialize)]
pub struct DiagnosticsResult {
    pub diagnostics: Vec<CompactDiagnostic>,
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub total_locations: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edits_by_file: Option<HashMap<String, Vec<PlannedEdit>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_hashes: Option<HashMap<String, String>>,
}

pub fn validate_py_syntax(abs_path: &str, content: &str) -> SyntaxCheckResult {
    match ast::Suite::parse(content, abs_path) {
        Ok(_) => SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        },
        Err(e) => {
            let smap = SourceMap::new(content);
            let line = smap.byte_to_line(e.offset.to_usize());
            SyntaxCheckResult {
                ok: false,
                line: Some(line),
                message: Some(e.error.to_string()),
            }
        }
    }
}

// --- Semantic Edit Planners ---

fn find_import_insert_byte(text: &str, smap: &SourceMap) -> (usize, bool) {
    let Ok(suite) = ast::Suite::parse(text, "<import>") else {
        return (0, false);
    };

    let mut last_import_end_line = 0usize;
    let mut docstring_end_line = 0usize;

    for (idx, stmt) in suite.iter().enumerate() {
        if idx == 0 {
            if let Stmt::Expr(e) = stmt {
                if matches!(e.value.as_ref(), Expr::Constant(c) if matches!(c.value, Constant::Str(_))) {
                    docstring_end_line = smap.byte_to_line(stmt.range().end().to_usize().saturating_sub(1));
                    continue;
                }
            }
        }
        if matches!(stmt, Stmt::Import(_) | Stmt::ImportFrom(_)) {
            last_import_end_line = smap.byte_to_line(stmt.range().end().to_usize().saturating_sub(1));
            continue;
        }
        if last_import_end_line > 0 {
            break;
        }
    }

    if last_import_end_line > 0 {
        let end_b = smap.line_full_end_byte(last_import_end_line, text.len());
        let needs_nl = end_b > 0 && !text[..end_b].ends_with('\n');
        return (end_b, needs_nl);
    }

    if docstring_end_line > 0 {
        let end_b = smap.line_full_end_byte(docstring_end_line, text.len());
        let needs_nl = end_b > 0 && !text[..end_b].ends_with('\n');
        return (end_b, needs_nl);
    }

    let mut top_line = 0usize;
    for l in 1..=smap.line_starts.len().min(3) {
        let s = smap.line_slice(l, text).trim();
        if (l == 1 && s.starts_with("#!")) || s.contains("coding:") || s.contains("coding=") {
            top_line = l;
        } else {
            break;
        }
    }
    if top_line > 0 {
        let end_b = smap.line_full_end_byte(top_line, text.len());
        let needs_nl = end_b > 0 && !text[..end_b].ends_with('\n');
        return (end_b, needs_nl);
    }
    (0, false)
}

fn is_already_imported(text: &str, stmt_str: &str) -> bool {
    let Ok(new_suite) = ast::Suite::parse(stmt_str, "<new_imp>") else {
        return text.contains(stmt_str.trim());
    };
    let Ok(suite) = ast::Suite::parse(text, "<file>") else {
        return text.contains(stmt_str.trim());
    };
    let Some(first) = new_suite.first() else {
        return false;
    };
    match first {
        Stmt::Import(ni) => {
            let mut existing: HashSet<(&str, Option<&str>)> = HashSet::new();
            for s in &suite {
                if let Stmt::Import(ei) = s {
                    for a in &ei.names {
                        existing.insert((a.name.as_str(), a.asname.as_deref()));
                    }
                }
            }
            ni.names
                .iter()
                .all(|a| existing.contains(&(a.name.as_str(), a.asname.as_deref())))
        }
        Stmt::ImportFrom(ni) => {
            let n_lvl = ni.level.map(|l| l.to_usize()).unwrap_or(0);
            let mut existing: HashSet<(usize, Option<&str>, &str, Option<&str>)> = HashSet::new();
            for s in &suite {
                if let Stmt::ImportFrom(ei) = s {
                    let e_lvl = ei.level.map(|l| l.to_usize()).unwrap_or(0);
                    for a in &ei.names {
                        existing.insert((
                            e_lvl,
                            ei.module.as_deref(),
                            a.name.as_str(),
                            a.asname.as_deref(),
                        ));
                    }
                }
            }
            ni.names.iter().all(|a| {
                existing.contains(&(
                    n_lvl,
                    ni.module.as_deref(),
                    a.name.as_str(),
                    a.asname.as_deref(),
                ))
            })
        }
        _ => text.contains(stmt_str.trim()),
    }
}

pub fn plan_py_import(text: &str, statement: &str) -> PlanEditResult {
    let trimmed = statement.trim();
    if trimmed.is_empty() {
        return PlanEditResult {
            ok: false,
            error: Some("import statement is empty".to_string()),
            edits: Vec::new(),
        };
    }
    let stmt = if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
        trimmed.to_string()
    } else {
        format!("import {}", trimmed)
    };

    if is_already_imported(text, &stmt) {
        return PlanEditResult {
            ok: true,
            error: None,
            edits: Vec::new(),
        };
    }

    let smap = SourceMap::new(text);
    let (insert_b, needs_nl) = find_import_insert_byte(text, &smap);
    let u16_off = smap.byte_to_utf16(insert_b, text.len());

    let prefix = if needs_nl { "\n" } else { "" };
    let suffix = if insert_b == 0
        && !text.trim().is_empty()
        && !text.starts_with("import ")
        && !text.starts_with("from ")
    {
        "\n\n"
    } else {
        "\n"
    };
    PlanEditResult {
        ok: true,
        error: None,
        edits: vec![PlannedEdit {
            start: u16_off,
            end: u16_off,
            replacement: format!("{}{}{}", prefix, stmt, suffix),
        }],
    }
}

#[allow(clippy::too_many_arguments)]
pub fn plan_py_create(
    abs_path: &str,
    text: &str,
    position: &str,
    has_anchor: bool,
    anchor_start: usize,
    anchor_end: usize,
    anchor_column: usize,
    code: &str,
) -> PlanEditResult {
    let smap = SourceMap::new(text);
    let clean_code = code.trim_matches(['\r', '\n']);

    if position == "top" {
        let (insert_b, needs_nl) = find_import_insert_byte(text, &smap);
        let u16_off = smap.byte_to_utf16(insert_b, text.len());
        let lead = if needs_nl || insert_b > 0 { "\n\n" } else { "" };
        let trail = if insert_b < text.len() { "\n\n" } else { "\n" };
        return PlanEditResult {
            ok: true,
            error: None,
            edits: vec![PlannedEdit {
                start: u16_off,
                end: u16_off,
                replacement: format!("{}{}{}", lead, clean_code, trail),
            }],
        };
    }

    if position == "bottom" {
        let end_u16 = smap.byte_to_utf16(text.len(), text.len());
        let repl = if text.trim().is_empty() || text.ends_with("\n\n") {
            format!("{}\n", clean_code)
        } else if text.ends_with('\n') {
            format!("\n{}\n", clean_code)
        } else {
            format!("\n\n{}\n", clean_code)
        };
        return PlanEditResult {
            ok: true,
            error: None,
            edits: vec![PlannedEdit {
                start: end_u16,
                end: end_u16,
                replacement: repl,
            }],
        };
    }

    if position.starts_with("after:") {
        if !has_anchor {
            return PlanEditResult {
                ok: false,
                error: Some("after: position requires an anchor symbol".to_string()),
                edits: Vec::new(),
            };
        }
        let anchor_start_b = smap.utf16_to_byte(anchor_start, text.len());
        let indent_prefix = smap.line_indent_prefix(anchor_start_b, text);
        let indented = indent_block(clean_code, indent_prefix);
        return PlanEditResult {
            ok: true,
            error: None,
            edits: vec![PlannedEdit {
                start: anchor_end,
                end: anchor_end,
                replacement: format!("\n\n{}", indented),
            }],
        };
    }

    if position.starts_with("inside:") {
        if !has_anchor {
            return PlanEditResult {
                ok: false,
                error: Some("inside: position requires an anchor symbol".to_string()),
                edits: Vec::new(),
            };
        }
        let suite = match ast::Suite::parse(text, abs_path) {
            Ok(s) => s,
            Err(e) => {
                return PlanEditResult {
                    ok: false,
                    error: Some(format!("Cannot parse file for inside: create: {}", e.error)),
                    edits: Vec::new(),
                };
            }
        };

        let anchor_start_b = smap.utf16_to_byte(anchor_start, text.len());
        let anchor_end_b = smap.utf16_to_byte(anchor_end, text.len());

        // Find the largest ClassDef / FunctionDef within anchor bounds
        let mut best: Option<(usize, usize, &[Stmt])> = None;
        fn find_container<'a>(
            stmts: &'a [Stmt],
            as_b: usize,
            ae_b: usize,
            best: &mut Option<(usize, usize, &'a [Stmt])>,
        ) {
            for s in stmts {
                let r = s.range();
                let ns = r.start().to_usize();
                let ne = r.end().to_usize();
                let body_opt: Option<&'a [Stmt]> = match s {
                    Stmt::ClassDef(cd) => Some(&cd.body),
                    Stmt::FunctionDef(fd) => Some(&fd.body),
                    Stmt::AsyncFunctionDef(fd) => Some(&fd.body),
                    _ => None,
                };
                if let Some(body) = body_opt {
                    if ns >= as_b && ne <= ae_b + 2 {
                        let span = ne.saturating_sub(ns);
                        let better = best
                            .map(|(bs, be, _)| span > be.saturating_sub(bs))
                            .unwrap_or(true);
                        if better {
                            *best = Some((ns, ne, body));
                        }
                    }
                    find_container(body, as_b, ae_b, best);
                }
            }
        }
        find_container(&suite, anchor_start_b, anchor_end_b, &mut best);

        let Some((node_start_b, _, body)) = best else {
            return PlanEditResult {
                ok: false,
                error: Some("Could not locate container AST body for inside: create".to_string()),
                edits: Vec::new(),
            };
        };
        if body.is_empty() {
            return PlanEditResult {
                ok: false,
                error: Some("Container AST body is empty".to_string()),
                edits: Vec::new(),
            };
        }

        let p_line = smap.byte_to_line(node_start_b);
        let first_b = body[0].range().start().to_usize();
        let first_line = smap.byte_to_line(first_b);
        let first_line_start = smap.line_start_byte(first_line, text.len());
        let first_col = first_b.saturating_sub(first_line_start);

        let child_indent = if first_line > p_line && first_col > anchor_column {
            text.get(first_line_start..first_b).unwrap_or("    ").to_string()
        } else {
            let p_indent = smap.line_indent_prefix(node_start_b, text);
            format!("{}{}", p_indent, detect_indent_step(text))
        };

        let indented = indent_block(clean_code, &child_indent);

        // If body is solely `pass` or `...`, replace it cleanly
        if body.len() == 1 {
            let is_placeholder = match &body[0] {
                Stmt::Pass(_) => true,
                Stmt::Expr(e) => matches!(e.value.as_ref(), Expr::Constant(c) if matches!(c.value, Constant::Ellipsis)),
                _ => false,
            };
            if is_placeholder {
                let ph_start = body[0].range().start().to_usize().min(text.len());
                let ph_end = body[0].range().end().to_usize().min(text.len());
                let ph_line = smap.byte_to_line(ph_start);
                if ph_line == p_line {
                    // Single-line container like `class Foo: pass` — preserve header before `:`
                    let mut rep_start = ph_start;
                    while rep_start > 0 && text.as_bytes()[rep_start - 1] == b' ' {
                        rep_start -= 1;
                    }
                    let p_s = smap.byte_to_utf16(rep_start, text.len());
                    let p_e = smap.byte_to_utf16(ph_end, text.len());
                    return PlanEditResult {
                        ok: true,
                        error: None,
                        edits: vec![PlannedEdit {
                            start: p_s,
                            end: p_e,
                            replacement: format!("\n{}", indented),
                        }],
                    };
                }
                let ph_end_line = smap.byte_to_line(ph_end.saturating_sub(1).max(ph_start));
                let p_s = smap.byte_to_utf16(smap.line_start_byte(ph_line, text.len()), text.len());
                let p_e = smap.byte_to_utf16(smap.line_end_byte(ph_end_line, text), text.len());
                return PlanEditResult {
                    ok: true,
                    error: None,
                    edits: vec![PlannedEdit {
                        start: p_s,
                        end: p_e,
                        replacement: indented,
                    }],
                };
            }
        }

        let last = body.last().unwrap();
        let last_end_line = smap.byte_to_line(last.range().end().to_usize().saturating_sub(1));
        let insert_b = smap.line_end_byte(last_end_line, text);
        let u16_off = smap.byte_to_utf16(insert_b, text.len());
        return PlanEditResult {
            ok: true,
            error: None,
            edits: vec![PlannedEdit {
                start: u16_off,
                end: u16_off,
                replacement: format!("\n\n{}", indented),
            }],
        };
    }

    PlanEditResult {
        ok: false,
        error: Some(format!("Unsupported create position: {}", position)),
        edits: Vec::new(),
    }
}

// --- Scope Analysis (Shared by Auto-Imports & Diagnostics) ---

fn collect_target_names(expr: &Expr, out: &mut HashSet<String>) {
    match expr {
        Expr::Name(n) => {
            out.insert(n.id.to_string());
        }
        Expr::Tuple(t) => {
            for e in &t.elts {
                collect_target_names(e, out);
            }
        }
        Expr::List(l) => {
            for e in &l.elts {
                collect_target_names(e, out);
            }
        }
        Expr::Starred(s) => collect_target_names(&s.value, out),
        _ => {}
    }
}

fn collect_pattern_names(pat: &Pattern, out: &mut HashSet<String>) {
    match pat {
        Pattern::MatchAs(x) => {
            if let Some(n) = &x.name {
                out.insert(n.to_string());
            }
            if let Some(p) = &x.pattern {
                collect_pattern_names(p, out);
            }
        }
        Pattern::MatchStar(x) => {
            if let Some(n) = &x.name {
                out.insert(n.to_string());
            }
        }
        Pattern::MatchMapping(x) => {
            if let Some(r) = &x.rest {
                out.insert(r.to_string());
            }
            for p in &x.patterns {
                collect_pattern_names(p, out);
            }
        }
        Pattern::MatchSequence(x) => {
            for p in &x.patterns {
                collect_pattern_names(p, out);
            }
        }
        Pattern::MatchClass(x) => {
            for p in &x.patterns {
                collect_pattern_names(p, out);
            }
            for p in &x.kwd_patterns {
                collect_pattern_names(p, out);
            }
        }
        Pattern::MatchOr(x) => {
            for p in &x.patterns {
                collect_pattern_names(p, out);
            }
        }
        Pattern::MatchValue(_) | Pattern::MatchSingleton(_) => {}
    }
}

fn collect_named_exprs(expr: &Expr, out: &mut HashSet<String>) {
    match expr {
        Expr::NamedExpr(ne) => {
            collect_target_names(&ne.target, out);
            collect_named_exprs(&ne.value, out);
        }
        // In Python (PEP 572), walrus `:=` inside comprehensions binds in the enclosing scope,
        // whereas inside a `lambda` it binds inside the lambda's own scope.
        Expr::Lambda(_) => {}
        _ => visit_expr_children(expr, &mut |ch| collect_named_exprs(ch, out)),
    }
}

fn collect_scope_bindings(stmts: &[Stmt]) -> HashSet<String> {
    let mut bound = HashSet::new();

    fn walk(s: &Stmt, bound: &mut HashSet<String>) {
        match s {
            Stmt::FunctionDef(x) => {
                bound.insert(x.name.to_string());
            }
            Stmt::AsyncFunctionDef(x) => {
                bound.insert(x.name.to_string());
            }
            Stmt::ClassDef(x) => {
                bound.insert(x.name.to_string());
            }
            Stmt::Import(x) => {
                for a in &x.names {
                    let local = a
                        .asname
                        .as_deref()
                        .unwrap_or_else(|| a.name.split('.').next().unwrap_or(a.name.as_str()));
                    bound.insert(local.to_string());
                }
            }
            Stmt::ImportFrom(x) => {
                for a in &x.names {
                    if a.name.as_str() != "*" {
                        let local = a.asname.as_deref().unwrap_or(a.name.as_str());
                        bound.insert(local.to_string());
                    }
                }
            }
            Stmt::Assign(x) => {
                for t in &x.targets {
                    collect_target_names(t, bound);
                }
                collect_named_exprs(&x.value, bound);
            }
            Stmt::AnnAssign(x) => {
                collect_target_names(&x.target, bound);
                if let Some(v) = &x.value {
                    collect_named_exprs(v, bound);
                }
            }
            Stmt::AugAssign(x) => {
                collect_target_names(&x.target, bound);
                collect_named_exprs(&x.value, bound);
            }
            Stmt::For(x) => {
                collect_target_names(&x.target, bound);
                collect_named_exprs(&x.iter, bound);
                for st in &x.body {
                    walk(st, bound);
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
            }
            Stmt::AsyncFor(x) => {
                collect_target_names(&x.target, bound);
                collect_named_exprs(&x.iter, bound);
                for st in &x.body {
                    walk(st, bound);
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
            }
            Stmt::While(x) => {
                collect_named_exprs(&x.test, bound);
                for st in &x.body {
                    walk(st, bound);
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
            }
            Stmt::If(x) => {
                collect_named_exprs(&x.test, bound);
                for st in &x.body {
                    walk(st, bound);
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
            }
            Stmt::With(x) => {
                for item in &x.items {
                    collect_named_exprs(&item.context_expr, bound);
                    if let Some(ov) = &item.optional_vars {
                        collect_target_names(ov, bound);
                    }
                }
                for st in &x.body {
                    walk(st, bound);
                }
            }
            Stmt::AsyncWith(x) => {
                for item in &x.items {
                    collect_named_exprs(&item.context_expr, bound);
                    if let Some(ov) = &item.optional_vars {
                        collect_target_names(ov, bound);
                    }
                }
                for st in &x.body {
                    walk(st, bound);
                }
            }
            Stmt::Try(x) => {
                for st in &x.body {
                    walk(st, bound);
                }
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(n) = &eh.name {
                        bound.insert(n.to_string());
                    }
                    for st in &eh.body {
                        walk(st, bound);
                    }
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
                for st in &x.finalbody {
                    walk(st, bound);
                }
            }
            Stmt::TryStar(x) => {
                for st in &x.body {
                    walk(st, bound);
                }
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(n) = &eh.name {
                        bound.insert(n.to_string());
                    }
                    for st in &eh.body {
                        walk(st, bound);
                    }
                }
                for st in &x.orelse {
                    walk(st, bound);
                }
                for st in &x.finalbody {
                    walk(st, bound);
                }
            }
            Stmt::Match(x) => {
                collect_named_exprs(&x.subject, bound);
                for c in &x.cases {
                    collect_pattern_names(&c.pattern, bound);
                    if let Some(g) = &c.guard {
                        collect_named_exprs(g, bound);
                    }
                    for st in &c.body {
                        walk(st, bound);
                    }
                }
            }
            Stmt::Assert(x) => {
                collect_named_exprs(&x.test, bound);
                if let Some(m) = &x.msg {
                    collect_named_exprs(m, bound);
                }
            }
            Stmt::Raise(x) => {
                if let Some(e) = &x.exc {
                    collect_named_exprs(e, bound);
                }
                if let Some(c) = &x.cause {
                    collect_named_exprs(c, bound);
                }
            }
            Stmt::Delete(x) => {
                for t in &x.targets {
                    collect_named_exprs(t, bound);
                }
            }
            Stmt::Global(x) => {
                for n in &x.names {
                    bound.insert(n.to_string());
                }
            }
            Stmt::Nonlocal(x) => {
                for n in &x.names {
                    bound.insert(n.to_string());
                }
            }
            Stmt::TypeAlias(x) => {
                if let Expr::Name(n) = x.name.as_ref() {
                    bound.insert(n.id.to_string());
                }
            }
            Stmt::Expr(x) => collect_named_exprs(&x.value, bound),
            Stmt::Return(x) => {
                if let Some(v) = &x.value {
                    collect_named_exprs(v, bound);
                }
            }
            _ => {}
        }
    }

    for s in stmts {
        walk(s, &mut bound);
    }
    bound
}

fn has_star_import(stmts: &[Stmt]) -> bool {
    for s in stmts {
        match s {
            Stmt::ImportFrom(imp) if imp.names.iter().any(|a| a.name.as_str() == "*") => {
                return true;
            }
            Stmt::If(x) if has_star_import(&x.body) || has_star_import(&x.orelse) => return true,
            Stmt::Try(x)
                if has_star_import(&x.body)
                    || has_star_import(&x.orelse)
                    || has_star_import(&x.finalbody)
                    || x.handlers.iter().any(|h| {
                        let ast::ExceptHandler::ExceptHandler(eh) = h;
                        has_star_import(&eh.body)
                    }) =>
            {
                return true;
            }
            Stmt::TryStar(x)
                if has_star_import(&x.body)
                    || has_star_import(&x.orelse)
                    || has_star_import(&x.finalbody)
                    || x.handlers.iter().any(|h| {
                        let ast::ExceptHandler::ExceptHandler(eh) = h;
                        has_star_import(&eh.body)
                    }) =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

fn find_unbound_names(suite: &[Stmt], smap: &SourceMap) -> Vec<(String, usize)> {
    // Skip files with `from x import *` (including inside `if`/`try` blocks)
    if has_star_import(suite) {
        return Vec::new();
    }

    let module_env = collect_scope_bindings(suite);
    let mut unbound: Vec<(String, usize)> = Vec::new();

    fn visit_expr(expr: &Expr, env: &HashSet<String>, smap: &SourceMap, unbound: &mut Vec<(String, usize)>) {
        match expr {
            Expr::Name(n) => {
                if matches!(n.ctx, ExprContext::Load)
                    && !env.contains(n.id.as_str())
                    && !is_builtin(n.id.as_str())
                {
                    unbound.push((n.id.to_string(), smap.byte_to_line(n.range().start().to_usize())));
                }
            }
            Expr::Attribute(a) => {
                visit_expr(&a.value, env, smap, unbound);
            }
            Expr::Lambda(l) => {
                for a in iter_args_with_defaults(&l.args) {
                    if let Some(d) = &a.default {
                        visit_expr(d, env, smap, unbound);
                    }
                }
                let mut inner = env.clone();
                for a in iter_all_args(&l.args) {
                    inner.insert(a.arg.to_string());
                }
                collect_named_exprs(&l.body, &mut inner);
                visit_expr(&l.body, &inner, smap, unbound);
            }
            Expr::ListComp(c) => {
                let mut comp_env = env.clone();
                for g in &c.generators {
                    visit_expr(&g.iter, &comp_env, smap, unbound);
                    collect_target_names(&g.target, &mut comp_env);
                    for cond in &g.ifs {
                        visit_expr(cond, &comp_env, smap, unbound);
                    }
                }
                visit_expr(&c.elt, &comp_env, smap, unbound);
            }
            Expr::SetComp(c) => {
                let mut comp_env = env.clone();
                for g in &c.generators {
                    visit_expr(&g.iter, &comp_env, smap, unbound);
                    collect_target_names(&g.target, &mut comp_env);
                    for cond in &g.ifs {
                        visit_expr(cond, &comp_env, smap, unbound);
                    }
                }
                visit_expr(&c.elt, &comp_env, smap, unbound);
            }
            Expr::GeneratorExp(c) => {
                let mut comp_env = env.clone();
                for g in &c.generators {
                    visit_expr(&g.iter, &comp_env, smap, unbound);
                    collect_target_names(&g.target, &mut comp_env);
                    for cond in &g.ifs {
                        visit_expr(cond, &comp_env, smap, unbound);
                    }
                }
                visit_expr(&c.elt, &comp_env, smap, unbound);
            }
            Expr::DictComp(c) => {
                let mut comp_env = env.clone();
                for g in &c.generators {
                    visit_expr(&g.iter, &comp_env, smap, unbound);
                    collect_target_names(&g.target, &mut comp_env);
                    for cond in &g.ifs {
                        visit_expr(cond, &comp_env, smap, unbound);
                    }
                }
                visit_expr(&c.key, &comp_env, smap, unbound);
                visit_expr(&c.value, &comp_env, smap, unbound);
            }
            _ => {
                visit_expr_children(expr, &mut |ch| visit_expr(ch, env, smap, unbound));
            }
        }
    }

    fn visit_stmt(stmt: &Stmt, env: &HashSet<String>, smap: &SourceMap, unbound: &mut Vec<(String, usize)>) {
        match stmt {
            Stmt::FunctionDef(fd) => {
                visit_func(
                    &fd.decorator_list,
                    &fd.args,
                    fd.returns.as_deref(),
                    &fd.type_params,
                    &fd.body,
                    env,
                    env,
                    smap,
                    unbound,
                );
            }
            Stmt::AsyncFunctionDef(fd) => {
                visit_func(
                    &fd.decorator_list,
                    &fd.args,
                    fd.returns.as_deref(),
                    &fd.type_params,
                    &fd.body,
                    env,
                    env,
                    smap,
                    unbound,
                );
            }
            Stmt::ClassDef(cd) => {
                for d in &cd.decorator_list {
                    visit_expr(d, env, smap, unbound);
                }
                let mut cls_outer = env.clone();
                for tp in &cd.type_params {
                    if let Some(n) = type_param_name(tp) {
                        cls_outer.insert(n);
                    }
                }
                for b in &cd.bases {
                    visit_expr(b, &cls_outer, smap, unbound);
                }
                for kw in &cd.keywords {
                    visit_expr(&kw.value, &cls_outer, smap, unbound);
                }
                let mut cls_body_env = cls_outer.clone();
                cls_body_env.extend(collect_scope_bindings(&cd.body));
                for s in &cd.body {
                    match s {
                        // In Python, a method's decorators/defaults/annotations are evaluated
                        // in class body scope, while its body sees only enclosing non-class scopes.
                        Stmt::FunctionDef(fd) => {
                            visit_func(
                                &fd.decorator_list,
                                &fd.args,
                                fd.returns.as_deref(),
                                &fd.type_params,
                                &fd.body,
                                &cls_body_env,
                                &cls_outer,
                                smap,
                                unbound,
                            );
                        }
                        Stmt::AsyncFunctionDef(fd) => {
                            visit_func(
                                &fd.decorator_list,
                                &fd.args,
                                fd.returns.as_deref(),
                                &fd.type_params,
                                &fd.body,
                                &cls_body_env,
                                &cls_outer,
                                smap,
                                unbound,
                            );
                        }
                        _ => visit_stmt(s, &cls_body_env, smap, unbound),
                    }
                }
            }
            Stmt::Try(t) => {
                for s in &t.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for h in &t.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(ty) = &eh.type_ {
                        visit_expr(ty, env, smap, unbound);
                    }
                    let mut sub_env = env.clone();
                    if let Some(n) = &eh.name {
                        sub_env.insert(n.to_string());
                    }
                    for s in &eh.body {
                        visit_stmt(s, &sub_env, smap, unbound);
                    }
                }
                for s in &t.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &t.finalbody {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::TryStar(t) => {
                for s in &t.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for h in &t.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(ty) = &eh.type_ {
                        visit_expr(ty, env, smap, unbound);
                    }
                    let mut sub_env = env.clone();
                    if let Some(n) = &eh.name {
                        sub_env.insert(n.to_string());
                    }
                    for s in &eh.body {
                        visit_stmt(s, &sub_env, smap, unbound);
                    }
                }
                for s in &t.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &t.finalbody {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::If(x) => {
                visit_expr(&x.test, env, smap, unbound);
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &x.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::For(x) => {
                visit_expr(&x.iter, env, smap, unbound);
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &x.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::AsyncFor(x) => {
                visit_expr(&x.iter, env, smap, unbound);
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &x.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::While(x) => {
                visit_expr(&x.test, env, smap, unbound);
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
                for s in &x.orelse {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::With(x) => {
                for item in &x.items {
                    visit_expr(&item.context_expr, env, smap, unbound);
                }
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::AsyncWith(x) => {
                for item in &x.items {
                    visit_expr(&item.context_expr, env, smap, unbound);
                }
                for s in &x.body {
                    visit_stmt(s, env, smap, unbound);
                }
            }
            Stmt::Match(x) => {
                visit_expr(&x.subject, env, smap, unbound);
                for c in &x.cases {
                    visit_pattern_exprs(&c.pattern, &mut |e| visit_expr(e, env, smap, unbound));
                    let mut c_env = env.clone();
                    collect_pattern_names(&c.pattern, &mut c_env);
                    if let Some(g) = &c.guard {
                        visit_expr(g, &c_env, smap, unbound);
                    }
                    for s in &c.body {
                        visit_stmt(s, &c_env, smap, unbound);
                    }
                }
            }
            Stmt::TypeAlias(ta) => {
                let mut ta_env = env.clone();
                for tp in &ta.type_params {
                    if let Some(n) = type_param_name(tp) {
                        ta_env.insert(n);
                    }
                }
                visit_expr(&ta.value, &ta_env, smap, unbound);
            }
            _ => {
                visit_stmt_exprs(stmt, &mut |e| visit_expr(e, env, smap, unbound));
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn visit_func(
        decorators: &[Expr],
        args: &ast::Arguments,
        returns: Option<&Expr>,
        type_params: &[ast::TypeParam],
        body: &[Stmt],
        header_env: &HashSet<String>,
        body_env: &HashSet<String>,
        smap: &SourceMap,
        unbound: &mut Vec<(String, usize)>,
    ) {
        for d in decorators {
            visit_expr(d, header_env, smap, unbound);
        }
        for a in iter_args_with_defaults(args) {
            if let Some(d) = &a.default {
                visit_expr(d, header_env, smap, unbound);
            }
        }
        let mut ann_env = header_env.clone();
        for tp in type_params {
            if let Some(n) = type_param_name(tp) {
                ann_env.insert(n);
            }
        }
        for a in iter_all_args(args) {
            if let Some(ann) = &a.annotation {
                visit_expr(ann, &ann_env, smap, unbound);
            }
        }
        if let Some(ret) = returns {
            visit_expr(ret, &ann_env, smap, unbound);
        }
        let mut local_env = body_env.clone();
        for tp in type_params {
            if let Some(n) = type_param_name(tp) {
                local_env.insert(n);
            }
        }
        for a in iter_all_args(args) {
            local_env.insert(a.arg.to_string());
        }
        local_env.extend(collect_scope_bindings(body));
        for s in body {
            visit_stmt(s, &local_env, smap, unbound);
        }
    }

    for s in suite {
        visit_stmt(s, &module_env, smap, &mut unbound);
    }
    unbound
}

fn type_param_name(tp: &ast::TypeParam) -> Option<String> {
    match tp {
        ast::TypeParam::TypeVar(x) => Some(x.name.to_string()),
        ast::TypeParam::ParamSpec(x) => Some(x.name.to_string()),
        ast::TypeParam::TypeVarTuple(x) => Some(x.name.to_string()),
    }
}

// --- Auto-Imports ---

pub fn compute_auto_imports(ws: &PythonWorkspace, touched_abs: &[String]) -> AutoImportResult {
    let mut applied = Vec::new();
    let mut ambiguous = Vec::new();
    let mut edits = Vec::new();

    for abs_p in touched_abs {
        let p = PathBuf::from(abs_p);
        let real = canonicalize_best_effort(&p);
        let rel_p = to_posix_rel(&ws.root_dir, &real);
        let Some(fe) = ws.files.get(&rel_p) else {
            continue;
        };
        let Some(suite) = &fe.suite else {
            continue;
        };

        let unbound = find_unbound_names(suite, &fe.smap);
        if unbound.is_empty() {
            continue;
        }

        let mut seen_names: HashSet<String> = HashSet::new();
        let mut new_text = fe.content.clone();
        let mut changed = false;

        for (name, _) in unbound {
            if !seen_names.insert(name.clone()) {
                continue;
            }

            let mut ws_cands: Vec<String> = ws
                .exported_by_name
                .get(&name)
                .map(|v| {
                    v.iter()
                        .filter(|(m, _)| m != &fe.module_name)
                        .map(|(m, _)| m.clone())
                        .collect()
                })
                .unwrap_or_default();
            ws_cands.sort();
            ws_cands.dedup();

            let stmt = if ws_cands.len() == 1 {
                Some(format!("from {} import {}", ws_cands[0], name))
            } else if ws_cands.len() > 1 {
                ambiguous.push(AmbiguousImport {
                    identifier: name.clone(),
                    file: rel_p.clone(),
                    candidates: ws_cands
                        .iter()
                        .map(|m| format!("from {} import {}", m, name))
                        .collect(),
                });
                None
            } else if let Some(m) = stdlib_symbol_module(&name) {
                Some(format!("from {} import {}", m, name))
            } else if is_stdlib_module(&name) {
                Some(format!("import {}", name))
            } else {
                None
            };

            if let Some(st) = stmt {
                let plan = plan_py_import(&new_text, &st);
                if plan.ok && !plan.edits.is_empty() {
                    let smap = SourceMap::new(&new_text);
                    let mut sorted_edits = plan.edits;
                    sorted_edits.sort_by_key(|a| std::cmp::Reverse(a.start));
                    for pe in sorted_edits {
                        let sb = smap.utf16_to_byte(pe.start, new_text.len());
                        let eb = smap.utf16_to_byte(pe.end, new_text.len());
                        new_text.replace_range(sb..eb, &pe.replacement);
                    }
                    applied.push(format!("{}: {}", rel_p, st));
                    changed = true;
                }
            }
        }

        if changed {
            edits.push(AutoImportFileEdit {
                abs_path: fe.abs_path.clone(),
                new_text,
            });
        }
    }

    AutoImportResult {
        applied,
        ambiguous,
        edits,
    }
}

// --- Diagnostics (Parallel across files via rayon!) ---

fn check_call_arity(
    call: &ast::ExprCall,
    info: &FuncParamInfo,
    fn_name: &str,
    is_bound_method: bool,
) -> Option<String> {
    if info.has_transforming_decorator {
        return None;
    }
    if call.args.iter().any(|a| matches!(a, Expr::Starred(_))) {
        return None;
    }
    if call.keywords.iter().any(|kw| kw.arg.is_none()) {
        return None;
    }

    let drop_first = is_bound_method && !info.is_staticmethod && !info.pos_names.is_empty();
    let pos_names: &[String] = if drop_first {
        &info.pos_names[1..]
    } else {
        &info.pos_names[..]
    };
    let total_pos = pos_names.len();
    let min_pos = if drop_first {
        info.min_pos.saturating_sub(1)
    } else {
        info.min_pos
    };
    let posonly_count = if drop_first {
        info.posonly_count.saturating_sub(1)
    } else {
        info.posonly_count
    };

    let n_pos_given = call.args.len();
    if !info.has_vararg && n_pos_given > total_pos {
        return Some(format!(
            "{}() takes at most {} positional argument(s) but {} were given",
            fn_name, total_pos, n_pos_given
        ));
    }

    let mut provided_kw: HashSet<&str> = HashSet::new();
    for kw in &call.keywords {
        let Some(arg_name) = kw.arg.as_deref() else {
            continue;
        };
        if !provided_kw.insert(arg_name) {
            return Some(format!(
                "{}() got multiple values for keyword argument '{}'",
                fn_name, arg_name
            ));
        }
        // Check duplicate positional + keyword argument (e.g. def f(a, b=0): f(1, a=2))
        if pos_names[..n_pos_given.min(total_pos)]
            .iter()
            .skip(posonly_count)
            .any(|p| p == arg_name)
        {
            return Some(format!(
                "{}() got multiple values for argument '{}'",
                fn_name, arg_name
            ));
        }
        let valid_pos_kw = pos_names[posonly_count..].iter().any(|p| p == arg_name);
        if !valid_pos_kw && !info.kwonly_names.contains(arg_name) && !info.has_kwarg {
            return Some(format!(
                "{}() got an unexpected keyword argument '{}'",
                fn_name, arg_name
            ));
        }
    }

    let mut missing_pos: Vec<&str> = Vec::new();
    for (idx, pname) in pos_names.iter().enumerate().take(min_pos) {
        if idx >= n_pos_given && !provided_kw.contains(pname.as_str()) {
            missing_pos.push(pname.as_str());
        }
    }
    if !missing_pos.is_empty() {
        return Some(format!(
            "{}() missing {} required argument(s): {}",
            fn_name,
            missing_pos.len(),
            missing_pos.join(", ")
        ));
    }

    let mut missing_kw: Vec<&str> = info
        .required_kwonly
        .iter()
        .filter(|k| !provided_kw.contains(k.as_str()))
        .map(|k| k.as_str())
        .collect();
    if !missing_kw.is_empty() {
        missing_kw.sort();
        return Some(format!(
            "{}() missing required keyword-only argument(s): {}",
            fn_name,
            missing_kw.join(", ")
        ));
    }

    None
}

fn enclosing_sym_id(fe: &FileEntry, line: usize) -> Option<String> {
    let mut best: Option<(usize, &str)> = None;
    for s in &fe.symbols {
        if s.start_line <= line && line <= s.end_line {
            let span = s.end_line - s.start_line;
            if best.map(|(bspan, _)| span < bspan).unwrap_or(true) {
                best = Some((span, s.id.as_str()));
            }
        }
    }
    best.map(|(_, id)| id.to_string())
}

pub fn collect_diagnostics(ws: &PythonWorkspace, abs_files: &[String]) -> DiagnosticsResult {
    let per_file: Vec<Vec<CompactDiagnostic>> = abs_files
        .par_iter()
        .map(|abs_p| collect_file_diagnostics(ws, abs_p))
        .collect();

    let mut diags = Vec::new();
    let mut truncated = false;
    for list in per_file {
        for d in list {
            if diags.len() >= 40 {
                truncated = true;
                break;
            }
            diags.push(d);
        }
        if truncated {
            break;
        }
    }
    DiagnosticsResult {
        diagnostics: diags,
        truncated,
    }
}

fn collect_file_diagnostics(ws: &PythonWorkspace, abs_p: &str) -> Vec<CompactDiagnostic> {
    let p = PathBuf::from(abs_p);
    let real = canonicalize_best_effort(&p);
    let rel_p = to_posix_rel(&ws.root_dir, &real);
    let Some(fe) = ws.files.get(&rel_p) else {
        return Vec::new();
    };
    let mut diags = Vec::new();

    if let Some((line, msg)) = &fe.parse_err {
        diags.push(CompactDiagnostic {
            file: rel_p,
            symbol: None,
            line: *line,
            code: "PY0001".to_string(),
            message: msg.clone(),
        });
        return diags;
    }
    let Some(suite) = &fe.suite else {
        return diags;
    };

    // 2. Unresolved local imports
    for stmt in suite {
        if let Stmt::ImportFrom(imp) = stmt {
            let level = imp.level.map(|l| l.to_usize()).unwrap_or(0);
            let base_mod = resolve_relative_module(fe, level, imp.module.as_deref());
            if ws.module_to_rel.contains_key(&base_mod) {
                let line = fe.smap.byte_to_line(stmt.range().start().to_usize());
                for alias in &imp.names {
                    let aname = alias.name.as_str();
                    if aname == "*" {
                        continue;
                    }
                    let sub_mod = format!("{}.{}", base_mod, aname);
                    if ws.module_to_rel.contains_key(&sub_mod) {
                        continue;
                    }
                    if ws.resolve_symbol_in_module(&base_mod, aname, 0).is_none() {
                        diags.push(CompactDiagnostic {
                            file: rel_p.clone(),
                            symbol: None,
                            line,
                            code: "PY0002".to_string(),
                            message: format!("Cannot import name '{}' from '{}'", aname, base_mod),
                        });
                    }
                }
            }
        }
    }

    // 3. Undefined names
    let mut seen_undef: HashSet<(String, usize)> = HashSet::new();
    for (name, line) in find_unbound_names(suite, &fe.smap) {
        if seen_undef.insert((name.clone(), line)) {
            diags.push(CompactDiagnostic {
                file: rel_p.clone(),
                symbol: enclosing_sym_id(fe, line),
                line,
                code: "PY0003".to_string(),
                message: format!("Name '{}' is not defined", name),
            });
        }
    }

    // 4. Call arity & missing workspace module attributes
    for sym in &fe.symbols {
        let Some(&(top_idx, mem_idx)) = fe.sym_stmt_idx.get(&sym.id) else {
            continue;
        };
        let stmt = match mem_idx {
            None => &suite[top_idx],
            Some(mi) => match &suite[top_idx] {
                Stmt::ClassDef(cd) => &cd.body[mi],
                _ => continue,
            },
        };
        let parent_cls_id = sym.parent_id.as_deref();
        let mut local_var_types: HashMap<String, String> = HashMap::new();
        let mut local_bound: HashSet<String> = HashSet::new();

        let walk_stmts: Vec<&Stmt> = match stmt {
            Stmt::FunctionDef(fd) => {
                for a in iter_all_args(&fd.args) {
                    local_bound.insert(a.arg.to_string());
                    if let Some(ann) = &a.annotation {
                        if let Some(tname) = extract_type_name(ann) {
                            if let Some(cid) = ws.resolve_type_to_class_id(fe, &tname) {
                                local_var_types.insert(a.arg.to_string(), cid);
                            }
                        }
                    }
                }
                collect_local_assigned_names(&fd.body, &mut local_bound);
                collect_local_var_types_in_stmts(ws, fe, &fd.body, &mut local_var_types);
                fd.body.iter().collect()
            }
            Stmt::AsyncFunctionDef(fd) => {
                for a in iter_all_args(&fd.args) {
                    local_bound.insert(a.arg.to_string());
                    if let Some(ann) = &a.annotation {
                        if let Some(tname) = extract_type_name(ann) {
                            if let Some(cid) = ws.resolve_type_to_class_id(fe, &tname) {
                                local_var_types.insert(a.arg.to_string(), cid);
                            }
                        }
                    }
                }
                collect_local_assigned_names(&fd.body, &mut local_bound);
                collect_local_var_types_in_stmts(ws, fe, &fd.body, &mut local_var_types);
                fd.body.iter().collect()
            }
            Stmt::ClassDef(cd) => cd
                .body
                .iter()
                .filter(|it| {
                    !matches!(
                        it,
                        Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) | Stmt::ClassDef(_)
                    )
                })
                .collect(),
            other => vec![other],
        };

        for ws_stmt in walk_stmts {
            visit_stmt_exprs(ws_stmt, &mut |e| {
                check_expr_diags(
                    ws,
                    fe,
                    &sym.id,
                    parent_cls_id,
                    &local_var_types,
                    &local_bound,
                    e,
                    &mut diags,
                );
            });
        }
    }

    diags
}

#[allow(clippy::too_many_arguments)]
fn check_expr_diags(
    ws: &PythonWorkspace,
    fe: &FileEntry,
    sym_id: &str,
    parent_cls_id: Option<&str>,
    local_var_types: &HashMap<String, String>,
    local_bound: &HashSet<String>,
    expr: &Expr,
    diags: &mut Vec<CompactDiagnostic>,
) {
    match expr {
        Expr::Attribute(a) => {
            if let Expr::Name(vn) = a.value.as_ref() {
                if !local_bound.contains(vn.id.as_str()) {
                    if let Some(imp) = fe.imports.get(vn.id.as_str()) {
                        if imp.is_module && ws.module_to_rel.contains_key(&imp.module_path) {
                            let sub = format!("{}.{}", imp.module_path, a.attr.as_str());
                            if ws.resolve_symbol_in_module(&imp.module_path, a.attr.as_str(), 0).is_none()
                                && !ws.module_to_rel.contains_key(&sub)
                            {
                                diags.push(CompactDiagnostic {
                                    file: fe.rel_path.clone(),
                                    symbol: Some(sym_id.to_string()),
                                    line: fe.smap.byte_to_line(a.range().start().to_usize()),
                                    code: "PY0005".to_string(),
                                    message: format!(
                                        "Module '{}' has no attribute '{}'",
                                        imp.module_path, a.attr
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
        Expr::Call(call) => {
            let mut target_id: Option<String> = None;
            let mut is_bound = false;
            match call.func.as_ref() {
                Expr::Name(n) => {
                    if !local_bound.contains(n.id.as_str()) {
                        target_id = ws.resolve_name_in_file(fe, n.id.as_str());
                        is_bound = false;
                    }
                }
                Expr::Attribute(a) => match a.value.as_ref() {
                    Expr::Name(vn) => {
                        let vname = vn.id.as_str();
                        if vname == "self" || vname == "cls" {
                            if let Some(pcid) = parent_cls_id {
                                let mut vis = HashSet::new();
                                target_id =
                                    ws.resolve_class_method(pcid, a.attr.as_str(), &mut vis);
                                is_bound = true;
                            }
                        } else if let Some(cid) = local_var_types.get(vname) {
                            let mut vis = HashSet::new();
                            target_id = ws.resolve_class_method(cid, a.attr.as_str(), &mut vis);
                            is_bound = true;
                        } else if !local_bound.contains(vname) {
                            if let Some(imp) = fe.imports.get(vname) {
                                if imp.is_module {
                                    target_id = ws.resolve_symbol_in_module(
                                        &imp.module_path,
                                        a.attr.as_str(),
                                        0,
                                    );
                                    is_bound = false;
                                }
                            }
                        }
                    }
                    Expr::Attribute(inner) => {
                        if let Expr::Name(vn) = inner.value.as_ref() {
                            if vn.id.as_str() == "self" {
                                if let Some(pcid) = parent_cls_id {
                                    if let Some(tname) = fe
                                        .class_attrs
                                        .get(pcid)
                                        .and_then(|m| m.get(inner.attr.as_str()))
                                    {
                                        if let Some(cid) = ws.resolve_type_to_class_id(fe, tname) {
                                            let mut vis = HashSet::new();
                                            target_id =
                                                ws.resolve_class_method(&cid, a.attr.as_str(), &mut vis);
                                            is_bound = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                },
                _ => {}
            }

            if let Some(tid) = target_id {
                if let Some(tsym) = ws.get_symbol(&tid) {
                    if let Some(tfe) = ws.files.get(&tsym.file) {
                        if let Some(pinfo) = tfe.func_params.get(&tid) {
                            if let Some(msg) = check_call_arity(call, pinfo, &tsym.name, is_bound) {
                                diags.push(CompactDiagnostic {
                                    file: fe.rel_path.clone(),
                                    symbol: Some(sym_id.to_string()),
                                    line: fe.smap.byte_to_line(call.range().start().to_usize()),
                                    code: "PY0004".to_string(),
                                    message: msg,
                                });
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }

    visit_expr_children(expr, &mut |ch| {
        check_expr_diags(
            ws,
            fe,
            sym_id,
            parent_cls_id,
            local_var_types,
            local_bound,
            ch,
            diags,
        );
    });
}

// --- Compiler-Grade Multi-File Rename ---

fn find_attr_span_u16(fe: &FileEntry, attr: &ast::ExprAttribute) -> Option<(usize, usize)> {
    let end_b = attr.range().end().to_usize().min(fe.content.len());
    let attr_str = attr.attr.as_str();
    let start_b = end_b.checked_sub(attr_str.len())?;
    if fe.content.get(start_b..end_b) == Some(attr_str) {
        return Some((
            fe.smap.byte_to_utf16(start_b, fe.content.len()),
            fe.smap.byte_to_utf16(end_b, fe.content.len()),
        ));
    }
    None
}

fn find_import_alias_span_u16(fe: &FileEntry, alias: &ast::Alias) -> Option<(usize, usize)> {
    let start_b = alias.range().start().to_usize().min(fe.content.len());
    let end_b = alias.range().end().to_usize().min(fe.content.len());
    let seg = fe.content.get(start_b..end_b)?;
    let name = alias.name.as_str();
    if let Some(pos) = find_whole_word(seg, name) {
        let s = start_b + pos;
        let e = s + name.len();
        return Some((
            fe.smap.byte_to_utf16(s, fe.content.len()),
            fe.smap.byte_to_utf16(e, fe.content.len()),
        ));
    }
    None
}

fn collect_unshadowed_name_spans(fe: &FileEntry, suite: &[Stmt], target_name: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();

    fn visit_e(fe: &FileEntry, expr: &Expr, target: &str, shadowed: bool, spans: &mut Vec<(usize, usize)>) {
        match expr {
            Expr::Name(n) => {
                if !shadowed && n.id.as_str() == target {
                    let sb = n.range().start().to_usize();
                    let eb = sb + target.len();
                    if fe.content.get(sb..eb) == Some(target) {
                        spans.push((
                            fe.smap.byte_to_utf16(sb, fe.content.len()),
                            fe.smap.byte_to_utf16(eb, fe.content.len()),
                        ));
                    }
                }
            }
            Expr::Attribute(a) => visit_e(fe, &a.value, target, shadowed, spans),
            Expr::Lambda(l) => {
                for a in iter_args_with_defaults(&l.args) {
                    if let Some(d) = &a.default {
                        visit_e(fe, d, target, shadowed, spans);
                    }
                }
                let l_shadowed =
                    shadowed || iter_all_args(&l.args).iter().any(|a| a.arg.as_str() == target);
                visit_e(fe, &l.body, target, l_shadowed, spans);
            }
            _ => visit_expr_children(expr, &mut |ch| visit_e(fe, ch, target, shadowed, spans)),
        }
    }

    fn has_global_decl(stmts: &[Stmt], name: &str) -> bool {
        for s in stmts {
            match s {
                Stmt::Global(g) if g.names.iter().any(|n| n.as_str() == name) => return true,
                Stmt::If(x) if has_global_decl(&x.body, name) || has_global_decl(&x.orelse, name) => {
                    return true;
                }
                Stmt::For(x) if has_global_decl(&x.body, name) || has_global_decl(&x.orelse, name) => {
                    return true;
                }
                Stmt::AsyncFor(x)
                    if has_global_decl(&x.body, name) || has_global_decl(&x.orelse, name) =>
                {
                    return true;
                }
                Stmt::While(x) if has_global_decl(&x.body, name) || has_global_decl(&x.orelse, name) => {
                    return true;
                }
                Stmt::With(x) if has_global_decl(&x.body, name) => return true,
                Stmt::AsyncWith(x) if has_global_decl(&x.body, name) => return true,
                Stmt::Match(x)
                    if x.cases.iter().any(|c| has_global_decl(&c.body, name)) =>
                {
                    return true;
                }
                Stmt::Try(x)
                    if has_global_decl(&x.body, name)
                        || has_global_decl(&x.orelse, name)
                        || has_global_decl(&x.finalbody, name)
                        || x.handlers.iter().any(|h| {
                            let ast::ExceptHandler::ExceptHandler(eh) = h;
                            has_global_decl(&eh.body, name)
                        }) =>
                {
                    return true;
                }
                Stmt::TryStar(x)
                    if has_global_decl(&x.body, name)
                        || has_global_decl(&x.orelse, name)
                        || has_global_decl(&x.finalbody, name)
                        || x.handlers.iter().any(|h| {
                            let ast::ExceptHandler::ExceptHandler(eh) = h;
                            has_global_decl(&eh.body, name)
                        }) =>
                {
                    return true;
                }
                _ => {}
            }
        }
        false
    }

    fn visit_s(fe: &FileEntry, stmt: &Stmt, target: &str, shadowed: bool, spans: &mut Vec<(usize, usize)>) {
        match stmt {
            Stmt::FunctionDef(fd) => {
                for d in &fd.decorator_list {
                    visit_e(fe, d, target, shadowed, spans);
                }
                for a in iter_args_with_defaults(&fd.args) {
                    if let Some(d) = &a.default {
                        visit_e(fe, d, target, shadowed, spans);
                    }
                }
                for a in iter_all_args(&fd.args) {
                    if let Some(ann) = &a.annotation {
                        visit_e(fe, ann, target, shadowed, spans);
                    }
                }
                if let Some(ret) = &fd.returns {
                    visit_e(fe, ret, target, shadowed, spans);
                }
                let is_param = iter_all_args(&fd.args).iter().any(|a| a.arg.as_str() == target);
                let local_b = collect_scope_bindings(&fd.body);
                let is_glob = has_global_decl(&fd.body, target);
                let inner_shadowed = if is_glob {
                    false
                } else {
                    shadowed || is_param || local_b.contains(target)
                };
                for s in &fd.body {
                    visit_s(fe, s, target, inner_shadowed, spans);
                }
            }
            Stmt::AsyncFunctionDef(fd) => {
                for d in &fd.decorator_list {
                    visit_e(fe, d, target, shadowed, spans);
                }
                for a in iter_args_with_defaults(&fd.args) {
                    if let Some(d) = &a.default {
                        visit_e(fe, d, target, shadowed, spans);
                    }
                }
                for a in iter_all_args(&fd.args) {
                    if let Some(ann) = &a.annotation {
                        visit_e(fe, ann, target, shadowed, spans);
                    }
                }
                if let Some(ret) = &fd.returns {
                    visit_e(fe, ret, target, shadowed, spans);
                }
                let is_param = iter_all_args(&fd.args).iter().any(|a| a.arg.as_str() == target);
                let local_b = collect_scope_bindings(&fd.body);
                let is_glob = has_global_decl(&fd.body, target);
                let inner_shadowed = if is_glob {
                    false
                } else {
                    shadowed || is_param || local_b.contains(target)
                };
                for s in &fd.body {
                    visit_s(fe, s, target, inner_shadowed, spans);
                }
            }
            Stmt::ClassDef(cd) => {
                for d in &cd.decorator_list {
                    visit_e(fe, d, target, shadowed, spans);
                }
                for b in &cd.bases {
                    visit_e(fe, b, target, shadowed, spans);
                }
                for kw in &cd.keywords {
                    visit_e(fe, &kw.value, target, shadowed, spans);
                }
                let cls_bindings = collect_scope_bindings(&cd.body);
                let cls_shadowed = shadowed || cls_bindings.contains(target);
                for s in &cd.body {
                    match s {
                        // Methods do not inherit class attribute scope for their bodies
                        Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) => {
                            visit_s(fe, s, target, shadowed, spans);
                        }
                        // Never rename class attribute definition targets (e.g. `count: int = 0`)
                        Stmt::AnnAssign(aa) => {
                            visit_e(fe, &aa.annotation, target, cls_shadowed, spans);
                            if let Some(v) = &aa.value {
                                visit_e(fe, v, target, cls_shadowed, spans);
                            }
                        }
                        Stmt::Assign(a) => {
                            visit_e(fe, &a.value, target, cls_shadowed, spans);
                        }
                        _ => visit_s(fe, s, target, cls_shadowed, spans),
                    }
                }
            }
            Stmt::Try(t) => {
                for s in &t.body {
                    visit_s(fe, s, target, shadowed, spans);
                }
                for h in &t.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(ty) = &eh.type_ {
                        visit_e(fe, ty, target, shadowed, spans);
                    }
                    let h_shadowed = shadowed || eh.name.as_deref() == Some(target);
                    for s in &eh.body {
                        visit_s(fe, s, target, h_shadowed, spans);
                    }
                }
                for s in &t.orelse {
                    visit_s(fe, s, target, shadowed, spans);
                }
                for s in &t.finalbody {
                    visit_s(fe, s, target, shadowed, spans);
                }
            }
            Stmt::TryStar(t) => {
                for s in &t.body {
                    visit_s(fe, s, target, shadowed, spans);
                }
                for h in &t.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(ty) = &eh.type_ {
                        visit_e(fe, ty, target, shadowed, spans);
                    }
                    let h_shadowed = shadowed || eh.name.as_deref() == Some(target);
                    for s in &eh.body {
                        visit_s(fe, s, target, h_shadowed, spans);
                    }
                }
                for s in &t.orelse {
                    visit_s(fe, s, target, shadowed, spans);
                }
                for s in &t.finalbody {
                    visit_s(fe, s, target, shadowed, spans);
                }
            }
            Stmt::Match(m) => {
                visit_e(fe, &m.subject, target, shadowed, spans);
                for c in &m.cases {
                    visit_pattern_exprs(&c.pattern, &mut |e| visit_e(fe, e, target, shadowed, spans));
                    let mut pat_names = HashSet::new();
                    collect_pattern_names(&c.pattern, &mut pat_names);
                    let c_shadowed = shadowed || pat_names.contains(target);
                    if let Some(g) = &c.guard {
                        visit_e(fe, g, target, c_shadowed, spans);
                    }
                    for s in &c.body {
                        visit_s(fe, s, target, c_shadowed, spans);
                    }
                }
            }
            Stmt::Global(g) if !shadowed => {
                if g.names.iter().any(|n| n.as_str() == target) {
                    let sb = g.range().start().to_usize().min(fe.content.len());
                    let eb = g.range().end().to_usize().min(fe.content.len());
                    if let Some(seg) = fe.content.get(sb..eb) {
                        if let Some(pos) = find_whole_word(seg, target) {
                            let s = sb + pos;
                            let e = s + target.len();
                            spans.push((
                                fe.smap.byte_to_utf16(s, fe.content.len()),
                                fe.smap.byte_to_utf16(e, fe.content.len()),
                            ));
                        }
                    }
                }
            }
            _ => visit_stmt_exprs(stmt, &mut |e| visit_e(fe, e, target, shadowed, spans)),
        }
    }

    for s in suite {
        visit_s(fe, s, target_name, false, &mut spans);
    }
    spans
}

pub fn compute_rename(ws: &PythonWorkspace, symbol_id: &str, new_name: &str) -> RenameResult {
    if !is_valid_py_ident(new_name) {
        return RenameResult {
            ok: false,
            error: Some(format!("Invalid Python identifier: {}", new_name)),
            total_locations: 0,
            edits_by_file: None,
            file_hashes: None,
        };
    }

    let Some(sym) = ws.get_symbol(symbol_id) else {
        return RenameResult {
            ok: false,
            error: Some(format!("Symbol not found: {}", symbol_id)),
            total_locations: 0,
            edits_by_file: None,
            file_hashes: None,
        };
    };

    let old_name = sym.name.as_str();
    if old_name == new_name {
        return RenameResult {
            ok: true,
            error: None,
            total_locations: 0,
            edits_by_file: Some(HashMap::new()),
            file_hashes: Some(HashMap::new()),
        };
    }

    let Some(def_fe) = ws.files.get(&sym.file) else {
        return RenameResult {
            ok: false,
            error: Some(format!("Defining file not found: {}", sym.file)),
            total_locations: 0,
            edits_by_file: None,
            file_hashes: None,
        };
    };
    let Some(def_suite) = &def_fe.suite else {
        return RenameResult {
            ok: false,
            error: Some(format!("Defining file not parsed: {}", sym.file)),
            total_locations: 0,
            edits_by_file: None,
            file_hashes: None,
        };
    };

    let mut edits_by_file: HashMap<String, Vec<PlannedEdit>> = HashMap::new();
    let mut seen_spans: HashMap<String, HashSet<(usize, usize)>> = HashMap::new();

    let mut add_span = |abs_path: &str, s: usize, e: usize| {
        let set = seen_spans.entry(abs_path.to_string()).or_default();
        if set.insert((s, e)) {
            edits_by_file
                .entry(abs_path.to_string())
                .or_default()
                .push(PlannedEdit {
                    start: s,
                    end: e,
                    replacement: new_name.to_string(),
                });
        }
    };

    let old_name_u16_len = old_name.encode_utf16().count();

    if let Some(parent_cls_id) = &sym.parent_id {
        // Method rename
        let mut related_classes: HashSet<String> = HashSet::new();
        related_classes.insert(parent_cls_id.clone());
        for impl_id in ws.find_implementations(parent_cls_id, 50) {
            related_classes.insert(impl_id);
        }

        for cid in &related_classes {
            if let Some(csym) = ws.get_symbol(cid) {
                if let Some(cfe) = ws.files.get(&csym.file) {
                    if let Some(mid) = cfe.class_methods.get(cid).and_then(|m| m.get(old_name)) {
                        if let Some(&midx) = cfe.symbol_by_id.get(mid) {
                            let ns = cfe.symbols[midx].name_start;
                            add_span(&cfe.abs_path, ns, ns + old_name_u16_len);
                        }
                    }
                }
            }
        }

        for fe in ws.files.values() {
            let Some(suite) = &fe.suite else {
                continue;
            };
            // Pre-scan module-level variable types (e.g. `svc = LedgerService()`)
            let mut mod_var_types: HashMap<String, String> = HashMap::new();
            collect_local_var_types_in_stmts(ws, fe, suite, &mut mod_var_types);

            // 1. Walk non-def/non-class top-level statements (e.g. `if __name__ == "__main__": svc.run()`)
            let mut top_attr_spans = Vec::new();
            for stmt in suite {
                if !matches!(
                    stmt,
                    Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) | Stmt::ClassDef(_)
                ) {
                    visit_stmt_exprs(stmt, &mut |e| {
                        collect_method_rename_attrs(
                            ws,
                            fe,
                            None,
                            &mod_var_types,
                            &related_classes,
                            old_name,
                            e,
                            &mut top_attr_spans,
                        );
                    });
                }
            }
            for (s, e) in top_attr_spans {
                add_span(&fe.abs_path, s, e);
            }

            // 2. Walk indexed functions, methods, and class-level (non-method) statements with exact scopes
            for fsym in &fe.symbols {
                let Some(&(top_idx, mem_idx)) = fe.sym_stmt_idx.get(&fsym.id) else {
                    continue;
                };
                let stmt = match mem_idx {
                    None => &suite[top_idx],
                    Some(mi) => match &suite[top_idx] {
                        Stmt::ClassDef(cd) => &cd.body[mi],
                        _ => continue,
                    },
                };
                if !matches!(
                    stmt,
                    Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) | Stmt::ClassDef(_)
                ) {
                    continue;
                }
                let fparent = fsym.parent_id.as_deref();
                let mut local_var_types: HashMap<String, String> = mod_var_types.clone();
                match stmt {
                    Stmt::FunctionDef(fd) => {
                        for a in iter_all_args(&fd.args) {
                            // Remove module-level type if parameter shadows the name without a matching annotation
                            local_var_types.remove(a.arg.as_str());
                            if let Some(ann) = &a.annotation {
                                if let Some(tname) = extract_type_name(ann) {
                                    if let Some(cid) = ws.resolve_type_to_class_id(fe, &tname) {
                                        local_var_types.insert(a.arg.to_string(), cid);
                                    }
                                }
                            }
                        }
                        collect_local_var_types_in_stmts(ws, fe, &fd.body, &mut local_var_types);
                    }
                    Stmt::AsyncFunctionDef(fd) => {
                        for a in iter_all_args(&fd.args) {
                            local_var_types.remove(a.arg.as_str());
                            if let Some(ann) = &a.annotation {
                                if let Some(tname) = extract_type_name(ann) {
                                    if let Some(cid) = ws.resolve_type_to_class_id(fe, &tname) {
                                        local_var_types.insert(a.arg.to_string(), cid);
                                    }
                                }
                            }
                        }
                        collect_local_var_types_in_stmts(ws, fe, &fd.body, &mut local_var_types);
                    }
                    _ => {}
                }

                let mut attr_spans = Vec::new();
                if let Stmt::ClassDef(cd) = stmt {
                    // Only walk class-level items (not methods, which are walked separately with their own scopes)
                    for item in &cd.body {
                        if !matches!(
                            item,
                            Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) | Stmt::ClassDef(_)
                        ) {
                            visit_stmt_exprs(item, &mut |e| {
                                collect_method_rename_attrs(
                                    ws,
                                    fe,
                                    Some(&fsym.id),
                                    &local_var_types,
                                    &related_classes,
                                    old_name,
                                    e,
                                    &mut attr_spans,
                                );
                            });
                        }
                    }
                } else {
                    visit_stmt_exprs(stmt, &mut |e| {
                        collect_method_rename_attrs(
                            ws,
                            fe,
                            fparent,
                            &local_var_types,
                            &related_classes,
                            old_name,
                            e,
                            &mut attr_spans,
                        );
                    });
                }
                for (s, e) in attr_spans {
                    add_span(&fe.abs_path, s, e);
                }
            }
        }
    } else {
        // Top-level symbol rename
        let ns = sym.name_start;
        add_span(&def_fe.abs_path, ns, ns + old_name_u16_len);

        for (s, e) in collect_unshadowed_name_spans(def_fe, def_suite, old_name) {
            add_span(&def_fe.abs_path, s, e);
        }

        for fe in ws.files.values() {
            if fe.rel_path == def_fe.rel_path {
                continue;
            }
            let Some(suite) = &fe.suite else {
                continue;
            };
            let mut imported_unaliased = false;
            for stmt in suite {
                if let Stmt::ImportFrom(imp) = stmt {
                    let level = imp.level.map(|l| l.to_usize()).unwrap_or(0);
                    let base_mod = resolve_relative_module(fe, level, imp.module.as_deref());
                    for alias in &imp.names {
                        if alias.name.as_str() == old_name
                            && ws.resolve_symbol_in_module(&base_mod, old_name, 0).as_deref()
                                == Some(symbol_id)
                        {
                            if let Some((s, e)) = find_import_alias_span_u16(fe, alias) {
                                add_span(&fe.abs_path, s, e);
                            }
                            if alias.asname.is_none() {
                                imported_unaliased = true;
                            }
                        }
                    }
                }
            }
            if imported_unaliased {
                for (s, e) in collect_unshadowed_name_spans(fe, suite, old_name) {
                    add_span(&fe.abs_path, s, e);
                }
            }
            // Check `mod.old_name` attribute accesses
            let mut mod_attr_spans = Vec::new();
            for stmt in suite {
                visit_stmt_exprs(stmt, &mut |e| {
                    collect_mod_attr_renames(ws, fe, symbol_id, old_name, e, &mut mod_attr_spans);
                });
            }
            for (s, e) in mod_attr_spans {
                add_span(&fe.abs_path, s, e);
            }
        }
    }

    let mut total = 0usize;
    let mut file_hashes: HashMap<String, String> = HashMap::new();
    for (abs_p, spans) in edits_by_file.iter_mut() {
        spans.sort_by_key(|a| std::cmp::Reverse(a.start));
        total += spans.len();
        let rel_p = to_posix_rel(&ws.root_dir, &PathBuf::from(abs_p));
        if let Some(fe) = ws.files.get(&rel_p) {
            file_hashes.insert(abs_p.clone(), full_sha(&fe.content));
        }
    }

    RenameResult {
        ok: true,
        error: None,
        total_locations: total,
        edits_by_file: Some(edits_by_file),
        file_hashes: Some(file_hashes),
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_method_rename_attrs(
    ws: &PythonWorkspace,
    fe: &FileEntry,
    fparent: Option<&str>,
    local_var_types: &HashMap<String, String>,
    related_classes: &HashSet<String>,
    old_name: &str,
    expr: &Expr,
    out: &mut Vec<(usize, usize)>,
) {
    if let Expr::Attribute(a) = expr {
        if a.attr.as_str() == old_name {
            let mut matched = false;
            match a.value.as_ref() {
                Expr::Name(vn) => {
                    let vname = vn.id.as_str();
                    let is_self_match = (vname == "self" || vname == "cls")
                        && fparent.map(|p| related_classes.contains(p)).unwrap_or(false);
                    let is_local_match = local_var_types
                        .get(vname)
                        .map(|cid| related_classes.contains(cid))
                        .unwrap_or(false);
                    let is_cls_match = ws
                        .resolve_name_in_file(fe, vname)
                        .map(|cid| related_classes.contains(&cid))
                        .unwrap_or(false);
                    matched = is_self_match || is_local_match || is_cls_match;
                }
                Expr::Call(c) => {
                    // Handle `super().old_name(...)` inside a subclass method
                    if matches!(c.func.as_ref(), Expr::Name(n) if n.id.as_str() == "super")
                        && fparent.map(|p| related_classes.contains(p)).unwrap_or(false)
                    {
                        matched = true;
                    }
                }
                Expr::Attribute(inner) => {
                    if let Expr::Name(vn) = inner.value.as_ref() {
                        if vn.id.as_str() == "self" {
                            if let Some(pcid) = fparent {
                                if let Some(tname) = fe
                                    .class_attrs
                                    .get(pcid)
                                    .and_then(|m| m.get(inner.attr.as_str()))
                                {
                                    if let Some(cid) = ws.resolve_type_to_class_id(fe, tname) {
                                        if related_classes.contains(&cid) {
                                            matched = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
            if matched {
                if let Some(sp) = find_attr_span_u16(fe, a) {
                    out.push(sp);
                }
            }
        }
    }
    visit_expr_children(expr, &mut |ch| {
        collect_method_rename_attrs(ws, fe, fparent, local_var_types, related_classes, old_name, ch, out);
    });
}

fn collect_mod_attr_renames(
    ws: &PythonWorkspace,
    fe: &FileEntry,
    symbol_id: &str,
    old_name: &str,
    expr: &Expr,
    out: &mut Vec<(usize, usize)>,
) {
    if let Expr::Attribute(a) = expr {
        if a.attr.as_str() == old_name {
            if let Expr::Name(vn) = a.value.as_ref() {
                if let Some(imp) = fe.imports.get(vn.id.as_str()) {
                    if imp.is_module
                        && ws.resolve_symbol_in_module(&imp.module_path, old_name, 0).as_deref()
                            == Some(symbol_id)
                    {
                        if let Some(sp) = find_attr_span_u16(fe, a) {
                            out.push(sp);
                        }
                    }
                }
            }
        }
    }
    visit_expr_children(expr, &mut |ch| {
        collect_mod_attr_renames(ws, fe, symbol_id, old_name, ch, out);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::{find_whole_word, PythonWorkspace};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("layers_py_test_{}_{}", tag, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn find_whole_word_does_not_panic_on_multibyte_utf8() {
        let s = "α_helper = α + 1";
        let pos = find_whole_word(s, "α").unwrap();
        assert_eq!(&s[pos..pos + "α".len()], "α");
        assert!(pos > 0);
    }

    #[test]
    fn plan_py_create_after_ignores_tabs_in_earlier_docstrings() {
        let src = "\"\"\"doc with\ttab\"\"\"\n\nclass Foo:\n    def a(self):\n        return 1\n";
        let start = src.find("def a").unwrap();
        let end = src.trim_end().len();
        let res = plan_py_create(
            "foo.py",
            src,
            "after:foo.py::Foo.a",
            true,
            start,
            end,
            4,
            "def b(self):\n    return 2",
        );
        assert!(res.ok);
        let repl = &res.edits[0].replacement;
        assert!(!repl.contains('\t'), "must not emit tabs for space-indented method: {:?}", repl);
        assert!(repl.contains("    def b(self):"));
    }

    #[test]
    fn walrus_in_comprehension_and_type_alias_no_false_py0003() {
        let dir = make_temp_dir("scope_diags");
        let f = dir.join("mod.py");
        fs::write(
            &f,
            "type Box[T] = list[T]\n\ndef run(items: list[int]) -> int:\n    vals = [y for x in items if (y := x + 1) > 0]\n    return y + len(vals)\n",
        )
        .unwrap();
        let ws = PythonWorkspace::new(dir.to_str().unwrap());
        let res = collect_diagnostics(&ws, &[f.to_string_lossy().to_string()]);
        assert!(
            res.diagnostics.is_empty(),
            "Expected 0 diagnostics, got: {:?}",
            res.diagnostics.iter().map(|d| (&d.code, &d.message)).collect::<Vec<_>>()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn call_arity_catches_duplicate_pos_and_kw_and_skips_transforming_decorators() {
        let dir = make_temp_dir("arity");
        let f = dir.join("a.py");
        fs::write(
            &f,
            "def target(a: int, b: int = 0) -> int:\n    return a + b\n\ndef bad() -> int:\n    return target(1, a=2)\n\ndef custom_dec(fn):\n    return fn\n\n@custom_dec\ndef decorated(x: int, y: int) -> int:\n    return x + y\n\ndef call_dec() -> int:\n    return decorated(1)\n",
        )
        .unwrap();
        let ws = PythonWorkspace::new(dir.to_str().unwrap());
        let res = collect_diagnostics(&ws, &[f.to_string_lossy().to_string()]);
        assert!(
            res.diagnostics.iter().any(|d| d.code == "PY0004" && d.message.contains("multiple values")),
            "Expected duplicate pos+kw PY0004, got: {:?}",
            res.diagnostics.iter().map(|d| (&d.code, &d.message)).collect::<Vec<_>>()
        );
        assert!(
            !res.diagnostics.iter().any(|d| d.message.contains("decorated")),
            "Decorated function should not emit false PY0004"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_handles_unicode_ident_and_super_call() {
        let dir = make_temp_dir("rename_unicode");
        let f = dir.join("u.py");
        let src = "def café() -> int:\n    return 1\n\ndef use() -> int:\n    return café()\n\nclass Base:\n    def run(self) -> int:\n        return 1\n\nclass Child(Base):\n    def run(self) -> int:\n        return super().run() + 1\n";
        fs::write(&f, src).unwrap();

        let ws = PythonWorkspace::new(dir.to_str().unwrap());
        // Rename non-ASCII `café` -> `coffee`
        let res = compute_rename(&ws, "u.py::café", "coffee");
        assert!(res.ok);
        let edits = res.edits_by_file.unwrap();
        let file_edits = edits.values().next().unwrap();
        // Verify UTF-16 spans apply cleanly without corrupting `()`
        let smap = SourceMap::new(src);
        let mut updated = src.to_string();
        for pe in file_edits {
            let sb = smap.utf16_to_byte(pe.start, updated.len());
            let eb = smap.utf16_to_byte(pe.end, updated.len());
            updated.replace_range(sb..eb, &pe.replacement);
        }
        assert!(updated.contains("def coffee() -> int:"), "corrupted def:\n{}", updated);
        assert!(updated.contains("return coffee()"), "corrupted call:\n{}", updated);

        // Rename `Base.run` -> `execute` must also rename `super().run()`
        let res2 = compute_rename(&ws, "u.py::Base.run", "execute");
        assert!(res2.ok);
        assert_eq!(res2.total_locations, 3, "Expected Base.run, Child.run, and super().run()");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn single_line_class_inside_create_and_property_setter_diags() {
        // 1. Single-line `class Foo: pass` must preserve `class Foo:` header
        let src = "class Foo: pass\n";
        let res = plan_py_create(
            "foo.py",
            src,
            "inside:foo.py::Foo",
            true,
            0,
            src.trim_end().len(),
            0,
            "def bar(self) -> int:\n    return 1",
        );
        assert!(res.ok, "plan_py_create failed: {:?}", res.error);
        let mut updated = src.to_string();
        let e = &res.edits[0];
        updated.replace_range(e.start..e.end, &e.replacement);
        assert!(updated.starts_with("class Foo:\n"), "header corrupted:\n{}", updated);
        assert!(validate_py_syntax("foo.py", &updated).ok, "invalid Python:\n{}", updated);

        // 2. @x.setter, class-scoped defaults, @property callable, and Unicode word boundary
        assert_eq!(find_whole_word("global café, caf", "caf"), Some("global café, ".len()));

        let dir = make_temp_dir("prop_setter");
        let f = dir.join("c.py");
        fs::write(
            &f,
            "class C:\n    DEFAULT = 1\n    @property\n    def x(self) -> int:\n        return self.DEFAULT\n    @x.setter\n    def x(self, v: int) -> None:\n        pass\n    @property\n    def handler(self):\n        return lambda a, b: a + b\n    def f(self, a: int = DEFAULT) -> int:\n        return self.handler(a, 2)\n",
        )
        .unwrap();
        let ws = PythonWorkspace::new(dir.to_str().unwrap());
        let diags = collect_diagnostics(&ws, &[f.to_string_lossy().to_string()]);
        assert!(
            diags.diagnostics.is_empty(),
            "Expected 0 diagnostics, got: {:?}",
            diags.diagnostics.iter().map(|d| (&d.code, &d.message)).collect::<Vec<_>>()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_respects_lambda_except_and_class_attr_shadowing() {
        let dir = make_temp_dir("shadow_rename");
        let f = dir.join("s.py");
        let src = "item = 1\n\ndef f():\n    g = lambda item: item + 1\n    return g(item)\n\ndef f2():\n    try:\n        return 0\n    except ValueError as item:\n        return item\n\nclass Box:\n    item: int = 0\n";
        fs::write(&f, src).unwrap();
        let ws = PythonWorkspace::new(dir.to_str().unwrap());
        let res = compute_rename(&ws, "s.py::item", "entry");
        assert!(res.ok);
        let edits = res.edits_by_file.unwrap();
        let mut updated = src.to_string();
        for pe in edits.values().next().unwrap() {
            updated.replace_range(pe.start..pe.end, &pe.replacement);
        }
        assert!(updated.contains("entry = 1"));
        assert!(updated.contains("lambda item: item + 1"), "lambda shadowed param corrupted:\n{}", updated);
        assert!(updated.contains("return g(entry)"), "unshadowed ref missed:\n{}", updated);
        assert!(updated.contains("except ValueError as item:\n        return item"), "except binding corrupted:\n{}", updated);
        assert!(updated.contains("class Box:\n    item: int = 0"), "class attr corrupted:\n{}", updated);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_file_evicted_and_untyped_locals_do_not_create_false_edges() {
        let dir = make_temp_dir("del_edges");
        let f = dir.join("e.py");
        fs::write(
            &f,
            "def status() -> str:\n    return 'ok'\n\ndef worker(status: str) -> str:\n    return status\n",
        )
        .unwrap();
        let mut ws = PythonWorkspace::new(dir.to_str().unwrap());
        let (_, edges) = ws.extract_all();
        assert!(
            edges.is_empty(),
            "Parameter `status` must not create false edge to top-level `status()`: {:?}",
            edges
        );

        fs::remove_file(&f).unwrap();
        ws.notify_file_changed(f.to_str().unwrap(), None);
        assert!(!ws.files.contains_key("e.py"), "Deleted .py file was not evicted");

        let _ = fs::remove_dir_all(&dir);
    }
}
