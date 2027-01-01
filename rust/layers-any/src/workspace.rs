use crate::lang::{BlockStyle, LangId, LangSpec};
use crate::util::{
    canonicalize_best_effort, collapse_ws, is_ignored_dir, safe_slice_prefix, short_sha,
    to_posix_rel, SourceMap, MAX_FILE_BYTES,
};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use tree_sitter::{Node, Parser, Tree};
use walkdir::WalkDir;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSymbol {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub file: String,
    pub start: usize,
    pub end: usize,
    pub name_start: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub column: usize,
    pub sha: String,
    pub signature: String,
    pub code: String,
    pub exported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedEdge {
    pub from_id: String,
    pub to_id: String,
    pub file: String,
    pub line: usize,
    pub is_type_ref: bool,
}

#[derive(Clone, Debug)]
pub struct SymByteRange {
    pub start_byte: usize,
    pub end_byte: usize,
    pub name_start_byte: usize,
    pub name_end_byte: usize,
}

pub struct FileEntry {
    pub rel_path: String,
    pub abs_path: String,
    pub lang: LangId,
    pub is_test: bool,
    pub content: String,
    pub smap: SourceMap,
    pub syntax_error: Option<(usize, String)>,
    pub symbols: Vec<IndexedSymbol>,
    pub sym_ranges: Vec<SymByteRange>,
    pub ident_tokens: Vec<(usize, usize, bool)>, // (start_byte, end_byte, is_type)
    pub symbol_by_id: HashMap<String, usize>,
    pub symbol_by_name: HashMap<String, usize>,
    pub import_lines: Vec<String>,
    pub import_tokens: HashSet<String>,
    pub impl_relations: Vec<(String, String)>, // (base_or_trait_name, impl_sym_id)
    pub pending_impl_relations: Vec<(String, String)>, // (trait_name, type_name) for cross-file Rust impls
}

pub struct UniversalWorkspace {
    pub root_dir: PathBuf,
    pub enabled_langs: HashSet<LangId>,
    pub files: HashMap<String, FileEntry>,
    pub sym_to_file: HashMap<String, (String, usize)>,
    pub exported_by_name: HashMap<String, Vec<String>>, // name -> [sym_id]
    pub all_by_name: HashMap<String, Vec<String>>,      // name -> [sym_id] (all top-level + container)
    pub method_by_short_name: HashMap<String, Vec<String>>, // short method name -> [sym_id] (cross-file method resolution)
    pub resolved_impl_relations: Vec<(LangId, String, String)>, // (lang, base_or_trait_name, impl_sym_id)
}

impl UniversalWorkspace {
    pub fn new(root_dir: &str, enabled_langs: HashSet<LangId>) -> Self {
        let p = PathBuf::from(root_dir);
        let canonical = fs::canonicalize(&p).unwrap_or(p);
        let mut ws = Self {
            root_dir: canonical,
            enabled_langs,
            files: HashMap::new(),
            sym_to_file: HashMap::new(),
            exported_by_name: HashMap::new(),
            all_by_name: HashMap::new(),
            method_by_short_name: HashMap::new(),
            resolved_impl_relations: Vec::new(),
        };
        ws.scan_all_files();
        ws
    }

    pub fn scan_all_files(&mut self) {
        self.files.clear();
        let root = self.root_dir.clone();
        let mut target_files: Vec<(PathBuf, LangId)> = Vec::new();

        let walker = WalkDir::new(&root).into_iter().filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                if is_ignored_dir(&name) {
                    return false;
                }
                if e.path().join(".git").exists() {
                    return false;
                }
            }
            true
        });

        for entry in walker.flatten() {
            if entry.file_type().is_file() {
                let rel = to_posix_rel(&root, entry.path());
                if let Some(lang) = LangId::from_path(&rel) {
                    if self.enabled_langs.is_empty() || self.enabled_langs.contains(&lang) {
                        target_files.push((entry.into_path(), lang));
                    }
                }
            }
        }
        target_files.sort_by(|a, b| a.0.cmp(&b.0));

        // Parallel Tree-sitter parsing & symbol extraction across all CPU cores!
        let parsed: Vec<FileEntry> = target_files
            .par_iter()
            .filter_map(|(abs_p, lang)| {
                let meta = fs::metadata(abs_p).ok()?;
                // Skip giant generated blobs (>2MB)
                if meta.len() > MAX_FILE_BYTES {
                    return None;
                }
                let content = fs::read_to_string(abs_p).ok()?;
                let rel_p = to_posix_rel(&root, abs_p);
                let abs_str = abs_p.to_string_lossy().to_string();
                Some(build_file_entry(rel_p, abs_str, *lang, content))
            })
            .collect();

        for fe in parsed {
            self.files.insert(fe.rel_path.clone(), fe);
        }
        self.rebuild_global_maps();
    }

    pub fn notify_file_changed(&mut self, abs_path: &str, new_content: Option<String>) {
        let p = PathBuf::from(abs_path);
        let real = canonicalize_best_effort(&p);
        if !real.starts_with(&self.root_dir) {
            return;
        }
        let rel_p = to_posix_rel(&self.root_dir, &real);
        let Some(lang) = LangId::from_path(&rel_p) else {
            return;
        };
        if !self.enabled_langs.is_empty() && !self.enabled_langs.contains(&lang) {
            return;
        }
        let content_opt = match new_content {
            Some(c) => Some(c),
            None => fs::read_to_string(&real).ok(),
        };
        match content_opt {
            None => {
                self.files.remove(&rel_p);
            }
            Some(content) => {
                let fe = build_file_entry(
                    rel_p.clone(),
                    real.to_string_lossy().to_string(),
                    lang,
                    content,
                );
                self.files.insert(rel_p, fe);
            }
        }
        self.rebuild_global_maps();
    }

    fn rebuild_global_maps(&mut self) {
        self.sym_to_file.clear();
        self.exported_by_name.clear();
        self.all_by_name.clear();
        self.method_by_short_name.clear();
        self.resolved_impl_relations.clear();

        let mut keys: Vec<String> = self.files.keys().cloned().collect();
        keys.sort();

        for rel_p in &keys {
            let fe = &self.files[rel_p];
            for (idx, sym) in fe.symbols.iter().enumerate() {
                self.sym_to_file
                    .insert(sym.id.clone(), (rel_p.clone(), idx));
                if sym.parent_id.is_none() && sym.kind != "method" {
                    self.all_by_name
                        .entry(sym.name.clone())
                        .or_default()
                        .push(sym.id.clone());
                    if sym.exported && !fe.is_test {
                        self.exported_by_name
                            .entry(sym.name.clone())
                            .or_default()
                            .push(sym.id.clone());
                    }
                } else if sym.kind == "method" && !fe.is_test {
                    let short = sym.name.rsplit('.').next().unwrap_or(&sym.name);
                    if short.len() >= 3 {
                        self.method_by_short_name
                            .entry(short.to_string())
                            .or_default()
                            .push(sym.id.clone());
                    }
                }
            }
        }

        // Resolve same-file and cross-file impl relations (filtering by language before fallback)
        for rel_p in &keys {
            let fe = &self.files[rel_p];
            for (base_name, impl_id) in &fe.impl_relations {
                self.resolved_impl_relations
                    .push((fe.lang, base_name.clone(), impl_id.clone()));
            }
            for (trait_name, type_name) in &fe.pending_impl_relations {
                let find_in = |map: &HashMap<String, Vec<String>>| -> Option<String> {
                    map.get(type_name)?.iter().find_map(|sid| {
                        let (trel, _) = self.sym_to_file.get(sid)?;
                        let tfe = self.files.get(trel)?;
                        if tfe.lang == fe.lang {
                            Some(sid.clone())
                        } else {
                            None
                        }
                    })
                };
                if let Some(sid) =
                    find_in(&self.exported_by_name).or_else(|| find_in(&self.all_by_name))
                {
                    self.resolved_impl_relations
                        .push((fe.lang, trait_name.clone(), sid));
                }
            }
        }
    }

    pub fn get_symbol(&self, sym_id: &str) -> Option<&IndexedSymbol> {
        let (rel, idx) = self.sym_to_file.get(sym_id)?;
        self.files.get(rel)?.symbols.get(*idx)
    }

    pub fn extract_all(&self) -> (HashMap<String, Vec<IndexedSymbol>>, Vec<ExtractedEdge>) {
        let mut syms_by_file: HashMap<String, Vec<IndexedSymbol>> = HashMap::new();
        let rel_files: Vec<String> = self.files.keys().cloned().collect();
        for (rel, fe) in &self.files {
            syms_by_file.insert(rel.clone(), fe.symbols.clone());
        }
        let edges = self.extract_edges_for_files(&rel_files);
        (syms_by_file, edges)
    }

    pub fn extract_symbols_for_files(&self, rel_files: &[String]) -> HashMap<String, Vec<IndexedSymbol>> {
        let mut out = HashMap::new();
        for rel in rel_files {
            let syms = self
                .files
                .get(rel)
                .map(|fe| fe.symbols.clone())
                .unwrap_or_default();
            out.insert(rel.clone(), syms);
        }
        out
    }

    pub fn extract_edges_for_files(&self, rel_files: &[String]) -> Vec<ExtractedEdge> {
        rel_files
            .par_iter()
            .flat_map(|rel| self.extract_edges_single_file(rel))
            .collect()
    }

    fn resolve_target_for_ident(&self, fe: &FileEntry, ident: &str, parent_id: Option<&str>) -> Option<String> {
        // 1. Same-file method on parent container (supports nested containers via parent_id)
        if let Some(pid) = parent_id {
            let base = pid.split('@').next().unwrap_or(pid);
            let candidate_id = format!("{}.{}", base, ident);
            if fe.symbol_by_id.contains_key(&candidate_id) {
                return Some(candidate_id);
            }
        }
        // 2. Same-file top-level symbol
        if let Some(&idx) = fe.symbol_by_name.get(ident) {
            return Some(fe.symbols[idx].id.clone());
        }
        // 3. Imported or unique workspace symbol of the same language (filter by language BEFORE falling back to all_by_name)
        let same_lang: Option<Vec<&String>> = [
            self.exported_by_name.get(ident),
            self.all_by_name.get(ident),
        ]
        .into_iter()
        .flatten()
        .map(|cands| {
            cands
                .iter()
                .filter(|sid| {
                    self.sym_to_file
                        .get(*sid)
                        .and_then(|(rel, _)| self.files.get(rel))
                        .map(|tfe| {
                            tfe.lang == fe.lang || (is_c_family(tfe.lang) && is_c_family(fe.lang))
                        })
                        .unwrap_or(false)
                })
                .collect::<Vec<&String>>()
        })
        .find(|v| !v.is_empty());

        if let Some(same_lang) = same_lang {
            if same_lang.len() == 1 {
                return Some(same_lang[0].clone());
            }
            // Prefer candidate whose file stem appears in fe.import_tokens; only fall back to ident match if unambiguous
            if !fe.import_tokens.is_empty() {
                let mut stem_matches: Vec<&String> = Vec::new();
                let mut ident_matches: Vec<&String> = Vec::new();
                for sid in &same_lang {
                    if let Some((rel, _)) = self.sym_to_file.get(*sid) {
                        let stem = rel
                            .rsplit('/')
                            .next()
                            .unwrap_or(rel)
                            .split('.')
                            .next()
                            .unwrap_or("");
                        if !stem.is_empty() && fe.import_tokens.contains(stem) {
                            stem_matches.push(*sid);
                        } else if fe.import_tokens.contains(ident) {
                            ident_matches.push(*sid);
                        }
                    }
                }
                if stem_matches.len() == 1 {
                    return Some(stem_matches[0].clone());
                }
                if stem_matches.is_empty() && ident_matches.len() == 1 {
                    return Some(ident_matches[0].clone());
                }
            }
            return None;
        }

        // 4. Cross-file method resolution for distinctive method names (e.g. Rust `Stats::add_matched_lines`)
        const GENERIC_METHODS: &[&str] = &[
            "new", "default", "clone", "fmt", "from", "into", "len", "is_empty", "get", "set",
            "push", "pop", "iter", "next", "drop", "cmp", "hash", "as_ref", "deref", "build",
            "run", "write", "read", "flush", "close", "clear", "reset", "start", "stop", "init",
            "add", "sub", "mul", "div", "min", "max", "map", "filter", "collect", "unwrap",
        ];
        if ident.len() >= 4 && !GENERIC_METHODS.contains(&ident) {
            if let Some(mcands) = self.method_by_short_name.get(ident) {
                let same_lang_methods: Vec<&String> = mcands
                    .iter()
                    .filter(|sid| {
                        self.sym_to_file
                            .get(*sid)
                            .and_then(|(rel, _)| self.files.get(rel))
                            .map(|tfe| tfe.lang == fe.lang)
                            .unwrap_or(false)
                    })
                    .collect();
                if same_lang_methods.len() == 1 {
                    return Some(same_lang_methods[0].clone());
                }
                if same_lang_methods.len() > 1 && same_lang_methods.len() <= 6 {
                    // Disambiguate by same directory/crate or imported file stem
                    let cur_dir = fe.rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                    let mut dir_matches: Vec<&String> = Vec::new();
                    let mut import_matches: Vec<&String> = Vec::new();
                    for sid in &same_lang_methods {
                        if let Some((rel, _)) = self.sym_to_file.get(*sid) {
                            let tdir = rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                            if !cur_dir.is_empty() && tdir == cur_dir {
                                dir_matches.push(*sid);
                            }
                            let stem = rel
                                .rsplit('/')
                                .next()
                                .unwrap_or(rel)
                                .split('.')
                                .next()
                                .unwrap_or("");
                            if !stem.is_empty() && fe.import_tokens.contains(stem) {
                                import_matches.push(*sid);
                            }
                        }
                    }
                    if import_matches.len() == 1 {
                        return Some(import_matches[0].clone());
                    }
                    if dir_matches.len() == 1 {
                        return Some(dir_matches[0].clone());
                    }
                }
            }
        }
        None
    }

    fn extract_edges_single_file(&self, rel_p: &str) -> Vec<ExtractedEdge> {
        let Some(fe) = self.files.get(rel_p) else {
            return Vec::new();
        };
        if fe.symbols.is_empty() || fe.ident_tokens.is_empty() {
            return Vec::new();
        }
        let mut edges: Vec<ExtractedEdge> = Vec::new();
        let mut seen: HashSet<(String, String, usize, bool)> = HashSet::new();

        // Build child byte ranges per parent_id so containers don't double-count child method edges
        let mut child_ranges_by_parent: HashMap<&str, Vec<(usize, usize)>> = HashMap::new();
        for (idx, sym) in fe.symbols.iter().enumerate() {
            if let Some(pid) = sym.parent_id.as_deref() {
                let r = &fe.sym_ranges[idx];
                child_ranges_by_parent
                    .entry(pid)
                    .or_default()
                    .push((r.start_byte, r.end_byte));
            }
        }
        for ranges in child_ranges_by_parent.values_mut() {
            ranges.sort_by_key(|&(s, _)| s);
        }

        let tokens = &fe.ident_tokens;

        for (idx, sym) in fe.symbols.iter().enumerate() {
            let range = &fe.sym_ranges[idx];
            let child_ranges = child_ranges_by_parent.get(sym.id.as_str());
            let start_pos = tokens.partition_point(|&(b, _, _)| b < range.start_byte);
            for &(byte_off, byte_end, is_type) in &tokens[start_pos..] {
                if byte_off >= range.end_byte {
                    break;
                }
                if byte_off >= range.name_start_byte && byte_off < range.name_end_byte {
                    continue;
                }
                // Skip tokens inside child symbols to avoid duplicating method edges onto containers
                if let Some(cranges) = child_ranges {
                    let pos = cranges.partition_point(|&(_, ce)| ce <= byte_off);
                    if let Some(&(cs, ce)) = cranges.get(pos) {
                        if byte_off >= cs && byte_off < ce {
                            continue;
                        }
                    }
                }
                let Some(ident) = fe.content.get(byte_off..byte_end) else {
                    continue;
                };
                if ident.len() < 2 {
                    continue;
                }
                if let Some(target_id) =
                    self.resolve_target_for_ident(fe, ident, sym.parent_id.as_deref())
                {
                    if target_id == sym.id {
                        continue;
                    }
                    let line = fe.smap.byte_to_line(byte_off);
                    let target_is_type = is_type
                        || self
                            .get_symbol(&target_id)
                            .map(|s| {
                                matches!(
                                    s.kind.as_str(),
                                    "class" | "struct" | "interface" | "trait" | "enum" | "type"
                                )
                            })
                            .unwrap_or(false);
                    let key = (sym.id.clone(), target_id.clone(), line, target_is_type);
                    if seen.insert(key) {
                        edges.push(ExtractedEdge {
                            from_id: sym.id.clone(),
                            to_id: target_id,
                            file: fe.rel_path.clone(),
                            line,
                            is_type_ref: target_is_type,
                        });
                    }
                }
            }
        }

        edges
    }

    pub fn extract_enclosing_scope(&self, symbol_id: &str, omit_local_ids: &[String]) -> String {
        let Some(sym) = self.get_symbol(symbol_id) else {
            return String::new();
        };
        let Some(fe) = self.files.get(&sym.file) else {
            return String::new();
        };
        let omit: HashSet<&str> = omit_local_ids.iter().map(|s| s.as_str()).collect();
        let mut blocks: Vec<String> = Vec::new();

        if !fe.import_lines.is_empty() {
            const MAX_SCOPE_IMPORTS: usize = 8;
            const NOISE: &[&str] = &[
                "include", "import", "using", "use", "from", "as", "require", "const", "let",
                "var", "std", "System", "type", "value", "size", "int", "str", "bool", "void",
                "char", "auto", "pub", "crate", "super", "self", "return", "true", "false",
                "null", "static", "extern", "struct", "class", "enum",
            ];
            if fe.import_lines.len() > 6 {
                let code_words: HashSet<String> = extract_words(&sym.code)
                    .into_iter()
                    .filter(|w| w.len() >= 3 && !NOISE.contains(&w.as_str()))
                    .collect();
                let mut filtered: Vec<String> = Vec::new();
                for il in &fe.import_lines {
                    let il_words = extract_words(il);
                    if il_words.iter().any(|w| code_words.contains(w)) {
                        filtered.push(il.clone());
                        if filtered.len() >= MAX_SCOPE_IMPORTS {
                            break;
                        }
                    }
                }
                if !filtered.is_empty() {
                    blocks.push(filtered.join("\n"));
                } else {
                    blocks.push(
                        fe.import_lines[..fe.import_lines.len().min(4)].join("\n"),
                    );
                }
            } else {
                blocks.push(fe.import_lines.join("\n"));
            }
        }

        if let Some(pid) = &sym.parent_id {
            if !omit.contains(pid.as_str()) {
                if let Some(psym) = self.get_symbol(pid) {
                    blocks.push(psym.signature.clone());
                }
            }
        }

        blocks.join("\n\n")
    }

    pub fn find_implementations(&self, symbol_id: &str, limit: usize) -> Vec<String> {
        let Some(target) = self.get_symbol(symbol_id) else {
            return Vec::new();
        };
        let Some(target_fe) = self.files.get(&target.file) else {
            return Vec::new();
        };
        let target_lang = target_fe.lang;
        let target_name = target.name.as_str();
        let mut out = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        seen.insert(symbol_id.to_string());

        for (rel_lang, base_name, impl_id) in &self.resolved_impl_relations {
            let lang_ok =
                *rel_lang == target_lang || (is_c_family(*rel_lang) && is_c_family(target_lang));
            if lang_ok && base_name == target_name && seen.insert(impl_id.clone()) {
                out.push(impl_id.clone());
                if out.len() >= limit {
                    return out;
                }
            }
        }
        out
    }
}

