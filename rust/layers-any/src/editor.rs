use crate::lang::{BlockStyle, LangId};
use crate::util::{
    canonicalize_best_effort, detect_indent_step, full_sha, indent_block, is_valid_ident,
    to_posix_rel, SourceMap,
};
use crate::workspace::{
    collect_syntax_errors, find_first_syntax_error, is_import_node, parse_tree, UniversalWorkspace,
};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use tree_sitter::Node;

#[derive(Serialize)]
pub struct SyntaxCheckResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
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

#[allow(dead_code)]
pub fn validate_syntax(abs_path: &str, content: &str) -> SyntaxCheckResult {
    let Some(lang) = LangId::from_path(abs_path) else {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    };
    let Some(tree) = parse_tree(lang, content) else {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    };
    let smap = SourceMap::new(content);
    match find_first_syntax_error(&tree, &smap, content) {
        None => SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        },
        Some((line, message)) => SyntaxCheckResult {
            ok: false,
            line: Some(line),
            message: Some(message),
        },
    }
}

/// Workspace-aware syntax validation: rejects any syntax error in clean files, and for
/// files that already had pre-existing Tree-sitter parse quirks (e.g. C/C++/C# `#if`
/// preprocessor directives or Bash idioms), rejects only if the edit introduces new errors.
pub fn validate_syntax_in_workspace(
    ws: &UniversalWorkspace,
    abs_path: &str,
    content: &str,
) -> SyntaxCheckResult {
    let Some(lang) = LangId::from_path(abs_path) else {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    };
    let Some(new_tree) = parse_tree(lang, content) else {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    };
    if !new_tree.root_node().has_error() {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    }

    let new_smap = SourceMap::new(content);
    let new_errors = collect_syntax_errors(&new_tree, &new_smap, content);
    if new_errors.is_empty() {
        return SyntaxCheckResult {
            ok: true,
            line: None,
            message: None,
        };
    }

    let real = canonicalize_best_effort(&PathBuf::from(abs_path));
    let rel_p = to_posix_rel(&ws.root_dir, &real);
    if let Some(old_fe) = ws.files.get(&rel_p) {
        if old_fe.syntax_error.is_some() {
            if let Some(old_tree) = parse_tree(lang, &old_fe.content) {
                let old_errors = collect_syntax_errors(&old_tree, &old_fe.smap, &old_fe.content);
                if !old_errors.is_empty() {
                    let mut old_counts: HashMap<String, usize> = HashMap::new();
                    for (_, msg) in &old_errors {
                        *old_counts.entry(msg.clone()).or_insert(0) += 1;
                    }
                    let mut novel_error: Option<(usize, String)> = None;
                    for (line, msg) in &new_errors {
                        if let Some(c) = old_counts.get_mut(msg) {
                            if *c > 0 {
                                *c -= 1;
                                continue;
                            }
                        }
                        novel_error = Some((*line, msg.clone()));
                        break;
                    }
                    if novel_error.is_none() {
                        return SyntaxCheckResult {
                            ok: true,
                            line: None,
                            message: None,
                        };
                    }
                    let (line, message) = novel_error.unwrap_or_else(|| new_errors[0].clone());
                    return SyntaxCheckResult {
                        ok: false,
                        line: Some(line),
                        message: Some(message),
                    };
                }
            }
        }
    }

    let (line, message) = new_errors[0].clone();
    SyntaxCheckResult {
        ok: false,
        line: Some(line),
        message: Some(message),
    }
}