fn is_c_family(l: LangId) -> bool {
    matches!(l, LangId::C | LangId::Cpp)
}

pub fn parse_tree(lang: LangId, content: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser.set_language(&lang.grammar()).ok()?;
    parser.parse(content, None)
}

pub fn collect_syntax_errors(tree: &Tree, smap: &SourceMap, text: &str) -> Vec<(usize, String)> {
    let root = tree.root_node();
    if !root.has_error() {
        return Vec::new();
    }
    let mut errors: Vec<(usize, String)> = Vec::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_missing() {
            let line = smap.byte_to_line(node.start_byte());
            errors.push((line, format!("Missing syntax element: {}", node.kind())));
            continue;
        }
        if node.is_error() {
            let line = smap.byte_to_line(node.start_byte());
            let max_len = node.end_byte().saturating_sub(node.start_byte()).min(40);
            let snippet = safe_slice_prefix(text, node.start_byte(), max_len).trim();
            errors.push((line, format!("Syntax error near `{}`", snippet)));
            continue;
        }
        if node.has_error() {
            let mut cursor = node.walk();
            let children: Vec<Node> = node.children(&mut cursor).collect();
            for ch in children.into_iter().rev() {
                if ch.has_error() || ch.is_error() || ch.is_missing() {
                    stack.push(ch);
                }
            }
        }
    }
    if errors.is_empty() {
        errors.push((1, "Syntax error".to_string()));
    }
    errors
}