fn find_import_insert_byte(lang: LangId, text: &str, smap: &SourceMap) -> (usize, bool) {
    let spec = lang.spec();
    let Some(tree) = parse_tree(lang, text) else {
        return (0, false);
    };
    let root = tree.root_node();
    let mut last_import_end = 0usize;
    let mut last_header_end = 0usize;
    let mut saw_non_header = false;

    let mut cursor = root.walk();
    for ch in root.children(&mut cursor) {
        let k = ch.kind();
        if is_import_node(lang, spec, ch, text) {
            let line = smap.byte_to_line(ch.end_byte().saturating_sub(1));
            last_import_end = smap.line_full_end_byte(line, text.len());
            saw_non_header = true;
        } else if matches!(
            k,
            "file_scoped_namespace_declaration" | "namespace_definition"
        ) {
            // C# file-scoped namespace & PHP braced namespace wrap the rest of the file to EOF.
            // Use only the header line (start_byte), and also inspect children for nested imports.
            let hdr_line = smap.byte_to_line(ch.start_byte());
            last_header_end = smap.line_full_end_byte(hdr_line, text.len());
            let mut inner_cur = ch.walk();
            for ich in ch.children(&mut inner_cur) {
                if is_import_node(lang, spec, ich, text) {
                    let iline = smap.byte_to_line(ich.end_byte().saturating_sub(1));
                    last_import_end = smap.line_full_end_byte(iline, text.len());
                }
            }
        } else if spec.header_kinds.contains(&k)
            || (!saw_non_header
                && lang == LangId::Rust
                && k == "line_comment"
                && text
                    .get(ch.start_byte()..ch.end_byte())
                    .map(|s| s.starts_with("//!"))
                    .unwrap_or(false))
        {
            let line = smap.byte_to_line(ch.end_byte().saturating_sub(1));
            last_header_end = smap.line_full_end_byte(line, text.len());
        } else if !spec.comment_kinds.contains(&k) {
            saw_non_header = true;
        }
    }

    if last_import_end > 0 {
        let needs_nl = !text[..last_import_end].ends_with('\n');
        return (last_import_end, needs_nl);
    }
    if last_header_end > 0 {
        let needs_nl = !text[..last_header_end].ends_with('\n');
        return (last_header_end, needs_nl);
    }

    // Skip shebang line if present
    if text.starts_with("#!") {
        let end_b = smap.line_full_end_byte(1, text.len());
        let needs_nl = end_b > 0 && !text[..end_b].ends_with('\n');
        return (end_b, needs_nl);
    }
    (0, false)
}

pub fn plan_import(abs_path: &str, text: &str, statement: &str) -> PlanEditResult {
    let stmt = statement.trim();
    if stmt.is_empty() {
        return PlanEditResult {
            ok: false,
            error: Some("import statement is empty".to_string()),
            edits: Vec::new(),
        };
    }
    if text.lines().any(|l| l.trim() == stmt) {
        return PlanEditResult {
            ok: true,
            error: None,
            edits: Vec::new(),
        };
    }

    let smap = SourceMap::new(text);
    let (insert_b, needs_nl) = match LangId::from_path(abs_path) {
        Some(lang) => find_import_insert_byte(lang, text, &smap),
        None => (0, false),
    };
    let u16_off = smap.byte_to_utf16(insert_b, text.len());
    let prefix = if needs_nl { "\n" } else { "" };
    PlanEditResult {
        ok: true,
        error: None,
        edits: vec![PlannedEdit {
            start: u16_off,
            end: u16_off,
            replacement: format!("{}{}\n", prefix, stmt),
        }],
    }
}