pub fn find_first_syntax_error(tree: &Tree, smap: &SourceMap, text: &str) -> Option<(usize, String)> {
    collect_syntax_errors(tree, smap, text).into_iter().next()
}

pub fn build_file_entry(rel_path: String, abs_path: String, lang: LangId, content: String) -> FileEntry {
    let is_test = lang.is_test_file(&rel_path);
    let smap = SourceMap::new(&content);
    let tree = parse_tree(lang, &content);
    let syntax_error = tree
        .as_ref()
        .and_then(|t| find_first_syntax_error(t, &smap, &content));
    let mut fe = FileEntry {
        rel_path,
        abs_path,
        lang,
        is_test,
        content,
        smap,
        syntax_error,
        symbols: Vec::new(),
        sym_ranges: Vec::new(),
        ident_tokens: Vec::new(),
        symbol_by_id: HashMap::new(),
        symbol_by_name: HashMap::new(),
        import_lines: Vec::new(),
        import_tokens: HashSet::new(),
        impl_relations: Vec::new(),
        pending_impl_relations: Vec::new(),
    };

    if let Some(t) = tree {
        let root = t.root_node();
        extract_file_ast(&mut fe, root);
        let spec = fe.lang.spec();
        collect_ident_token_spans(root, spec, &mut fe.ident_tokens);
    }

    fe
}

fn extract_file_ast(fe: &mut FileEntry, root: Node) {
    let spec = fe.lang.spec();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let ctx = WalkCtx {
        parent_id: None,
        parent_name: None,
        in_type_container: false,
        parent_exported: false,
    };
    walk_declarations(fe, spec, root, &ctx, &mut seen_ids);

    // Second pass for Rust: link impl methods/traits when `impl` appeared before `struct`/`enum` in the same file
    if fe.lang == LangId::Rust {
        let mut resolved_pending = Vec::new();
        let pending = std::mem::take(&mut fe.pending_impl_relations);
        for (trait_name, type_name) in pending {
            if let Some(&idx) = fe.symbol_by_name.get(&type_name) {
                fe.impl_relations
                    .push((trait_name, fe.symbols[idx].id.clone()));
            } else {
                resolved_pending.push((trait_name, type_name));
            }
        }
        fe.pending_impl_relations = resolved_pending;

        // Link orphan `file::Type.method` symbols whose parent struct/enum was declared later in the same file
        let prefix = format!("{}::", fe.rel_path);
        for idx in 0..fe.symbols.len() {
            if fe.symbols[idx].parent_id.is_none() && fe.symbols[idx].kind == "method" {
                if let Some(rest) = fe.symbols[idx].id.strip_prefix(&prefix) {
                    if let Some((type_name, _)) = rest.split_once('.') {
                        if let Some(&pidx) = fe.symbol_by_name.get(type_name) {
                            fe.symbols[idx].parent_id = Some(fe.symbols[pidx].id.clone());
                        }
                    }
                }
            }
        }
    }
}

fn node_text<'a>(node: Node, text: &'a str) -> &'a str {
    text.get(node.start_byte()..node.end_byte()).unwrap_or("")
}

pub fn is_import_node(lang: LangId, spec: &LangSpec, node: Node, text: &str) -> bool {
    let k = node.kind();
    if lang == LangId::JavaScript && matches!(k, "lexical_declaration" | "variable_declaration") {
        let t = node_text(node, text);
        return t.contains("require(") && !t.contains("function") && !t.contains("=>");
    }
    if lang == LangId::Ruby && k == "call" {
        let t = node_text(node, text).trim_start();
        return t.starts_with("require ") || t.starts_with("require(") || t.starts_with("require_relative");
    }
    if lang == LangId::Zig && k == "variable_declaration" {
        return node_text(node, text).contains("@import(");
    }
    if lang == LangId::Lua && (k == "variable_declaration" || k == "assignment_statement") {
        return node_text(node, text).contains("require");
    }
    spec.import_kinds.contains(&k)
}

fn extract_words(s: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if i - start >= 2 {
                out.insert(s[start..i].to_string());
            }
        } else {
            i += 1;
        }
    }
    out
}

fn find_leading_start_byte(node: Node, spec: &LangSpec, smap: &SourceMap, text: &str) -> usize {
    let mut start = node.start_byte();
    let mut cur = node;

    // 1. Walk backward over contiguous preceding attributes/decorators
    while let Some(prev) = cur.prev_sibling() {
        if spec.attr_kinds.contains(&prev.kind()) {
            let prev_end_line = smap.byte_to_line(prev.end_byte().saturating_sub(1));
            let cur_start_line = smap.byte_to_line(start);
            if cur_start_line <= prev_end_line + 1 {
                start = prev.start_byte();
                cur = prev;
                continue;
            }
        }
        break;
    }

    // 2. Walk backward over contiguous doc-comments
    while let Some(prev) = cur.prev_sibling() {
        if spec.comment_kinds.contains(&prev.kind()) {
            let prev_end_line = smap.byte_to_line(prev.end_byte().saturating_sub(1));
            let cur_start_line = smap.byte_to_line(start);
            if cur_start_line <= prev_end_line + 1 {
                let ctext = node_text(prev, text).trim();
                // Skip shebangs
                if prev.start_byte() == 0 && ctext.starts_with("#!") {
                    break;
                }
                start = prev.start_byte();
                cur = prev;
                continue;
            }
        }
        break;
    }

    start
}

fn is_rust_test_attr(attr_text: &str) -> bool {
    let trimmed = attr_text.trim();
    let inner = trimmed
        .strip_prefix("#[")
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed)
        .trim();
    // Extract the attribute path before any `(` or `=`
    let path = inner.split(['(', '=']).next().unwrap_or("").trim();
    path == "test"
        || path.ends_with("::test")
        || path == "rstest"
        || path.ends_with("::rstest")
        || path == "wasm_bindgen_test"
        || path.ends_with("::wasm_bindgen_test")
}

fn is_annotation_named(attr_text: &str, expected: &[&str]) -> bool {
    let trimmed = attr_text.trim();
    // Handles Java/Kotlin `@Test`, `@ParameterizedTest(...)` and C# `[Fact]`, `[Test]`, `[Theory]`
    let cleaned = trimmed
        .trim_start_matches(['@', '['])
        .trim_end_matches(']')
        .trim();
    for part in cleaned.split(',') {
        let name = part
            .trim()
            .split(['(', ' '])
            .next()
            .unwrap_or("")
            .rsplit('.')
            .next()
            .unwrap_or("");
        if expected.contains(&name) {
            return true;
        }
    }
    false
}

fn has_test_attr(lang: LangId, node: Node, spec: &LangSpec, text: &str) -> bool {
    let check_text = |s: &str| match lang {
        LangId::Rust => is_rust_test_attr(s),
        LangId::Java | LangId::Kotlin => {
            is_annotation_named(s, &["Test", "ParameterizedTest", "RepeatedTest"])
        }
        LangId::CSharp => is_annotation_named(s, &["Fact", "Test", "Theory", "TestMethod"]),
        _ => false,
    };

    let mut cur = node;
    while let Some(prev) = cur.prev_sibling() {
        if spec.attr_kinds.contains(&prev.kind()) {
            if check_text(node_text(prev, text)) {
                return true;
            }
            cur = prev;
        } else {
            break;
        }
    }
    // Check child modifiers/annotations (Java/C#/Kotlin/Swift)
    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        let k = ch.kind();
        if k == "modifiers" || k == "attribute_list" || spec.attr_kinds.contains(&k) {
            if k == "modifiers" {
                let mut mc = ch.walk();
                for mch in ch.children(&mut mc) {
                    if spec.attr_kinds.contains(&mch.kind()) && check_text(node_text(mch, text)) {
                        return true;
                    }
                }
            } else if check_text(node_text(ch, text)) {
                return true;
            }
        }
    }
    false
}