#[allow(clippy::too_many_arguments)]
pub fn plan_create(
    abs_path: &str,
    text: &str,
    position: &str,
    has_anchor: bool,
    anchor_start: usize,
    anchor_end: usize,
    _anchor_column: usize,
    code: &str,
) -> PlanEditResult {
    let smap = SourceMap::new(text);
    let clean_code = code.trim_matches(['\r', '\n']);
    let lang_opt = LangId::from_path(abs_path);

    if position == "top" {
        let (insert_b, needs_nl) = match lang_opt {
            Some(lang) => find_import_insert_byte(lang, text, &smap),
            None => (0, false),
        };
        let u16_off = smap.byte_to_utf16(insert_b, text.len());
        let lead = if needs_nl || insert_b > 0 { "\n" } else { "" };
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
        let anchor_start_b = smap.utf16_to_byte(anchor_start, text.len());
        let anchor_end_b = smap.utf16_to_byte(anchor_end, text.len());
        if anchor_start_b > anchor_end_b || anchor_end_b > text.len() {
            return PlanEditResult {
                ok: false,
                error: Some("Invalid anchor range for inside: create".to_string()),
                edits: Vec::new(),
            };
        }
        let block_style = lang_opt
            .map(|l| l.spec().block_style)
            .unwrap_or(BlockStyle::Brace);

        let parent_indent = smap.line_indent_prefix(anchor_start_b, text);
        let step = detect_indent_step(text);
        let child_indent = format!("{}{}", parent_indent, step);
        let indented = indent_block(clean_code, &child_indent);

        let container_slice = text.get(anchor_start_b..anchor_end_b).unwrap_or("");

        let insert_b = match block_style {
            BlockStyle::EndKeyword => {
                // Use Tree-sitter to find the exact closing `end` token of the Ruby/Lua container
                let ts_close = lang_opt
                    .and_then(|l| parse_tree(l, text))
                    .and_then(|tree| {
                        find_container_close_token(
                            tree.root_node(),
                            anchor_start_b,
                            anchor_end_b,
                            "end",
                        )
                    });
                if let Some(end_kw_abs) = ts_close {
                    let end_line = smap.byte_to_line(end_kw_abs);
                    let ls = smap.line_start_byte(end_line, text.len());
                    if text.get(ls..end_kw_abs).map(|s| s.trim().is_empty()).unwrap_or(false) {
                        ls
                    } else {
                        end_kw_abs
                    }
                } else {
                    return PlanEditResult {
                        ok: false,
                        error: Some("Could not find closing `end` for inside: create".to_string()),
                        edits: Vec::new(),
                    };
                }
            }
            BlockStyle::Brace => {
                let ts_close = lang_opt
                    .and_then(|l| parse_tree(l, text))
                    .and_then(|tree| {
                        find_container_close_token(
                            tree.root_node(),
                            anchor_start_b,
                            anchor_end_b,
                            "}",
                        )
                    });
                let close_b = ts_close.or_else(|| container_slice.rfind('}').map(|p| anchor_start_b + p));
                if let Some(cb) = close_b {
                    let line = smap.byte_to_line(cb);
                    let ls = smap.line_start_byte(line, text.len());
                    if text.get(ls..cb).map(|s| s.trim().is_empty()).unwrap_or(false) {
                        ls
                    } else {
                        cb
                    }
                } else {
                    return PlanEditResult {
                        ok: false,
                        error: Some("Could not find closing `}` for inside: create".to_string()),
                        edits: Vec::new(),
                    };
                }
            }
        };

        let u16_off = smap.byte_to_utf16(insert_b, text.len());
        let on_closing_line_inline = insert_b > 0 && !text[..insert_b].ends_with('\n');
        let repl = if on_closing_line_inline {
            format!("\n{}\n{}", indented, parent_indent)
        } else {
            format!("\n{}\n", indented)
        };
        return PlanEditResult {
            ok: true,
            error: None,
            edits: vec![PlannedEdit {
                start: u16_off,
                end: u16_off,
                replacement: repl,
            }],
        };
    }

    PlanEditResult {
        ok: false,
        error: Some(format!("Unsupported create position: {}", position)),
        edits: Vec::new(),
    }
}

fn find_container_close_token(
    root: Node,
    anchor_s: usize,
    anchor_e: usize,
    token_kind: &str,
) -> Option<usize> {
    let mut best_close: Option<usize> = None;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.start_byte() > anchor_e || node.end_byte() < anchor_s {
            continue;
        }
        if node.start_byte() >= anchor_s
            && node.end_byte() <= anchor_e
            && node.kind() == token_kind
        {
            best_close = Some(match best_close {
                Some(prev) => prev.max(node.start_byte()),
                None => node.start_byte(),
            });
        }
        let mut cursor = node.walk();
        for ch in node.children(&mut cursor) {
            if ch.end_byte() >= anchor_s && ch.start_byte() < anchor_e {
                stack.push(ch);
            }
        }
    }
    best_close
}

// --- Diagnostics (Parallel Tree-sitter syntax diagnostics) ---

pub fn collect_diagnostics(ws: &UniversalWorkspace, abs_files: &[String]) -> DiagnosticsResult {
    let per_file: Vec<Option<CompactDiagnostic>> = abs_files
        .par_iter()
        .map(|abs_p| {
            let p = PathBuf::from(abs_p);
            let real = canonicalize_best_effort(&p);
            let rel_p = to_posix_rel(&ws.root_dir, &real);
            let fe = ws.files.get(&rel_p)?;
            let (line, msg) = fe.syntax_error.as_ref()?;
            Some(CompactDiagnostic {
                file: rel_p,
                symbol: None,
                line: *line,
                code: "UNI0001".to_string(),
                message: msg.clone(),
            })
        })
        .collect();

    let mut diags: Vec<CompactDiagnostic> = per_file.into_iter().flatten().collect();
    let truncated = diags.len() > 40;
    diags.truncate(40);
    DiagnosticsResult {
        diagnostics: diags,
        truncated,
    }
}