fn extract_node_name(lang: LangId, node: Node, text: &str) -> Option<(String, usize, usize)> {
    // 1. Direct `name` field
    if let Some(n) = node.child_by_field_name("name") {
        let s = node_text(n, text).trim();
        if !s.is_empty() {
            return Some((s.to_string(), n.start_byte(), n.end_byte()));
        }
    }
    // 2. C / C++ `declarator` (may be nested: pointer_declarator -> function_declarator -> identifier)
    if matches!(lang, LangId::C | LangId::Cpp) {
        if let Some(decl) = node.child_by_field_name("declarator") {
            return extract_c_declarator_name(decl, text);
        }
    }
    // 3. Zig `variable_declaration` / `function_declaration` / `test_declaration`
    if lang == LangId::Zig {
        let mut cursor = node.walk();
        for ch in node.children(&mut cursor) {
            if ch.kind() == "identifier" {
                let s = node_text(ch, text);
                return Some((s.to_string(), ch.start_byte(), ch.end_byte()));
            }
            if node.kind() == "test_declaration" {
                let raw = node_text(ch, text).trim();
                if raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2 {
                    let inner = raw.trim_matches('"');
                    return Some((format!("test_{}", inner.replace(' ', "_")), ch.start_byte(), ch.end_byte()));
                }
            }
        }
    }
    // 4. Swift / Kotlin / Ruby / Lua / Bash fallback: first identifier/type_identifier child
    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        if matches!(
            ch.kind(),
            "identifier"
                | "type_identifier"
                | "simple_identifier"
                | "constant"
                | "name"
                | "word"
                | "dot_index_expression"
                | "method_index_expression"
        ) {
            let s = node_text(ch, text).trim();
            if !s.is_empty() {
                return Some((s.to_string(), ch.start_byte(), ch.end_byte()));
            }
        }
    }
    None
}

fn extract_c_declarator_name(node: Node, text: &str) -> Option<(String, usize, usize)> {
    match node.kind() {
        "identifier" | "field_identifier" | "type_identifier" | "destructor_name" | "operator_name" => {
            let s = node_text(node, text).trim();
            if !s.is_empty() {
                return Some((s.to_string(), node.start_byte(), node.end_byte()));
            }
        }
        "qualified_identifier" => {
            if let Some(n) = node.child_by_field_name("name") {
                return extract_c_declarator_name(n, text);
            }
            let s = node_text(node, text).trim();
            if !s.is_empty() {
                return Some((s.to_string(), node.start_byte(), node.end_byte()));
            }
        }
        _ => {
            if let Some(inner) = node.child_by_field_name("declarator") {
                return extract_c_declarator_name(inner, text);
            }
            let mut cursor = node.walk();
            for ch in node.children(&mut cursor) {
                if let Some(found) = extract_c_declarator_name(ch, text) {
                    return Some(found);
                }
            }
        }
    }
    None
}

fn find_body_start(node: Node) -> Option<usize> {
    node.child_by_field_name("body")
        .or_else(|| {
            let mut cursor = node.walk();
            let found = node.children(&mut cursor).find(|ch| {
                matches!(
                    ch.kind(),
                    "block"
                        | "compound_statement"
                        | "declaration_list"
                        | "class_body"
                        | "interface_body"
                        | "enum_body"
                        | "field_declaration_list"
                        | "statement_block"
                        | "body_statement"
                        | "function_body"
                        | "class_declaration_body"
                        | "enum_class_body"
                        | "protocol_body"
                )
            });
            found
        })
        .map(|b| b.start_byte())
}

fn decl_header_slice<'a>(node: Node, text: &'a str) -> &'a str {
    let start = node.start_byte();
    let end = node.end_byte();
    let body_start = find_body_start(node)
        .or_else(|| {
            // For JS CommonJS assignments (`app.use = function use(fn) { ... }`),
            // stop before the RHS function/class body instead of leaking the body into signature.
            if node.kind() == "expression_statement" {
                let mut cursor = node.walk();
                let assign = node
                    .children(&mut cursor)
                    .find(|ch| ch.kind() == "assignment_expression")?;
                let right = assign.child_by_field_name("right")?;
                return find_body_start(right);
            }
            None
        })
        .unwrap_or(end);

    if body_start > start && body_start <= text.len() {
        text.get(start..body_start).unwrap_or("")
    } else {
        text.get(start..end)
            .and_then(|s| s.lines().next())
            .unwrap_or("")
    }
}

/// Skip leading annotation/attribute tokens (`@Foo(...)`, `[Attr(...)]`) using balanced
/// delimiters and string awareness so verbose annotations never obscure declaration signatures.
fn strip_leading_annotations(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'@' {
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric()
                    || matches!(bytes[i], b'_' | b'.' | b':'))
            {
                i += 1;
            }
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'(' {
                let mut depth = 0i32;
                let mut in_str: Option<u8> = None;
                while i < bytes.len() {
                    let b = bytes[i];
                    if let Some(q) = in_str {
                        if b == b'\\' {
                            i += 2;
                            continue;
                        }
                        if b == q {
                            in_str = None;
                        }
                    } else if b == b'"' || b == b'\'' {
                        in_str = Some(b);
                    } else if b == b'(' {
                        depth += 1;
                    } else if b == b')' {
                        depth -= 1;
                        if depth == 0 {
                            i += 1;
                            break;
                        }
                    }
                    i += 1;
                }
            }
        } else if bytes[i] == b'[' {
            let mut depth = 0i32;
            let mut in_str: Option<u8> = None;
            while i < bytes.len() {
                let b = bytes[i];
                if let Some(q) = in_str {
                    if b == b'\\' {
                        i += 2;
                        continue;
                    }
                    if b == q {
                        in_str = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    in_str = Some(b);
                } else if b == b'[' {
                    depth += 1;
                } else if b == b']' {
                    depth -= 1;
                    if depth == 0 {
                        i += 1;
                        break;
                    }
                }
                i += 1;
            }
        } else {
            break;
        }
    }
    let rest = s[i..].trim_start();
    if rest.is_empty() { s } else { rest }
}

fn extract_signature(node: Node, text: &str, _block_style: BlockStyle) -> String {
    let header = decl_header_slice(node, text);
    let cleaned = header.trim().trim_end_matches('{').trim_end();
    let trimmed = if cleaned.len() > 100
        && (cleaned.starts_with('@') || cleaned.starts_with('['))
    {
        strip_leading_annotations(cleaned)
    } else {
        cleaned
    };
    collapse_ws(trimmed, 160)
}

fn is_exported_decl(lang: LangId, node: Node, text: &str, name: &str, wrapped_export: bool) -> bool {
    if wrapped_export {
        return true;
    }
    let header = decl_header_slice(node, text);
    let trimmed = header.trim_start();
    match lang {
        LangId::Rust | LangId::Zig => trimmed.starts_with("pub ") || trimmed.starts_with("pub("),
        LangId::JavaScript => false,
        LangId::Java | LangId::CSharp | LangId::Php | LangId::Swift | LangId::Kotlin => {
            !trimmed.contains("private ") && !trimmed.contains("fileprivate ")
        }
        LangId::C | LangId::Cpp => {
            !trimmed.starts_with("static ") && !trimmed.contains(" static ")
        }
        LangId::Ruby | LangId::Lua | LangId::Bash => !name.starts_with('_'),
    }
}

fn extract_super_names(lang: LangId, node: Node, text: &str) -> Vec<String> {
    let mut bases = Vec::new();
    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        let k = ch.kind();
        let is_base_clause = matches!(
            k,
            "superclass"
                | "super_interfaces"
                | "class_heritage"
                | "base_class_clause"
                | "base_clause"
                | "base_list"
                | "inheritance_specifier"
                | "delegation_specifiers"
                | "type_inheritance_clause"
                | "class_interface_clause"
        );
        if is_base_clause {
            collect_type_names_simple(ch, text, &mut bases);
        }
        if lang == LangId::Ruby && k == "superclass" {
            collect_type_names_simple(ch, text, &mut bases);
        }
    }
    bases
}

fn collect_type_names_simple(node: Node, text: &str, out: &mut Vec<String>) {
    if matches!(
        node.kind(),
        "type_identifier" | "identifier" | "simple_identifier" | "constant" | "name"
    ) {
        let s = node_text(node, text);
        if !s.is_empty()
            && !matches!(
                s,
                "extends" | "implements" | "public" | "private" | "protected" | "virtual"
            )
        {
            out.push(s.to_string());
        }
        return;
    }
    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        collect_type_names_simple(ch, text, out);
    }
}

struct WalkCtx<'a> {
    parent_id: Option<&'a str>,
    parent_name: Option<&'a str>,
    in_type_container: bool,
    parent_exported: bool,
}

struct SymbolSpec<'a> {
    kind: &'a str,
    name: String,
    name_start_byte: usize,
    name_end_byte: usize,
    exported: bool,
}

fn register_symbol(
    fe: &mut FileEntry,
    spec: &LangSpec,
    node: Node,
    outer_node: Node,
    sym_spec: SymbolSpec<'_>,
    ctx: &WalkCtx<'_>,
    seen_ids: &mut HashSet<String>,
) -> String {
    let start_byte = find_leading_start_byte(outer_node, spec, &fe.smap, &fe.content);
    let mut end_byte = outer_node.end_byte().min(fe.content.len());
    while end_byte > start_byte && matches!(fe.content.as_bytes()[end_byte - 1], b'\n' | b'\r') {
        end_byte -= 1;
    }
    let start_line = fe.smap.byte_to_line(start_byte);
    let end_line = fe
        .smap
        .byte_to_line(end_byte.saturating_sub(1).max(start_byte));
    let start_line_byte = fe.smap.line_start_byte(start_line, fe.content.len());
    let column = start_byte.saturating_sub(start_line_byte);

    let base_id = match ctx.parent_name {
        Some(pn) => format!("{}::{}.{}", fe.rel_path, pn, sym_spec.name),
        None => format!("{}::{}", fe.rel_path, sym_spec.name),
    };
    let sym_id = if seen_ids.insert(base_id.clone()) {
        base_id
    } else {
        let alt = format!("{}@L{}", base_id, start_line);
        seen_ids.insert(alt.clone());
        alt
    };

    let code = fe.content.get(start_byte..end_byte).unwrap_or("").to_string();
    let sha = short_sha(&code);
    let signature = extract_signature(node, &fe.content, spec.block_style);

    let sym = IndexedSymbol {
        id: sym_id.clone(),
        kind: sym_spec.kind.to_string(),
        name: sym_spec.name.clone(),
        file: fe.rel_path.clone(),
        start: fe.smap.byte_to_utf16(start_byte, fe.content.len()),
        end: fe.smap.byte_to_utf16(end_byte, fe.content.len()),
        name_start: fe.smap.byte_to_utf16(sym_spec.name_start_byte, fe.content.len()),
        start_line,
        end_line,
        column,
        sha,
        signature,
        code,
        exported: sym_spec.exported,
        parent_id: ctx.parent_id.map(|s| s.to_string()),
    };

    let idx = fe.symbols.len();
    fe.symbols.push(sym);
    fe.sym_ranges.push(SymByteRange {
        start_byte,
        end_byte,
        name_start_byte: sym_spec.name_start_byte,
        name_end_byte: sym_spec.name_end_byte,
    });
    fe.symbol_by_id.insert(sym_id.clone(), idx);
    if ctx.parent_id.is_none() && ctx.parent_name.is_none() {
        fe.symbol_by_name.entry(sym_spec.name).or_insert(idx);
    }
    sym_id
}

fn walk_declarations(
    fe: &mut FileEntry,
    spec: &LangSpec,
    container: Node,
    ctx: &WalkCtx<'_>,
    seen_ids: &mut HashSet<String>,
) {
    let mut cursor = container.walk();
    let children: Vec<Node> = container.children(&mut cursor).collect();

    for node in children {
        let k = node.kind();

        // Top-level imports (deduplicated)
        if ctx.parent_id.is_none() && is_import_node(fe.lang, spec, node, &fe.content) {
            let line_txt = node_text(node, &fe.content).trim().to_string();
            if !line_txt.is_empty() {
                for w in extract_words(&line_txt) {
                    fe.import_tokens.insert(w);
                }
                if !fe.import_lines.iter().any(|existing| existing == &line_txt) {
                    fe.import_lines.push(line_txt);
                }
            }
            if fe.lang != LangId::Ruby {
                continue;
            }
        }

        // Unwrap wrappers: JS `export_statement`, C++ `template_declaration`
        if k == "export_statement" {
            let mut c2 = node.walk();
            for ch in node.children(&mut c2) {
                if ch.is_named() {
                    handle_decl_node(fe, spec, ch, node, true, ctx, seen_ids);
                }
            }
            continue;
        }
        if k == "template_declaration" {
            let mut c2 = node.walk();
            for ch in node.children(&mut c2) {
                if ch.is_named() && ch.kind() != "template_parameter_list" {
                    handle_decl_node(fe, spec, ch, node, false, ctx, seen_ids);
                }
            }
            continue;
        }

        // Rust `impl [Trait for] Type { ... }`
        if fe.lang == LangId::Rust && k == "impl_item" {
            let type_node = node.child_by_field_name("type");
            let trait_node = node.child_by_field_name("trait");
            let type_name = type_node.map(|n| clean_rust_impl_type(node_text(n, &fe.content)));
            let trait_name = trait_node.map(|n| clean_rust_impl_type(node_text(n, &fe.content)));
            let is_trait_impl = trait_name.is_some();
            let target_parent_id = type_name
                .as_deref()
                .and_then(|tn| fe.symbol_by_name.get(tn).map(|&i| fe.symbols[i].id.clone()));

            if let Some(tr) = trait_name {
                if let Some(tid) = target_parent_id.as_ref() {
                    fe.impl_relations.push((tr, tid.clone()));
                } else if let Some(tn) = type_name.as_ref() {
                    fe.pending_impl_relations.push((tr, tn.clone()));
                }
            }
            if let Some(body) = node.child_by_field_name("body") {
                let impl_ctx = WalkCtx {
                    parent_id: target_parent_id.as_deref(),
                    parent_name: type_name.as_deref(),
                    in_type_container: true,
                    // Trait impl methods cannot have `pub`, so inherit visibility from the trait impl
                    parent_exported: is_trait_impl,
                };
                walk_declarations(fe, spec, body, &impl_ctx, seen_ids);
            }
            continue;
        }

        // Transparent containers (namespaces, class bodies, etc.)
        if matches!(
            k,
            "namespace_definition"
                | "namespace_declaration"
                | "file_scoped_namespace_declaration"
                | "declaration_list"
                | "class_body"
                | "interface_body"
                | "enum_body"
                | "field_declaration_list"
                | "body_statement"
                | "program"
                | "source_file"
                | "translation_unit"
                | "compilation_unit"
                | "chunk"
        ) {
            if let Some(body) = node.child_by_field_name("body") {
                walk_declarations(fe, spec, body, ctx, seen_ids);
            } else {
                walk_declarations(fe, spec, node, ctx, seen_ids);
            }
            continue;
        }

        handle_decl_node(fe, spec, node, node, false, ctx, seen_ids);
    }
}