// --- Scope-Aware AST Multi-File Rename ---

fn file_stem(rel: &str) -> &str {
    rel.rsplit('/')
        .next()
        .unwrap_or(rel)
        .split('.')
        .next()
        .unwrap_or("")
}

fn dir_of(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

pub fn compute_rename(ws: &UniversalWorkspace, symbol_id: &str, new_name: &str) -> RenameResult {
    if !is_valid_ident(new_name) {
        return RenameResult {
            ok: false,
            error: Some(format!("Invalid identifier: {}", new_name)),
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
    let target_lang = def_fe.lang;
    let is_c_fam = matches!(target_lang, LangId::C | LangId::Cpp);
    let def_stem = file_stem(&def_fe.rel_path);
    let def_dir = dir_of(&def_fe.rel_path);

    // If renaming a method/member, gather parent type name + any implementing/subclass type names
    let parent_type_names: HashSet<String> = if let Some(pid) = sym.parent_id.as_deref() {
        let mut names = HashSet::new();
        if let Some(psym) = ws.get_symbol(pid) {
            names.insert(psym.name.clone());
            for impl_id in ws.find_implementations(pid, 50) {
                if let Some(isym) = ws.get_symbol(&impl_id) {
                    names.insert(isym.name.clone());
                }
            }
        }
        names
    } else if sym.kind == "method" {
        // Cross-file Rust impl method `file::Type.method` where `Type` is defined in another file
        let mut names = HashSet::new();
        if let Some((_, rest)) = sym.id.split_once("::") {
            if let Some((type_name, _)) = rest.split_once('.') {
                names.insert(type_name.to_string());
            }
        }
        names
    } else {
        HashSet::new()
    };

    // Scope-aware file selection:
    // - Non-exported symbols are restricted to their defining file.
    // - Exported methods only scan files that reference the parent/implementing type or import the defining module.
    // - Exported top-level symbols only scan files that import the symbol/module (or share directory/package
    //   in languages with implicit package-level visibility) and do NOT define a conflicting top-level symbol.
    let implicit_same_dir_vis = matches!(
        target_lang,
        LangId::Java | LangId::CSharp | LangId::Swift | LangId::Kotlin | LangId::C | LangId::Cpp
    );

    let candidate_files: Vec<&String> = ws
        .files
        .iter()
        .filter(|(rel, fe)| {
            let lang_ok =
                fe.lang == target_lang || (is_c_fam && matches!(fe.lang, LangId::C | LangId::Cpp));
            if !lang_ok || !fe.content.contains(old_name) {
                return false;
            }
            if *rel == &def_fe.rel_path {
                return true;
            }
            if !sym.exported {
                return false;
            }
            // Don't touch files that define their own conflicting top-level symbol with the same name
            if sym.parent_id.is_none() && fe.symbol_by_name.contains_key(old_name) {
                return false;
            }
            let imports_def = fe.import_tokens.contains(old_name)
                || (!def_stem.is_empty() && fe.import_tokens.contains(def_stem));
            if !parent_type_names.is_empty() {
                let refs_parent = parent_type_names
                    .iter()
                    .any(|pn| fe.import_tokens.contains(pn) || fe.content.contains(pn.as_str()));
                return imports_def || refs_parent;
            }
            imports_def || (implicit_same_dir_vis && dir_of(rel) == def_dir)
        })
        .map(|(rel, _)| rel)
        .collect();

    // Parallel scan over cached AST identifier token spans (zero Tree-sitter re-parsing!)
    let per_file: Vec<(String, Vec<PlannedEdit>, String)> = candidate_files
        .par_iter()
        .filter_map(|rel| {
            let fe = ws.files.get(*rel)?;
            let mut spans: Vec<PlannedEdit> = Vec::new();
            let mut seen: HashSet<(usize, usize)> = HashSet::new();
            for &(byte_off, byte_end, _) in &fe.ident_tokens {
                let Some(tok) = fe.content.get(byte_off..byte_end) else {
                    continue;
                };
                if tok == old_name {
                    let s = fe.smap.byte_to_utf16(byte_off, fe.content.len());
                    let e = fe.smap.byte_to_utf16(byte_end, fe.content.len());
                    if seen.insert((s, e)) {
                        spans.push(PlannedEdit {
                            start: s,
                            end: e,
                            replacement: new_name.to_string(),
                        });
                    }
                }
            }
            if spans.is_empty() {
                return None;
            }
            spans.sort_by_key(|a| std::cmp::Reverse(a.start));
            Some((fe.abs_path.clone(), spans, full_sha(&fe.content)))
        })
        .collect();

    let mut edits_by_file: HashMap<String, Vec<PlannedEdit>> = HashMap::new();
    let mut file_hashes: HashMap<String, String> = HashMap::new();
    let mut total = 0usize;
    for (abs_p, spans, hash) in per_file {
        total += spans.len();
        edits_by_file.insert(abs_p.clone(), spans);
        file_hashes.insert(abs_p, hash);
    }

    RenameResult {
        ok: true,
        error: None,
        total_locations: total,
        edits_by_file: Some(edits_by_file),
        file_hashes: Some(file_hashes),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::UniversalWorkspace;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("layers_any_test_{}_{}", tag, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rust_plan_import_respects_inner_attrs_and_doc_comments() {
        let src = "//! Module doc\n#![allow(dead_code)]\n\npub fn foo() {}\n";
        let res = plan_import("src/lib.rs", src, "use std::fmt;");
        assert!(res.ok);
        assert_eq!(res.edits.len(), 1);
        let edit = &res.edits[0];
        let mut updated = src.to_string();
        updated.replace_range(edit.start..edit.end, &edit.replacement);
        let attr_pos = updated.find("#![allow(dead_code)]").unwrap();
        let use_pos = updated.find("use std::fmt;").unwrap();
        assert!(use_pos > attr_pos, "use must be inserted AFTER inner attribute: {}", updated);
    }

    #[test]
    fn ruby_plan_create_inside_ignores_end_substrings() {
        let src = "class Order\n  def send_mail\n    # end of mail\n    \"append\"\n  end\nend\n";
        let res = plan_create(
            "order.rb",
            src,
            "inside:order.rb::Order",
            true,
            0,
            src.trim_end().len(),
            0,
            "def total\n  42\nend",
        );
        assert!(res.ok, "plan_create failed: {:?}", res.error);
        let edit = &res.edits[0];
        let mut updated = src.to_string();
        updated.replace_range(edit.start..edit.end, &edit.replacement);
        let syntax = validate_syntax("order.rb", &updated);
        assert!(syntax.ok, "Invalid Ruby after create inside:\n{}", updated);
        assert!(updated.contains("  def total\n    42\n  end"));
    }

    #[test]
    fn plan_create_after_does_not_turn_spaces_into_tabs() {
        let src = "let tab_str = \"\\t\t\";\n\n    fn first() {}\n";
        let start = src.find("fn first").unwrap();
        let end = src.trim_end().len();
        let res = plan_create(
            "lib.rs",
            src,
            "after:lib.rs::first",
            true,
            start,
            end,
            4,
            "fn second() {}",
        );
        assert!(res.ok);
        let repl = &res.edits[0].replacement;
        assert!(!repl.contains('\t'), "must not insert tabs for space-indented anchor: {:?}", repl);
        assert!(repl.contains("    fn second() {}"));
    }

    #[test]
    fn rust_impl_in_separate_file_and_test_attr_precision() {
        let dir = make_temp_dir("rust_impl");
        fs::create_dir_all(dir.join("src/bin")).unwrap();
        fs::write(
            dir.join("src/types.rs"),
            "pub trait Store { fn get(&self); }\npub struct MemStore;\n",
        )
        .unwrap();
        fs::write(
            dir.join("src/impls.rs"),
            "use crate::types::{MemStore, Store};\nimpl Store for MemStore {\n    fn get(&self) {}\n}\n\n#[cfg(not(test))]\npub fn prod_fn() {}\n\n#[doc = \"latest\"]\npub fn latest_fn() {}\n\n#[tokio::test]\nasync fn async_test_fn() {}\n",
        )
        .unwrap();
        fs::write(dir.join("src/bin/cli.rs"), "pub fn main_cli() {}\n").unwrap();

        let ws = UniversalWorkspace::new(dir.to_str().unwrap(), HashSet::new());

        // src/bin/cli.rs must NOT be ignored!
        assert!(ws.get_symbol("src/bin/cli.rs::main_cli").is_some());

        // Cross-file trait impl must be discovered!
        let impls = ws.find_implementations("src/types.rs::Store", 5);
        assert!(
            impls.contains(&"src/types.rs::MemStore".to_string()),
            "Expected cross-file MemStore impl, got {:?}",
            impls
        );

        // #[cfg(not(test))] and #[doc = "latest"] must NOT be misclassified as tests
        assert_eq!(ws.get_symbol("src/impls.rs::prod_fn").unwrap().kind, "function");
        assert_eq!(ws.get_symbol("src/impls.rs::latest_fn").unwrap().kind, "function");
        assert_eq!(ws.get_symbol("src/impls.rs::async_test_fn").unwrap().kind, "test");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scoped_rename_does_not_corrupt_unrelated_files() {
        let dir = make_temp_dir("scoped_rename");
        fs::write(
            dir.join("a.rs"),
            "fn helper() -> i32 { 1 }\npub fn use_a() -> i32 { helper() }\n",
        )
        .unwrap();
        fs::write(
            dir.join("b.rs"),
            "fn helper() -> i32 { 2 }\npub fn use_b() -> i32 { helper() }\n",
        )
        .unwrap();

        let ws = UniversalWorkspace::new(dir.to_str().unwrap(), HashSet::new());
        let res = compute_rename(&ws, "a.rs::helper", "helper_v2");
        assert!(res.ok);
        let edits = res.edits_by_file.unwrap();
        assert_eq!(edits.len(), 1, "private rename must only touch defining file");
        assert!(edits.keys().next().unwrap().ends_with("a.rs"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_file_is_evicted_and_polyglot_impls_isolated() {
        let dir = make_temp_dir("delete_poly");
        let rs_path = dir.join("store.rs");
        fs::write(&rs_path, "pub trait Store {}\n").unwrap();
        fs::write(
            dir.join("Store.java"),
            "public class JavaStore implements Store {}\n",
        )
        .unwrap();

        let mut ws = UniversalWorkspace::new(dir.to_str().unwrap(), HashSet::new());
        // Rust Store must NOT match Java JavaStore!
        let impls = ws.find_implementations("store.rs::Store", 5);
        assert!(impls.is_empty(), "Polyglot impls leaked across languages: {:?}", impls);

        // Delete file and notify
        fs::remove_file(&rs_path).unwrap();
        ws.notify_file_changed(rs_path.to_str().unwrap(), None);
        assert!(!ws.files.contains_key("store.rs"), "Deleted file was not evicted");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn csharp_file_scoped_namespace_plan_import_and_nested_brace_inside() {
        let cs = "namespace MyApp;\n\nclass Foo {}\n";
        let res = plan_import("App.cs", cs, "using System;");
        assert!(res.ok);
        let mut updated = cs.to_string();
        let e = &res.edits[0];
        updated.replace_range(e.start..e.end, &e.replacement);
        assert!(
            updated.find("using System;").unwrap() < updated.find("class Foo").unwrap(),
            "using must be inserted before class Foo:\n{}",
            updated
        );

        // Adjacent closing braces: `mod outer { struct Inner {}}`
        let rs = "mod outer { struct Inner {}}";
        let inner_s = rs.find("struct Inner").unwrap();
        let inner_e = rs.find("}}").unwrap() + 1; // ends right after Inner's `}`
        let cr = plan_create(
            "lib.rs",
            rs,
            "inside:lib.rs::Inner",
            true,
            inner_s,
            inner_e,
            0,
            "pub x: i32,",
        );
        assert!(cr.ok);
        let mut updated_rs = rs.to_string();
        let ce = &cr.edits[0];
        updated_rs.replace_range(ce.start..ce.end, &ce.replacement);
        assert!(
            updated_rs.find("pub x: i32,").unwrap() < updated_rs.rfind('}').unwrap(),
            "field must be inserted inside Inner, not outside:\n{}",
            updated_rs
        );
        assert!(validate_syntax("lib.rs", &updated_rs).ok, "invalid Rust:\n{}", updated_rs);
    }

    #[test]
    fn swift_and_kotlin_header_classification_ignores_body_keywords() {
        let dir = make_temp_dir("swift_kt");
        fs::write(
            dir.join("App.kt"),
            "class MyService {\n    val note = \"implements interface Foo\"\n}\n",
        )
        .unwrap();
        fs::write(
            dir.join("App.swift"),
            "class MyView {\n    let s = \"a struct helper\"\n}\n",
        )
        .unwrap();

        let ws = UniversalWorkspace::new(dir.to_str().unwrap(), HashSet::new());
        assert_eq!(ws.get_symbol("App.kt::MyService").unwrap().kind, "class");
        assert_eq!(ws.get_symbol("App.swift::MyView").unwrap().kind, "class");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn differential_syntax_validation_allows_clean_edits_and_rejects_new_errors() {
        let dir = make_temp_dir("diff_syntax");
        let orig = "public abstract partial class JToken : IJEnumerable<JToken>\n#if HAVE_ICLONEABLE\n    , ICloneable\n#endif\n{\n    public static bool DeepEquals(int a, int b) {\n        return a == b;\n    }\n}\n";
        let fpath = dir.join("JToken.cs");
        fs::write(&fpath, orig).unwrap();

        let ws = UniversalWorkspace::new(
            dir.to_str().unwrap(),
            [LangId::CSharp].into_iter().collect(),
        );
        let good_edit = orig.replace("return a == b;", "// check\n        return a == b;");
        let ok_res = validate_syntax_in_workspace(&ws, fpath.to_str().unwrap(), &good_edit);
        assert!(ok_res.ok, "Valid edit should pass differential syntax check: {:?}", ok_res.message);

        let bad_edit = orig.replace("return a == b;", "return a == ;;; {{{");
        let bad_res = validate_syntax_in_workspace(&ws, fpath.to_str().unwrap(), &bad_edit);
        assert!(!bad_res.ok, "New syntax error must still be rejected");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn js_commonjs_and_kotlin_nested_class_and_rename() {
        let dir = make_temp_dir("js_kt");
        let js_src = "const router = require('router');\nconst app = module.exports = {};\napp.use = function use(fn) { return fn; };\nRouter.prototype.handle = function handle(req) { return req; };\n";
        fs::write(dir.join("application.js"), js_src).unwrap();

        let kt_src = "class HttpUrl {\n  fun newBuilder(): Builder = Builder()\n  class Builder {\n    fun parse(input: String): Builder = this\n  }\n}\nfun make(u: HttpUrl) = u.newBuilder()\n";
        fs::write(dir.join("HttpUrl.kt"), kt_src).unwrap();

        let ws = UniversalWorkspace::new(
            dir.to_str().unwrap(),
            [LangId::JavaScript, LangId::Kotlin].into_iter().collect(),
        );

        let js_syms = &ws.files["application.js"].symbols;
        assert!(
            js_syms.iter().any(|s| s.name == "app.use" && s.kind == "method"),
            "Expected app.use method, got: {:?}",
            js_syms.iter().map(|s| &s.name).collect::<Vec<_>>()
        );
        assert!(
            js_syms.iter().any(|s| s.name == "Router.handle" && s.kind == "method"),
            "Expected Router.handle method"
        );
        assert!(
            !js_syms.iter().any(|s| s.name == "router"),
            "require() should be treated as import, not symbol"
        );

        let kt_syms = &ws.files["HttpUrl.kt"].symbols;
        assert!(
            kt_syms.iter().any(|s| s.id == "HttpUrl.kt::HttpUrl.Builder.parse"),
            "Expected qualified nested class method ID, got: {:?}",
            kt_syms.iter().map(|s| &s.id).collect::<Vec<_>>()
        );
        let ren = compute_rename(&ws, "HttpUrl.kt::HttpUrl.newBuilder", "toBuilder");
        assert!(ren.ok);
        assert!(
            ren.total_locations >= 2,
            "Expected Kotlin rename to find >=2 locations, got {}",
            ren.total_locations
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