fn handle_decl_node(
    fe: &mut FileEntry,
    spec: &LangSpec,
    node: Node,
    outer_node: Node,
    wrapped_export: bool,
    ctx: &WalkCtx<'_>,
    seen_ids: &mut HashSet<String>,
) {
    let k = node.kind();

    // Classify declaration kind
    let sym_kind_opt: Option<&str> = match (fe.lang, k) {
        // Functions & methods
        (LangId::Rust, "function_item") => {
            if has_test_attr(fe.lang, outer_node, spec, &fe.content) {
                Some("test")
            } else if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }
        (LangId::Rust, "function_signature_item") => Some("method"),
        (LangId::Rust, "struct_item") => Some("struct"),
        (LangId::Rust, "enum_item") => Some("enum"),
        (LangId::Rust, "trait_item") => Some("trait"),
        (LangId::Rust, "type_item") => Some("type"),
        (LangId::Rust, "const_item" | "static_item") => Some("const"),
        (LangId::Rust, "macro_definition") => Some("macro"),
        (LangId::Rust, "mod_item") if node.child_by_field_name("body").is_some() => Some("module"),

        // JavaScript
        (LangId::JavaScript, "function_declaration" | "generator_function_declaration") => {
            Some("function")
        }
        (LangId::JavaScript, "class_declaration") => Some("class"),
        (LangId::JavaScript, "method_definition") => Some("method"),
        (LangId::JavaScript, "lexical_declaration" | "variable_declaration")
            if ctx.parent_id.is_none() =>
        {
            handle_js_var_decl(fe, spec, node, outer_node, wrapped_export, seen_ids);
            return;
        }
        (LangId::JavaScript, "expression_statement") if ctx.parent_id.is_none() => {
            handle_js_expr_assign(fe, spec, node, seen_ids);
            return;
        }

        // C / C++
        (LangId::C | LangId::Cpp, "function_definition") => {
            if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }
        (LangId::C | LangId::Cpp, "struct_specifier")
            if node.child_by_field_name("body").is_some() =>
        {
            Some("struct")
        }
        (LangId::Cpp, "class_specifier") if node.child_by_field_name("body").is_some() => {
            Some("class")
        }
        (LangId::C | LangId::Cpp, "enum_specifier")
            if node.child_by_field_name("body").is_some() =>
        {
            Some("enum")
        }
        (LangId::C | LangId::Cpp, "type_definition" | "alias_declaration")
            if ctx.parent_id.is_none() =>
        {
            Some("type")
        }

        // Java
        (LangId::Java, "class_declaration" | "record_declaration") => Some("class"),
        (LangId::Java, "interface_declaration" | "annotation_type_declaration") => Some("interface"),
        (LangId::Java, "enum_declaration") => Some("enum"),
        (LangId::Java, "method_declaration" | "constructor_declaration") => {
            if has_test_attr(fe.lang, node, spec, &fe.content) {
                Some("test")
            } else {
                Some("method")
            }
        }

        // C#
        (LangId::CSharp, "class_declaration" | "record_declaration") => Some("class"),
        (LangId::CSharp, "struct_declaration") => Some("struct"),
        (LangId::CSharp, "interface_declaration") => Some("interface"),
        (LangId::CSharp, "enum_declaration") => Some("enum"),
        (LangId::CSharp, "method_declaration" | "constructor_declaration") => {
            if has_test_attr(fe.lang, node, spec, &fe.content) {
                Some("test")
            } else {
                Some("method")
            }
        }

        // Ruby
        (LangId::Ruby, "class") => Some("class"),
        (LangId::Ruby, "module") => Some("module"),
        (LangId::Ruby, "method" | "singleton_method") => {
            if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }

        // PHP
        (LangId::Php, "class_declaration") => Some("class"),
        (LangId::Php, "interface_declaration") => Some("interface"),
        (LangId::Php, "trait_declaration") => Some("trait"),
        (LangId::Php, "enum_declaration") => Some("enum"),
        (LangId::Php, "function_definition") => Some("function"),
        (LangId::Php, "method_declaration") => Some("method"),

        // Swift (inspect header only, never body!)
        (LangId::Swift, "class_declaration") => {
            let hdr = decl_header_slice(node, &fe.content).trim_start();
            if hdr.starts_with("struct ") || hdr.contains(" struct ") {
                Some("struct")
            } else if hdr.starts_with("enum ") || hdr.contains(" enum ") {
                Some("enum")
            } else {
                Some("class")
            }
        }
        (LangId::Swift, "protocol_declaration") => Some("interface"),
        (LangId::Swift, "function_declaration" | "init_declaration") => {
            if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }
        (LangId::Swift, "typealias_declaration") => Some("type"),

        // Kotlin (inspect header only, never body!)
        (LangId::Kotlin, "class_declaration") => {
            let hdr = decl_header_slice(node, &fe.content).trim_start();
            if hdr.starts_with("interface ") || hdr.contains(" interface ") {
                Some("interface")
            } else if hdr.starts_with("enum ") || hdr.contains(" enum ") {
                Some("enum")
            } else {
                Some("class")
            }
        }
        (LangId::Kotlin, "object_declaration") => Some("class"),
        (LangId::Kotlin, "function_declaration") => {
            if has_test_attr(fe.lang, node, spec, &fe.content) {
                Some("test")
            } else if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }
        (LangId::Kotlin, "type_alias") => Some("type"),

        // Zig (inspect header up to `{`, never body!)
        (LangId::Zig, "function_declaration") => {
            if ctx.in_type_container {
                Some("method")
            } else {
                Some("function")
            }
        }
        (LangId::Zig, "test_declaration") => Some("test"),
        (LangId::Zig, "variable_declaration") if ctx.parent_id.is_none() => {
            let raw = node_text(node, &fe.content);
            let hdr = raw.split('{').next().unwrap_or(raw);
            if hdr.contains("= struct") || hdr.contains("= packed struct") || hdr.contains("= extern struct") {
                Some("struct")
            } else if hdr.contains("= enum") {
                Some("enum")
            } else {
                Some("const")
            }
        }

        // Lua
        (LangId::Lua, "function_declaration") => Some("function"),

        // Bash
        (LangId::Bash, "function_definition") => Some("function"),

        _ => None,
    };

    let Some(mut sym_kind) = sym_kind_opt else {
        return;
    };

    let Some((name, name_s, name_e)) = extract_node_name(fe.lang, node, &fe.content) else {
        return;
    };

    // Promote `test_*` functions/methods in test files to `kind = "test"`
    if fe.is_test
        && matches!(sym_kind, "function" | "method")
        && (name.starts_with("test_") || name.starts_with("Test") || name.starts_with("test"))
    {
        sym_kind = "test";
    }

    let exported = is_exported_decl(fe.lang, outer_node, &fe.content, &name, wrapped_export)
        || (ctx.parent_exported
            && ((fe.lang == LangId::JavaScript && sym_kind == "method")
                || (fe.lang == LangId::Rust && sym_kind == "method")));
    let sym_id = register_symbol(
        fe,
        spec,
        node,
        outer_node,
        SymbolSpec {
            kind: sym_kind,
            name: name.clone(),
            name_start_byte: name_s,
            name_end_byte: name_e,
            exported,
        },
        ctx,
        seen_ids,
    );

    // Record inheritance / implementation relations
    if matches!(sym_kind, "class" | "struct" | "interface" | "trait") {
        for base in extract_super_names(fe.lang, node, &fe.content) {
            fe.impl_relations.push((base, sym_id.clone()));
        }
    }

    // Recurse into container bodies
    if matches!(
        sym_kind,
        "class" | "struct" | "interface" | "trait" | "module" | "enum"
    ) {
        let body = node.child_by_field_name("body").or_else(|| {
            let mut cursor = node.walk();
            let found = node.children(&mut cursor).find(|ch| {
                matches!(
                    ch.kind(),
                    "declaration_list"
                        | "class_body"
                        | "interface_body"
                        | "enum_body"
                        | "field_declaration_list"
                        | "body_statement"
                        | "class_declaration_body"
                        | "enum_class_body"
                        | "protocol_body"
                        | "struct_declaration"
                )
            });
            found
        });
        if let Some(b) = body {
            let qualified_parent = match ctx.parent_name {
                Some(pn) => format!("{}.{}", pn, name),
                None => name.clone(),
            };
            let child_ctx = WalkCtx {
                parent_id: Some(&sym_id),
                parent_name: Some(&qualified_parent),
                in_type_container: sym_kind != "module" || fe.lang == LangId::Ruby,
                parent_exported: exported
                    && (fe.lang == LangId::JavaScript || (fe.lang == LangId::Rust && sym_kind == "trait")),
            };
            walk_declarations(fe, spec, b, &child_ctx, seen_ids);
        }
    }
}

fn handle_js_var_decl(
    fe: &mut FileEntry,
    spec: &LangSpec,
    node: Node,
    outer_node: Node,
    wrapped_export: bool,
    seen_ids: &mut HashSet<String>,
) {
    let mut cursor = node.walk();
    let declarators: Vec<Node> = node
        .children(&mut cursor)
        .filter(|ch| ch.kind() == "variable_declarator")
        .collect();
    let multi = declarators.len() > 1;
    let top_ctx = WalkCtx {
        parent_id: None,
        parent_name: None,
        in_type_container: false,
        parent_exported: false,
    };

    for ch in declarators {
        if let Some(name_node) = ch.child_by_field_name("name") {
            if name_node.kind() == "identifier" {
                let name = node_text(name_node, &fe.content).to_string();
                let val_kind = ch
                    .child_by_field_name("value")
                    .map(|v| v.kind())
                    .unwrap_or("");
                let sym_kind = if matches!(val_kind, "arrow_function" | "function_expression") {
                    "function"
                } else {
                    "const"
                };
                let span_node = if multi { ch } else { outer_node };
                register_symbol(
                    fe,
                    spec,
                    if multi { ch } else { node },
                    span_node,
                    SymbolSpec {
                        kind: sym_kind,
                        name,
                        name_start_byte: name_node.start_byte(),
                        name_end_byte: name_node.end_byte(),
                        exported: wrapped_export,
                    },
                    &top_ctx,
                    seen_ids,
                );
            }
        }
    }
}

/// Extract CommonJS / prototype / object-property function assignments:
/// `app.use = function use(fn) { ... }`, `Router.prototype.handle = function() { ... }`,
/// `exports.foo = (...) => { ... }`, `module.exports = function createApp() { ... }`.
fn handle_js_expr_assign(
    fe: &mut FileEntry,
    spec: &LangSpec,
    stmt_node: Node,
    seen_ids: &mut HashSet<String>,
) {
    let mut cursor = stmt_node.walk();
    let Some(assign) = stmt_node
        .children(&mut cursor)
        .find(|ch| ch.kind() == "assignment_expression")
    else {
        return;
    };
    let Some(left) = assign.child_by_field_name("left") else {
        return;
    };
    let Some(right) = assign.child_by_field_name("right") else {
        return;
    };
    let rk = right.kind();
    let is_fn = matches!(rk, "function_expression" | "arrow_function" | "generator_function");
    let is_cls = rk == "class";
    if !is_fn && !is_cls {
        return;
    }

    let lhs_raw = node_text(left, &fe.content).trim();
    if lhs_raw.is_empty() || lhs_raw.contains('\n') || lhs_raw.len() > 80 {
        return;
    }

    let (sym_name, sym_kind, name_start, name_end) =
        if lhs_raw == "module.exports" || lhs_raw == "exports" {
            if let Some(rn) = right.child_by_field_name("name") {
                let n = node_text(rn, &fe.content).trim();
                if !n.is_empty() {
                    (
                        n.to_string(),
                        if is_cls { "class" } else { "function" },
                        rn.start_byte(),
                        rn.end_byte(),
                    )
                } else {
                    (
                        "default".to_string(),
                        if is_cls { "class" } else { "function" },
                        left.start_byte(),
                        left.end_byte(),
                    )
                }
            } else {
                (
                    "default".to_string(),
                    if is_cls { "class" } else { "function" },
                    left.start_byte(),
                    left.end_byte(),
                )
            }
        } else if let Some(rest) = lhs_raw
            .strip_prefix("module.exports.")
            .or_else(|| lhs_raw.strip_prefix("exports."))
        {
            let prop_node = left.child_by_field_name("property").unwrap_or(left);
            (
                rest.to_string(),
                if is_cls { "class" } else { "function" },
                prop_node.start_byte(),
                prop_node.end_byte(),
            )
        } else if left.kind() == "member_expression" {
            let cleaned = lhs_raw.replace(".prototype.", ".");
            let prop_node = left.child_by_field_name("property").unwrap_or(left);
            (
                cleaned,
                if is_cls { "class" } else { "method" },
                prop_node.start_byte(),
                prop_node.end_byte(),
            )
        } else {
            return;
        };

    let top_ctx = WalkCtx {
        parent_id: None,
        parent_name: None,
        in_type_container: false,
        parent_exported: false,
    };
    let sym_id = register_symbol(
        fe,
        spec,
        stmt_node,
        stmt_node,
        SymbolSpec {
            kind: sym_kind,
            name: sym_name.clone(),
            name_start_byte: name_start,
            name_end_byte: name_end,
            exported: true,
        },
        &top_ctx,
        seen_ids,
    );

    if is_cls {
        if let Some(body) = right.child_by_field_name("body") {
            let child_ctx = WalkCtx {
                parent_id: Some(&sym_id),
                parent_name: Some(&sym_name),
                in_type_container: true,
                parent_exported: true,
            };
            walk_declarations(fe, spec, body, &child_ctx, seen_ids);
        }
    }
}

fn clean_rust_impl_type(raw: &str) -> String {
    let mut s = raw.trim();
    loop {
        let before = s;
        s = s.trim_start_matches(['&', '*']).trim_start();
        if let Some(rest) = s.strip_prefix('\'') {
            // Strip lifetime `'a `
            s = rest
                .trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_')
                .trim_start();
        }
        if let Some(rest) = s.strip_prefix("mut ") {
            s = rest.trim_start();
        }
        if let Some(rest) = s.strip_prefix("const ") {
            s = rest.trim_start();
        }
        if s == before {
            break;
        }
    }
    s.split('<')
        .next()
        .unwrap_or(s)
        .rsplit("::")
        .next()
        .unwrap_or(s)
        .trim()
        .to_string()
}

pub fn collect_ident_token_spans(
    node: Node<'_>,
    spec: &LangSpec,
    out: &mut Vec<(usize, usize, bool)>,
) {
    let k = node.kind();
    if spec.comment_kinds.contains(&k) || spec.string_kinds.contains(&k) {
        return;
    }
    if spec.ident_kinds.contains(&k) {
        let s = node.start_byte();
        let e = node.end_byte();
        if e > s {
            let is_type = spec.type_ident_kinds.contains(&k);
            out.push((s, e, is_type));
        }
        return;
    }
    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        collect_ident_token_spans(ch, spec, out);
    }
}
