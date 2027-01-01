use crate::util::{
    canonicalize_best_effort, collapse_ws, is_ignored_dir, is_test_file, safe_slice_prefix,
    short_sha, to_posix_rel, SourceMap, MAX_FILE_BYTES,
};
use rayon::prelude::*;
use rustpython_parser::{
    ast::{self, ArgWithDefault, Arguments, Constant, Expr, ExprContext, Ranged, Stmt},
    Parse,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use walkdir::WalkDir;

const ENUM_BASES: &[&str] = &["Enum", "IntEnum", "StrEnum", "Flag", "IntFlag", "ReprEnum"];
const INTERFACE_BASES: &[&str] = &["Protocol", "ABC", "ABCMeta"];
const TYPE_CALL_NAMES: &[&str] = &[
    "TypeVar",
    "NewType",
    "ParamSpec",
    "TypeVarTuple",
    "TypedDict",
    "NamedTuple",
];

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
pub struct ImportBinding {
    pub is_module: bool,
    pub module_path: String,
    pub orig_name: Option<String>,
}

#[derive(Clone, Debug)]
pub struct FuncParamInfo {
    pub pos_names: Vec<String>,
    pub posonly_count: usize,
    pub min_pos: usize,
    pub kwonly_names: HashSet<String>,
    pub required_kwonly: HashSet<String>,
    pub has_vararg: bool,
    pub has_kwarg: bool,
    pub is_staticmethod: bool,
    pub has_transforming_decorator: bool,
}

pub struct FileEntry {
    pub rel_path: String,
    pub abs_path: String,
    pub module_name: String,
    pub alt_module_names: Vec<String>,
    pub is_pkg_init: bool,
    pub is_test: bool,
    pub content: String,
    pub smap: SourceMap,
    pub suite: Option<Vec<Stmt>>,
    pub parse_err: Option<(usize, String)>,
    pub symbols: Vec<IndexedSymbol>,
    pub symbol_by_id: HashMap<String, usize>,   // sym_id -> index in symbols
    pub symbol_by_name: HashMap<String, usize>, // top-level name -> index in symbols
    pub sym_stmt_idx: HashMap<String, (usize, Option<usize>)>, // sym_id -> (top_idx, Option<member_idx>)
    pub imports: HashMap<String, ImportBinding>,
    pub all_exports: Option<HashSet<String>>,
    pub class_bases: HashMap<String, Vec<String>>,
    pub class_methods: HashMap<String, HashMap<String, String>>,
    pub class_attrs: HashMap<String, HashMap<String, String>>,
    pub func_params: HashMap<String, FuncParamInfo>,
}

pub struct PythonWorkspace {
    pub root_dir: PathBuf,
    pub files: HashMap<String, FileEntry>,
    pub module_to_rel: HashMap<String, String>,
    pub sym_to_file: HashMap<String, (String, usize)>, // sym_id -> (rel_path, idx in fe.symbols)
    pub exported_by_name: HashMap<String, Vec<(String, String)>>, // name -> [(module_name, sym_id)]
}

impl PythonWorkspace {
    pub fn new(root_dir: &str) -> Self {
        let p = PathBuf::from(root_dir);
        let canonical = fs::canonicalize(&p).unwrap_or(p);
        let mut ws = Self {
            root_dir: canonical,
            files: HashMap::new(),
            module_to_rel: HashMap::new(),
            sym_to_file: HashMap::new(),
            exported_by_name: HashMap::new(),
        };
        ws.scan_all_files();
        ws
    }

    pub fn scan_all_files(&mut self) {
        self.files.clear();
        let mut py_paths: Vec<PathBuf> = Vec::new();
        let root = self.root_dir.clone();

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
                if let Some(ext) = entry.path().extension() {
                    if ext == "py" {
                        py_paths.push(entry.into_path());
                    }
                }
            }
        }
        py_paths.sort();

        // Parse & extract symbols in parallel across all CPU cores!
        let parsed: Vec<FileEntry> = py_paths
            .par_iter()
            .filter_map(|abs_p| {
                let meta = fs::metadata(abs_p).ok()?;
                if meta.len() > MAX_FILE_BYTES {
                    return None;
                }
                let content = fs::read_to_string(abs_p).ok()?;
                let rel_p = to_posix_rel(&root, abs_p);
                let abs_str = abs_p.to_string_lossy().to_string();
                Some(build_file_entry(rel_p, abs_str, content))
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
        if !rel_p.ends_with(".py") {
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
                let fe = build_file_entry(rel_p.clone(), real.to_string_lossy().to_string(), content);
                self.files.insert(rel_p, fe);
            }
        }
        self.rebuild_global_maps();
    }

    fn rebuild_global_maps(&mut self) {
        self.module_to_rel.clear();
        self.sym_to_file.clear();
        self.exported_by_name.clear();

        let mut rel_keys: Vec<String> = self.files.keys().cloned().collect();
        rel_keys.sort();

        for rel_p in &rel_keys {
            let fe = &self.files[rel_p];
            if !fe.module_name.is_empty() {
                self.module_to_rel
                    .insert(fe.module_name.clone(), rel_p.clone());
            }
            for alt in &fe.alt_module_names {
                self.module_to_rel
                    .entry(alt.clone())
                    .or_insert_with(|| rel_p.clone());
            }
            for (idx, sym) in fe.symbols.iter().enumerate() {
                self.sym_to_file
                    .insert(sym.id.clone(), (rel_p.clone(), idx));
                if sym.exported
                    && sym.parent_id.is_none()
                    && !fe.is_test
                    && !fe.module_name.is_empty()
                {
                    self.exported_by_name
                        .entry(sym.name.clone())
                        .or_default()
                        .push((fe.module_name.clone(), sym.id.clone()));
                }
            }
        }

        // Resolve imports per file (needs module_to_rel)
        let mod_to_rel = self.module_to_rel.clone();
        // Snapshot exported top-level names per module for star imports
        let mut exports_by_rel: HashMap<String, Vec<String>> = HashMap::new();
        for (rel_p, fe) in &self.files {
            let names: Vec<String> = fe
                .symbols
                .iter()
                .filter(|s| s.exported && s.parent_id.is_none())
                .map(|s| s.name.clone())
                .collect();
            exports_by_rel.insert(rel_p.clone(), names);
        }

        for fe in self.files.values_mut() {
            fe.imports = extract_imports_for_file(fe, &mod_to_rel, &exports_by_rel);
        }
    }

    pub fn get_symbol(&self, sym_id: &str) -> Option<&IndexedSymbol> {
        let (rel, idx) = self.sym_to_file.get(sym_id)?;
        self.files.get(rel)?.symbols.get(*idx)
    }

    pub fn resolve_symbol_in_module(&self, mod_name: &str, sym_name: &str, depth: usize) -> Option<String> {
        if depth > 4 {
            return None;
        }
        let rel = self.module_to_rel.get(mod_name)?;
        let fe = self.files.get(rel)?;
        if let Some(&idx) = fe.symbol_by_name.get(sym_name) {
            return Some(fe.symbols[idx].id.clone());
        }
        if let Some(imp) = fe.imports.get(sym_name) {
            if !imp.is_module {
                let orig = imp.orig_name.as_deref().unwrap_or(sym_name);
                return self.resolve_symbol_in_module(&imp.module_path, orig, depth + 1);
            }
        }
        None
    }

    pub fn resolve_name_in_file(&self, fe: &FileEntry, name: &str) -> Option<String> {
        if let Some(&idx) = fe.symbol_by_name.get(name) {
            return Some(fe.symbols[idx].id.clone());
        }
        if let Some(imp) = fe.imports.get(name) {
            if !imp.is_module {
                let orig = imp.orig_name.as_deref().unwrap_or(name);
                return self.resolve_symbol_in_module(&imp.module_path, orig, 0);
            }
        }
        None
    }

    pub fn resolve_class_method(
        &self,
        class_sym_id: &str,
        method_name: &str,
        visited: &mut HashSet<String>,
    ) -> Option<String> {
        if !visited.insert(class_sym_id.to_string()) {
            return None;
        }
        let sym = self.get_symbol(class_sym_id)?;
        let fe = self.files.get(&sym.file)?;
        if let Some(methods) = fe.class_methods.get(class_sym_id) {
            if let Some(mid) = methods.get(method_name) {
                return Some(mid.clone());
            }
        }
        if let Some(bases) = fe.class_bases.get(class_sym_id) {
            for b in bases {
                if let Some(bid) = self.resolve_name_in_file(fe, b) {
                    if let Some(found) = self.resolve_class_method(&bid, method_name, visited) {
                        return Some(found);
                    }
                }
            }
        }
        None
    }

    pub fn resolve_type_to_class_id(&self, fe: &FileEntry, type_name: &str) -> Option<String> {
        if let Some(tid) = self.resolve_name_in_file(fe, type_name) {
            if let Some(s) = self.get_symbol(&tid) {
                if matches!(s.kind.as_str(), "class" | "interface" | "enum") {
                    return Some(tid);
                }
            }
        }
        if let Some(cands) = self.exported_by_name.get(type_name) {
            let matching: Vec<&String> = cands
                .iter()
                .filter_map(|(_, sid)| {
                    let s = self.get_symbol(sid)?;
                    if matches!(s.kind.as_str(), "class" | "interface" | "enum") {
                        Some(sid)
                    } else {
                        None
                    }
                })
                .collect();
            if matching.len() == 1 {
                return Some(matching[0].clone());
            }
        }
        None
    }

    pub fn resolve_qual_or_name(&self, fe: &FileEntry, qual: Option<&str>, name: &str) -> Option<String> {
        if let Some(q) = qual {
            let imp = fe.imports.get(q)?;
            if imp.is_module {
                return self.resolve_symbol_in_module(&imp.module_path, name, 0);
            }
            return None;
        }
        self.resolve_name_in_file(fe, name)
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

    fn extract_edges_single_file(&self, rel_p: &str) -> Vec<ExtractedEdge> {
        let Some(fe) = self.files.get(rel_p) else {
            return Vec::new();
        };
        let Some(suite) = &fe.suite else {
            return Vec::new();
        };
        let mut edges: Vec<ExtractedEdge> = Vec::new();
        let mut seen: HashSet<(String, String, usize, bool)> = HashSet::new();

        let mut add_edge = |from_id: &str, to_id: String, line: usize, is_type_ref: bool| {
            if to_id.is_empty() || from_id == to_id || !self.sym_to_file.contains_key(&to_id) {
                return;
            }
            let key = (from_id.to_string(), to_id.clone(), line, is_type_ref);
            if seen.insert(key) {
                edges.push(ExtractedEdge {
                    from_id: from_id.to_string(),
                    to_id,
                    file: rel_p.to_string(),
                    line,
                    is_type_ref,
                });
            }
        };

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
            let empty_locals: HashSet<String> = HashSet::new();

            match stmt {
                Stmt::FunctionDef(fd) => {
                    self.process_func_edges(
                        fe,
                        &sym.id,
                        parent_cls_id,
                        &fd.args,
                        fd.returns.as_deref(),
                        &fd.decorator_list,
                        &fd.body,
                        &mut local_var_types,
                        &mut add_edge,
                    );
                }
                Stmt::AsyncFunctionDef(fd) => {
                    self.process_func_edges(
                        fe,
                        &sym.id,
                        parent_cls_id,
                        &fd.args,
                        fd.returns.as_deref(),
                        &fd.decorator_list,
                        &fd.body,
                        &mut local_var_types,
                        &mut add_edge,
                    );
                }
                Stmt::ClassDef(cd) => {
                    for b in &cd.bases {
                        let mut ann_refs = Vec::new();
                        collect_annotation_names(b, &fe.smap, &mut ann_refs);
                        for (rname, rline, qual) in ann_refs {
                            if let Some(tid) = self.resolve_qual_or_name(fe, qual.as_deref(), &rname) {
                                add_edge(&sym.id, tid, rline, true);
                            }
                        }
                    }
                    for d in &cd.decorator_list {
                        self.walk_expr_edges(fe, &sym.id, Some(&sym.id), &local_var_types, &empty_locals, d, &mut add_edge);
                    }
                    for item in &cd.body {
                        if !matches!(
                            item,
                            Stmt::FunctionDef(_) | Stmt::AsyncFunctionDef(_) | Stmt::ClassDef(_)
                        ) {
                            self.walk_stmt_edges(fe, &sym.id, Some(&sym.id), &local_var_types, &empty_locals, item, &mut add_edge);
                        }
                    }
                }
                _ => {
                    self.walk_stmt_edges(fe, &sym.id, parent_cls_id, &local_var_types, &empty_locals, stmt, &mut add_edge);
                }
            }
        }

        edges
    }

    #[allow(clippy::too_many_arguments)]
    fn process_func_edges<F>(
        &self,
        fe: &FileEntry,
        sym_id: &str,
        parent_cls_id: Option<&str>,
        args: &Arguments,
        returns: Option<&Expr>,
        decorators: &[Expr],
        body: &[Stmt],
        local_var_types: &mut HashMap<String, String>,
        add_edge: &mut F,
    ) where
        F: FnMut(&str, String, usize, bool),
    {
        for a in iter_all_args(args) {
            if let Some(ann) = &a.annotation {
                let mut ann_refs = Vec::new();
                collect_annotation_names(ann, &fe.smap, &mut ann_refs);
                for (rname, rline, qual) in ann_refs {
                    if let Some(tid) = self.resolve_qual_or_name(fe, qual.as_deref(), &rname) {
                        add_edge(sym_id, tid, rline, true);
                    }
                }
                if let Some(tname) = extract_type_name(ann) {
                    if let Some(cid) = self.resolve_type_to_class_id(fe, &tname) {
                        local_var_types.insert(a.arg.to_string(), cid);
                    }
                }
            }
        }
        if let Some(ret) = returns {
            let mut ann_refs = Vec::new();
            collect_annotation_names(ret, &fe.smap, &mut ann_refs);
            for (rname, rline, qual) in ann_refs {
                if let Some(tid) = self.resolve_qual_or_name(fe, qual.as_deref(), &rname) {
                    add_edge(sym_id, tid, rline, true);
                }
            }
        }
        let empty_locals: HashSet<String> = HashSet::new();
        for d in decorators {
            self.walk_expr_edges(fe, sym_id, parent_cls_id, local_var_types, &empty_locals, d, add_edge);
        }
        // Track all local parameter & variable names so untyped locals don't create false edges to top-level symbols
        let mut local_bound: HashSet<String> = HashSet::new();
        for a in iter_all_args(args) {
            local_bound.insert(a.arg.to_string());
        }
        collect_local_assigned_names(body, &mut local_bound);
        // Pre-scan local variable assignments for type inference
        collect_local_var_types_in_stmts(self, fe, body, local_var_types);
        for s in body {
            self.walk_stmt_edges(fe, sym_id, parent_cls_id, local_var_types, &local_bound, s, add_edge);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_stmt_edges<F>(
        &self,
        fe: &FileEntry,
        sym_id: &str,
        parent_cls_id: Option<&str>,
        local_var_types: &HashMap<String, String>,
        local_bound: &HashSet<String>,
        stmt: &Stmt,
        add_edge: &mut F,
    ) where
        F: FnMut(&str, String, usize, bool),
    {
        visit_stmt_exprs(stmt, &mut |e| {
            self.walk_expr_edges(fe, sym_id, parent_cls_id, local_var_types, local_bound, e, add_edge);
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_expr_edges<F>(
        &self,
        fe: &FileEntry,
        sym_id: &str,
        parent_cls_id: Option<&str>,
        local_var_types: &HashMap<String, String>,
        local_bound: &HashSet<String>,
        expr: &Expr,
        add_edge: &mut F,
    ) where
        F: FnMut(&str, String, usize, bool),
    {
        match expr {
            Expr::Name(n) => {
                if matches!(n.ctx, ExprContext::Load)
                    && !local_var_types.contains_key(n.id.as_str())
                    && !local_bound.contains(n.id.as_str())
                {
                    if let Some(tid) = self.resolve_name_in_file(fe, n.id.as_str()) {
                        let is_type = self
                            .get_symbol(&tid)
                            .map(|s| matches!(s.kind.as_str(), "class" | "interface" | "enum" | "type"))
                            .unwrap_or(false);
                        let line = fe.smap.byte_to_line(n.range().start().to_usize());
                        add_edge(sym_id, tid, line, is_type);
                    }
                }
            }
            Expr::Attribute(a) => {
                if matches!(a.ctx, ExprContext::Load) {
                    let line = fe.smap.byte_to_line(a.range().start().to_usize());
                    let attr = a.attr.as_str();
                    match a.value.as_ref() {
                        Expr::Name(vn) => {
                            let vname = vn.id.as_str();
                            if vname == "self" || vname == "cls" {
                                if let Some(pcid) = parent_cls_id {
                                    let mut vis = HashSet::new();
                                    if let Some(mid) =
                                        self.resolve_class_method(pcid, attr, &mut vis)
                                    {
                                        add_edge(sym_id, mid, line, false);
                                    }
                                }
                            } else if let Some(cid) = local_var_types.get(vname) {
                                let mut vis = HashSet::new();
                                if let Some(mid) = self.resolve_class_method(cid, attr, &mut vis) {
                                    add_edge(sym_id, mid, line, false);
                                }
                            } else if !local_bound.contains(vname) {
                                if let Some(imp) = fe.imports.get(vname) {
                                    if imp.is_module {
                                        if let Some(tid) =
                                            self.resolve_symbol_in_module(&imp.module_path, attr, 0)
                                        {
                                            let is_type = self
                                                .get_symbol(&tid)
                                                .map(|s| {
                                                    matches!(
                                                        s.kind.as_str(),
                                                        "class" | "interface" | "enum" | "type"
                                                    )
                                                })
                                                .unwrap_or(false);
                                            add_edge(sym_id, tid, line, is_type);
                                        }
                                    }
                                } else if let Some(cid) = self.resolve_name_in_file(fe, vname) {
                                    if self
                                        .get_symbol(&cid)
                                        .map(|s| {
                                            matches!(s.kind.as_str(), "class" | "interface" | "enum")
                                        })
                                        .unwrap_or(false)
                                    {
                                        let mut vis = HashSet::new();
                                        if let Some(mid) =
                                            self.resolve_class_method(&cid, attr, &mut vis)
                                        {
                                            add_edge(sym_id, mid, line, false);
                                        }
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
                                            if let Some(cid) = self.resolve_type_to_class_id(fe, tname) {
                                                let mut vis = HashSet::new();
                                                if let Some(mid) =
                                                    self.resolve_class_method(&cid, attr, &mut vis)
                                                {
                                                    add_edge(sym_id, mid, line, false);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                self.walk_expr_edges(fe, sym_id, parent_cls_id, local_var_types, local_bound, &a.value, add_edge);
                return;
            }
            _ => {}
        }
        visit_expr_children(expr, &mut |child| {
            self.walk_expr_edges(fe, sym_id, parent_cls_id, local_var_types, local_bound, child, add_edge);
        });
    }

    pub fn extract_enclosing_scope(&self, symbol_id: &str, omit_local_ids: &[String]) -> String {
        let Some(sym) = self.get_symbol(symbol_id) else {
            return String::new();
        };
        let Some(fe) = self.files.get(&sym.file) else {
            return String::new();
        };
        let Some(suite) = &fe.suite else {
            return String::new();
        };

        let mut omit_set: HashSet<&str> = omit_local_ids.iter().map(|s| s.as_str()).collect();
        omit_set.insert(symbol_id);

        let mut blocks: Vec<String> = Vec::new();
        let mut import_lines: Vec<String> = Vec::new();
        for stmt in suite {
            if matches!(stmt, Stmt::Import(_) | Stmt::ImportFrom(_)) {
                let s_line = fe.smap.byte_to_line(stmt.range().start().to_usize());
                let e_line = fe.smap.byte_to_line(stmt.range().end().to_usize().saturating_sub(1));
                let s_b = fe.smap.line_start_byte(s_line, fe.content.len());
                let e_b = fe.smap.line_end_byte(e_line, &fe.content);
                import_lines.push(fe.content[s_b..e_b].trim().to_string());
            }
        }
        if !import_lines.is_empty() {
            const MAX_SCOPE_IMPORTS: usize = 8;
            const PY_NOISE: &[&str] = &[
                "from", "import", "as", "self", "cls", "str", "int", "float", "bool", "dict",
                "list", "set", "tuple", "type", "None", "True", "False", "return", "def", "class",
                "annotations", "__future__",
            ];
            if import_lines.len() > 6 {
                let code_tokens: HashSet<String> = extract_ident_tokens(&sym.code)
                    .into_iter()
                    .filter(|tok| !PY_NOISE.contains(&tok.as_str()))
                    .collect();
                let mut filtered: Vec<String> = Vec::new();
                for il in &import_lines {
                    let il_tokens = extract_ident_tokens(il);
                    // Whole-token match (never substring match like `"t"` inside `"import"`)
                    let matched = il_tokens.iter().any(|tok| {
                        !PY_NOISE.contains(&tok.as_str())
                            && (tok.len() >= 2 || il.ends_with(&format!(" as {}", tok)))
                            && code_tokens.contains(tok)
                    });
                    if matched {
                        filtered.push(il.clone());
                        if filtered.len() >= MAX_SCOPE_IMPORTS {
                            break;
                        }
                    }
                }
                if !filtered.is_empty() {
                    import_lines = filtered;
                } else {
                    import_lines.truncate(4);
                }
            }
            blocks.push(import_lines.join("\n"));
        }

        if let Some(parent_id) = &sym.parent_id {
            if let Some(&p_idx) = fe.symbol_by_id.get(parent_id) {
                let parent_sym = &fe.symbols[p_idx];
                if let Some(&(top_idx, None)) = fe.sym_stmt_idx.get(parent_id) {
                    if let Stmt::ClassDef(cd) = &suite[top_idx] {
                        let mut cls_lines = vec![format!("{}:", parent_sym.signature)];
                        let mut attr_count = 0usize;
                        for item in &cd.body {
                            match item {
                                Stmt::AnnAssign(aa) => {
                                    if matches!(aa.target.as_ref(), Expr::Name(_)) && attr_count < 8 {
                                        let r = aa.range();
                                        let slice = fe.content[r.start().to_usize()..r.end().to_usize()].trim();
                                        let compact = if slice.contains('\n') || slice.len() > 100 {
                                            if let Some(eq_pos) = slice.find('=') {
                                                let lhs = slice[..eq_pos].split_whitespace().collect::<Vec<_>>().join(" ");
                                                format!("{} = ...", lhs)
                                            } else {
                                                let first = slice.lines().next().unwrap_or(slice);
                                                format!("{}...", safe_slice_prefix(first, 0, 90))
                                            }
                                        } else {
                                            slice.to_string()
                                        };
                                        cls_lines.push(format!("    {}", compact));
                                        attr_count += 1;
                                    }
                                }
                                Stmt::FunctionDef(fd) if fd.name.as_str() == "__init__" => {
                                    let init_id = fe
                                        .class_methods
                                        .get(parent_id)
                                        .and_then(|m| m.get("__init__"));
                                    if let Some(iid) = init_id {
                                        if !omit_set.contains(iid.as_str()) {
                                            let sig = format_func_sig(&fe.content, fd.range(), &fd.body, false, fd.name.as_str());
                                            cls_lines.push(format!("    {}: ...", sig));
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        blocks.push(cls_lines.join("\n"));
                    }
                }
            }
        }

        blocks.join("\n\n")
    }

    pub fn find_implementations(&self, symbol_id: &str, limit: usize) -> Vec<String> {
        let Some(target_sym) = self.get_symbol(symbol_id) else {
            return Vec::new();
        };
        let Some(target_fe) = self.files.get(&target_sym.file) else {
            return Vec::new();
        };
        let target_name = target_sym.name.as_str();
        let target_methods: HashSet<&str> = target_fe
            .class_methods
            .get(symbol_id)
            .map(|m| m.keys().filter(|k| !k.starts_with('_')).map(|k| k.as_str()).collect())
            .unwrap_or_default();
        let is_protocol = target_fe
            .class_bases
            .get(symbol_id)
            .map(|bs| bs.iter().any(|b| b == "Protocol"))
            .unwrap_or(false);

        let mut impls: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        seen.insert(symbol_id.to_string());

        let mut rel_keys: Vec<&String> = self.files.keys().collect();
        rel_keys.sort();

        for rel in rel_keys {
            let fe = &self.files[rel];
            for (cid, bases) in &fe.class_bases {
                if seen.contains(cid) {
                    continue;
                }
                let nominal = bases.iter().any(|b| {
                    self.resolve_name_in_file(fe, b).as_deref() == Some(symbol_id) || b == target_name
                });
                if nominal {
                    seen.insert(cid.clone());
                    impls.push(cid.clone());
                    if impls.len() >= limit {
                        return impls;
                    }
                    continue;
                }
                if is_protocol && !target_methods.is_empty() {
                    if let Some(cmethods) = fe.class_methods.get(cid) {
                        if target_methods.iter().all(|tm| cmethods.contains_key(*tm)) {
                            seen.insert(cid.clone());
                            impls.push(cid.clone());
                            if impls.len() >= limit {
                                return impls;
                            }
                        }
                    }
                }
            }
        }
        impls
    }
}

// --- Per-File Parsing & Symbol Extraction ---

fn compute_module_names(rel_path: &str) -> (String, Vec<String>, bool) {
    let is_init = rel_path == "__init__.py" || rel_path.ends_with("/__init__.py");
    let path_to_mod = |p: &str| -> String {
        let stripped = if let Some(s) = p.strip_suffix("/__init__.py") {
            s
        } else if p == "__init__.py" {
            return String::new();
        } else if let Some(s) = p.strip_suffix(".py") {
            s
        } else {
            p
        };
        stripped.replace('/', ".")
    };

    let mut names = Vec::new();
    if let Some(after_src) = rel_path.strip_prefix("src/") {
        let s = path_to_mod(after_src);
        let f = path_to_mod(rel_path);
        if !s.is_empty() {
            names.push(s);
        }
        if !f.is_empty() && !names.contains(&f) {
            names.push(f);
        }
    } else {
        let f = path_to_mod(rel_path);
        if !f.is_empty() {
            names.push(f);
        }
    }

    let primary = names.first().cloned().unwrap_or_default();
    let alts = if names.len() > 1 { names[1..].to_vec() } else { Vec::new() };
    (primary, alts, is_init)
}

pub fn build_file_entry(rel_path: String, abs_path: String, content: String) -> FileEntry {
    let (module_name, alt_module_names, is_pkg_init) = compute_module_names(&rel_path);
    let is_test = is_test_file(&rel_path);
    let smap = SourceMap::new(&content);

    let (suite, parse_err) = match ast::Suite::parse(&content, &abs_path) {
        Ok(s) => (Some(s), None),
        Err(e) => {
            let line = smap.byte_to_line(e.offset.to_usize());
            (None, Some((line, e.error.to_string())))
        }
    };

    let mut fe = FileEntry {
        rel_path,
        abs_path,
        module_name,
        alt_module_names,
        is_pkg_init,
        is_test,
        content,
        smap,
        suite,
        parse_err,
        symbols: Vec::new(),
        symbol_by_id: HashMap::new(),
        symbol_by_name: HashMap::new(),
        sym_stmt_idx: HashMap::new(),
        imports: HashMap::new(),
        all_exports: None,
        class_bases: HashMap::new(),
        class_methods: HashMap::new(),
        class_attrs: HashMap::new(),
        func_params: HashMap::new(),
    };

    if fe.suite.is_some() {
        fe.all_exports = extract_all_exports(fe.suite.as_ref().unwrap());
        extract_file_symbols(&mut fe);
    }

    fe
}

fn extract_all_exports(suite: &[Stmt]) -> Option<HashSet<String>> {
    for stmt in suite {
        let (target_name, val) = match stmt {
            Stmt::Assign(a) if a.targets.len() == 1 => match &a.targets[0] {
                Expr::Name(n) => (n.id.as_str(), Some(a.value.as_ref())),
                _ => continue,
            },
            Stmt::AnnAssign(aa) => match aa.target.as_ref() {
                Expr::Name(n) => (n.id.as_str(), aa.value.as_deref()),
                _ => continue,
            },
            _ => continue,
        };
        if target_name == "__all__" {
            if let Some(v) = val {
                let elts = match v {
                    Expr::List(l) => Some(&l.elts),
                    Expr::Tuple(t) => Some(&t.elts),
                    Expr::Set(s) => Some(&s.elts),
                    _ => None,
                };
                if let Some(elts) = elts {
                    let mut names = HashSet::new();
                    for elt in elts {
                        if let Expr::Constant(c) = elt {
                            if let Constant::Str(s) = &c.value {
                                names.insert(s.clone());
                            }
                        }
                    }
                    return Some(names);
                }
            }
        }
    }
    None
}

fn is_exported_name(all_exports: &Option<HashSet<String>>, name: &str) -> bool {
    match all_exports {
        Some(set) => set.contains(name),
        None => !name.starts_with('_'),
    }
}

fn find_contiguous_comment_start_line(smap: &SourceMap, text: &str, first_line: usize, indent_col: usize) -> usize {
    let mut cur = first_line;
    while cur > 1 {
        let prev = smap.line_slice(cur - 1, text);
        let stripped = prev.trim_start_matches([' ', '\t']);
        if !stripped.starts_with('#') {
            break;
        }
        if cur - 1 == 1 && (stripped.starts_with("#!") || stripped.contains("coding:") || stripped.contains("coding=")) {
            break;
        }
        let prev_indent = prev.len() - stripped.len();
        if prev_indent != indent_col {
            break;
        }
        cur -= 1;
    }
    cur
}

fn find_name_byte_offset(smap: &SourceMap, text: &str, stmt_start: usize, name: &str, kw: Option<&str>) -> usize {
    let line = smap.byte_to_line(stmt_start);
    let line_end = smap.line_end_byte(line, text);
    let header = &text[stmt_start.min(line_end)..line_end];
    if let Some(k) = kw {
        if let Some(pos) = find_word_after_kw(header, k, name) {
            return stmt_start + pos;
        }
    }
    if let Some(pos) = find_whole_word(header, name) {
        return stmt_start + pos;
    }
    stmt_start
}

fn find_word_after_kw(s: &str, kw: &str, name: &str) -> Option<usize> {
    let mut search_from = 0;
    while let Some(idx) = s[search_from..].find(kw) {
        let abs = search_from + idx;
        let before_ok = s[..abs].chars().next_back().is_none_or(|c| !is_ident_char(c));
        let after_kw = abs + kw.len();
        let after_ok = s[after_kw..].chars().next().is_some_and(char::is_whitespace);
        if before_ok && after_ok {
            let rest = &s[after_kw..];
            let trimmed_len = rest.len() - rest.trim_start().len();
            let cand_start = after_kw + trimmed_len;
            if s[cand_start..].starts_with(name) {
                let end = cand_start + name.len();
                if s[end..].chars().next().is_none_or(|c| !is_ident_char(c)) {
                    return Some(cand_start);
                }
            }
        }
        search_from = abs + kw.len();
    }
    None
}

pub fn find_whole_word(s: &str, word: &str) -> Option<usize> {
    if word.is_empty() {
        return None;
    }
    let mut search_from = 0;
    while let Some(idx) = s[search_from..].find(word) {
        let abs = search_from + idx;
        let before_ok = s[..abs].chars().next_back().is_none_or(|c| !is_ident_char(c));
        let end = abs + word.len();
        let after_ok = s[end..].chars().next().is_none_or(|c| !is_ident_char(c));
        if before_ok && after_ok {
            return Some(abs);
        }
        // Advance by full UTF-8 character width so `search_from` is always on a char boundary!
        let step = s[abs..].chars().next().map_or(1, char::len_utf8);
        search_from = abs + step;
    }
    None
}

#[inline]
pub fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn format_func_sig(
    text: &str,
    stmt_range: rustpython_parser::text_size::TextRange,
    body: &[Stmt],
    is_async: bool,
    name: &str,
) -> String {
    let start = stmt_range.start().to_usize();
    let limit = body
        .first()
        .map(|s| s.range().start().to_usize())
        .unwrap_or_else(|| stmt_range.end().to_usize());
    if start < limit && limit <= text.len() {
        let header = &text[start..limit];
        if let Some(colon) = header.rfind(':') {
            return collapse_ws(&header[..colon], 160);
        }
    }
    if is_async {
        format!("async def {}(...)", name)
    } else {
        format!("def {}(...)", name)
    }
}

fn format_class_sig(
    text: &str,
    stmt_range: rustpython_parser::text_size::TextRange,
    body: &[Stmt],
    decorators: &[Expr],
    name: &str,
) -> String {
    let has_dc = decorators.iter().any(|d| {
        let target = match d {
            Expr::Call(c) => c.func.as_ref(),
            other => other,
        };
        base_name(target) == "dataclass"
    });
    let start = stmt_range.start().to_usize();
    let limit = body
        .first()
        .map(|s| s.range().start().to_usize())
        .unwrap_or_else(|| stmt_range.end().to_usize());
    let base_sig = if start < limit && limit <= text.len() {
        let header = &text[start..limit];
        if let Some(colon) = header.rfind(':') {
            collapse_ws(&header[..colon], 150)
        } else {
            format!("class {}", name)
        }
    } else {
        format!("class {}", name)
    };
    if has_dc {
        format!("@dataclass {}", base_sig)
    } else {
        base_sig
    }
}

fn extract_func_param_info(args: &Arguments, decorators: &[Expr]) -> FuncParamInfo {
    const SAFE_DECORATORS: &[&str] = &[
        "staticmethod",
        "classmethod",
        "abstractmethod",
        "override",
        "final",
        "lru_cache",
        "cache",
        "dataclass",
        "overload",
    ];
    let mut is_staticmethod = false;
    let mut has_transforming_decorator = false;
    for d in decorators {
        let t = match d {
            Expr::Call(c) => c.func.as_ref(),
            other => other,
        };
        let b = base_name(t);
        if b == "staticmethod" {
            is_staticmethod = true;
        }
        if !b.is_empty() && !SAFE_DECORATORS.contains(&b.as_str()) {
            has_transforming_decorator = true;
        }
    }
    let mut pos_names: Vec<String> = Vec::new();
    let mut num_defaults = 0usize;
    for a in &args.posonlyargs {
        pos_names.push(a.def.arg.to_string());
        if a.default.is_some() {
            num_defaults += 1;
        }
    }
    for a in &args.args {
        pos_names.push(a.def.arg.to_string());
        if a.default.is_some() {
            num_defaults += 1;
        }
    }
    let min_pos = pos_names.len().saturating_sub(num_defaults);
    let mut kwonly_names = HashSet::new();
    let mut required_kwonly = HashSet::new();
    for a in &args.kwonlyargs {
        let n = a.def.arg.to_string();
        if a.default.is_none() {
            required_kwonly.insert(n.clone());
        }
        kwonly_names.insert(n);
    }
    FuncParamInfo {
        pos_names,
        posonly_count: args.posonlyargs.len(),
        min_pos,
        kwonly_names,
        required_kwonly,
        has_vararg: args.vararg.is_some(),
        has_kwarg: args.kwarg.is_some(),
        is_staticmethod,
        has_transforming_decorator,
    }
}

fn extract_file_symbols(fe: &mut FileEntry) {
    let suite = match fe.suite.take() {
        Some(s) => s,
        None => return,
    };
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut unique_id = |base: String, line: usize| -> String {
        if seen_ids.insert(base.clone()) {
            base
        } else {
            let alt = format!("{}@L{}", base, line);
            seen_ids.insert(alt.clone());
            alt
        }
    };

    for (top_idx, stmt) in suite.iter().enumerate() {
        match stmt {
            Stmt::FunctionDef(fd) => {
                let name = fd.name.as_str();
                let kind = if fe.is_test && name.starts_with("test_") {
                    "test"
                } else {
                    "function"
                };
                let line = fe.smap.byte_to_line(fd.range().start().to_usize());
                let sym_id = unique_id(format!("{}::{}", fe.rel_path, name), line);
                let sig = format_func_sig(&fe.content, fd.range(), &fd.body, false, name);
                let exported = is_exported_name(&fe.all_exports, name);
                let sym = make_symbol(
                    fe,
                    sym_id.clone(),
                    kind,
                    name,
                    fd.range(),
                    &fd.decorator_list,
                    sig,
                    exported,
                    None,
                    Some("def"),
                );
                let idx = fe.symbols.len();
                fe.symbols.push(sym);
                fe.symbol_by_id.insert(sym_id.clone(), idx);
                fe.symbol_by_name.insert(name.to_string(), idx);
                fe.sym_stmt_idx.insert(sym_id.clone(), (top_idx, None));
                fe.func_params
                    .insert(sym_id, extract_func_param_info(&fd.args, &fd.decorator_list));
            }
            Stmt::AsyncFunctionDef(fd) => {
                let name = fd.name.as_str();
                let kind = if fe.is_test && name.starts_with("test_") {
                    "test"
                } else {
                    "function"
                };
                let line = fe.smap.byte_to_line(fd.range().start().to_usize());
                let sym_id = unique_id(format!("{}::{}", fe.rel_path, name), line);
                let sig = format_func_sig(&fe.content, fd.range(), &fd.body, true, name);
                let exported = is_exported_name(&fe.all_exports, name);
                let sym = make_symbol(
                    fe,
                    sym_id.clone(),
                    kind,
                    name,
                    fd.range(),
                    &fd.decorator_list,
                    sig,
                    exported,
                    None,
                    Some("def"),
                );
                let idx = fe.symbols.len();
                fe.symbols.push(sym);
                fe.symbol_by_id.insert(sym_id.clone(), idx);
                fe.symbol_by_name.insert(name.to_string(), idx);
                fe.sym_stmt_idx.insert(sym_id.clone(), (top_idx, None));
                fe.func_params
                    .insert(sym_id, extract_func_param_info(&fd.args, &fd.decorator_list));
            }
            Stmt::ClassDef(cd) => {
                let cname = cd.name.as_str();
                let bases: Vec<String> = cd
                    .bases
                    .iter()
                    .map(base_name)
                    .filter(|s| !s.is_empty())
                    .collect();
                let ckind = if bases.iter().any(|b| ENUM_BASES.contains(&b.as_str())) {
                    "enum"
                } else if bases.iter().any(|b| INTERFACE_BASES.contains(&b.as_str())) {
                    "interface"
                } else {
                    "class"
                };
                let line = fe.smap.byte_to_line(cd.range().start().to_usize());
                let cls_id = unique_id(format!("{}::{}", fe.rel_path, cname), line);
                let sig = format_class_sig(&fe.content, cd.range(), &cd.body, &cd.decorator_list, cname);
                let cls_exported = is_exported_name(&fe.all_exports, cname);
                let sym = make_symbol(
                    fe,
                    cls_id.clone(),
                    ckind,
                    cname,
                    cd.range(),
                    &cd.decorator_list,
                    sig,
                    cls_exported,
                    None,
                    Some("class"),
                );
                let idx = fe.symbols.len();
                fe.symbols.push(sym);
                fe.symbol_by_id.insert(cls_id.clone(), idx);
                fe.symbol_by_name.insert(cname.to_string(), idx);
                fe.sym_stmt_idx.insert(cls_id.clone(), (top_idx, None));
                fe.class_bases.insert(cls_id.clone(), bases);

                let mut methods_map: HashMap<String, String> = HashMap::new();
                let mut attrs_map: HashMap<String, String> = HashMap::new();

                for (mem_idx, item) in cd.body.iter().enumerate() {
                    match item {
                        Stmt::FunctionDef(m) => {
                            let mname = m.name.as_str();
                            let mkind = if fe.is_test && mname.starts_with("test_") {
                                "test"
                            } else {
                                "method"
                            };
                            let mline = fe.smap.byte_to_line(m.range().start().to_usize());
                            let m_id = unique_id(format!("{}::{}.{}", fe.rel_path, cname, mname), mline);
                            let msig = format_func_sig(&fe.content, m.range(), &m.body, false, mname);
                            let msym = make_symbol(
                                fe,
                                m_id.clone(),
                                mkind,
                                mname,
                                m.range(),
                                &m.decorator_list,
                                msig,
                                cls_exported && !mname.starts_with('_'),
                                Some(cls_id.clone()),
                                Some("def"),
                            );
                            let midx = fe.symbols.len();
                            fe.symbols.push(msym);
                            fe.symbol_by_id.insert(m_id.clone(), midx);
                            fe.sym_stmt_idx.insert(m_id.clone(), (top_idx, Some(mem_idx)));
                            fe.func_params
                                .insert(m_id.clone(), extract_func_param_info(&m.args, &m.decorator_list));
                            methods_map.insert(mname.to_string(), m_id);

                            if mname == "__init__" {
                                extract_init_self_attrs(&m.args, &m.body, &mut attrs_map);
                            }
                        }
                        Stmt::AsyncFunctionDef(m) => {
                            let mname = m.name.as_str();
                            let mkind = if fe.is_test && mname.starts_with("test_") {
                                "test"
                            } else {
                                "method"
                            };
                            let mline = fe.smap.byte_to_line(m.range().start().to_usize());
                            let m_id = unique_id(format!("{}::{}.{}", fe.rel_path, cname, mname), mline);
                            let msig = format_func_sig(&fe.content, m.range(), &m.body, true, mname);
                            let msym = make_symbol(
                                fe,
                                m_id.clone(),
                                mkind,
                                mname,
                                m.range(),
                                &m.decorator_list,
                                msig,
                                cls_exported && !mname.starts_with('_'),
                                Some(cls_id.clone()),
                                Some("def"),
                            );
                            let midx = fe.symbols.len();
                            fe.symbols.push(msym);
                            fe.symbol_by_id.insert(m_id.clone(), midx);
                            fe.sym_stmt_idx.insert(m_id.clone(), (top_idx, Some(mem_idx)));
                            fe.func_params
                                .insert(m_id.clone(), extract_func_param_info(&m.args, &m.decorator_list));
                            methods_map.insert(mname.to_string(), m_id);
                        }
                        Stmt::AnnAssign(aa) => {
                            if let Expr::Name(n) = aa.target.as_ref() {
                                if let Some(tname) = extract_type_name(&aa.annotation) {
                                    attrs_map.insert(n.id.to_string(), tname);
                                }
                            }
                        }
                        Stmt::ClassDef(nc) => {
                            let nname = nc.name.as_str();
                            let nline = fe.smap.byte_to_line(nc.range().start().to_usize());
                            let n_id = unique_id(format!("{}::{}.{}", fe.rel_path, cname, nname), nline);
                            let nsig = format_class_sig(&fe.content, nc.range(), &nc.body, &nc.decorator_list, nname);
                            let nsym = make_symbol(
                                fe,
                                n_id.clone(),
                                "class",
                                nname,
                                nc.range(),
                                &nc.decorator_list,
                                nsig,
                                cls_exported && !nname.starts_with('_'),
                                Some(cls_id.clone()),
                                Some("class"),
                            );
                            let nidx = fe.symbols.len();
                            fe.symbols.push(nsym);
                            fe.symbol_by_id.insert(n_id.clone(), nidx);
                            fe.sym_stmt_idx.insert(n_id, (top_idx, Some(mem_idx)));
                        }
                        _ => {}
                    }
                }
                fe.class_methods.insert(cls_id.clone(), methods_map);
                fe.class_attrs.insert(cls_id, attrs_map);
            }
            Stmt::TypeAlias(ta) => {
                if let Expr::Name(n) = ta.name.as_ref() {
                    let tname = n.id.as_str();
                    let line = fe.smap.byte_to_line(ta.range().start().to_usize());
                    let sym_id = unique_id(format!("{}::{}", fe.rel_path, tname), line);
                    let r = ta.range();
                    let s_b = r.start().to_usize().min(fe.content.len());
                    let e_b = r.end().to_usize().min(fe.content.len());
                    let sig = collapse_ws(fe.content.get(s_b..e_b).unwrap_or(""), 120);
                    let exported = is_exported_name(&fe.all_exports, tname);
                    let sym = make_symbol(
                        fe,
                        sym_id.clone(),
                        "type",
                        tname,
                        r,
                        &[],
                        sig,
                        exported,
                        None,
                        Some("type"),
                    );
                    let idx = fe.symbols.len();
                    fe.symbols.push(sym);
                    fe.symbol_by_id.insert(sym_id.clone(), idx);
                    fe.symbol_by_name.insert(tname.to_string(), idx);
                    fe.sym_stmt_idx.insert(sym_id, (top_idx, None));
                }
            }
            Stmt::AnnAssign(aa) => {
                if let Expr::Name(n) = aa.target.as_ref() {
                    let vname = n.id.as_str();
                    let ann_r = aa.annotation.range();
                    let ann_s = fe
                        .content
                        .get(ann_r.start().to_usize().min(fe.content.len())..ann_r.end().to_usize().min(fe.content.len()))
                        .unwrap_or("")
                        .trim();
                    let kind = if ann_s == "TypeAlias" || ann_s == "typing.TypeAlias" {
                        "type"
                    } else {
                        "const"
                    };
                    let line = fe.smap.byte_to_line(aa.range().start().to_usize());
                    let sym_id = unique_id(format!("{}::{}", fe.rel_path, vname), line);
                    let r = aa.range();
                    let sig = collapse_ws(
                        fe.content
                            .get(r.start().to_usize().min(fe.content.len())..r.end().to_usize().min(fe.content.len()))
                            .unwrap_or(""),
                        120,
                    );
                    let exported = is_exported_name(&fe.all_exports, vname);
                    let sym = make_symbol(fe, sym_id.clone(), kind, vname, r, &[], sig, exported, None, None);
                    let idx = fe.symbols.len();
                    fe.symbols.push(sym);
                    fe.symbol_by_id.insert(sym_id.clone(), idx);
                    fe.symbol_by_name.insert(vname.to_string(), idx);
                    fe.sym_stmt_idx.insert(sym_id, (top_idx, None));
                }
            }
            Stmt::Assign(a) if a.targets.len() == 1 => {
                if let Expr::Name(n) = &a.targets[0] {
                    let vname = n.id.as_str();
                    if vname == "__all__" {
                        continue;
                    }
                    let kind = match a.value.as_ref() {
                        Expr::Call(c) if TYPE_CALL_NAMES.contains(&base_name(&c.func).as_str()) => "type",
                        _ => "const",
                    };
                    let line = fe.smap.byte_to_line(a.range().start().to_usize());
                    let sym_id = unique_id(format!("{}::{}", fe.rel_path, vname), line);
                    let r = a.range();
                    let sig = collapse_ws(
                        fe.content
                            .get(r.start().to_usize().min(fe.content.len())..r.end().to_usize().min(fe.content.len()))
                            .unwrap_or(""),
                        120,
                    );
                    let exported = is_exported_name(&fe.all_exports, vname);
                    let sym = make_symbol(fe, sym_id.clone(), kind, vname, r, &[], sig, exported, None, None);
                    let idx = fe.symbols.len();
                    fe.symbols.push(sym);
                    fe.symbol_by_id.insert(sym_id.clone(), idx);
                    fe.symbol_by_name.insert(vname.to_string(), idx);
                    fe.sym_stmt_idx.insert(sym_id, (top_idx, None));
                }
            }
            _ => {}
        }
    }

    fe.suite = Some(suite);
}

#[allow(clippy::too_many_arguments)]
fn make_symbol(
    fe: &FileEntry,
    sym_id: String,
    kind: &str,
    name: &str,
    stmt_range: rustpython_parser::text_size::TextRange,
    decorators: &[Expr],
    signature: String,
    exported: bool,
    parent_id: Option<String>,
    kw_prefix: Option<&str>,
) -> IndexedSymbol {
    let stmt_start = stmt_range.start().to_usize();
    let stmt_end = stmt_range.end().to_usize().min(fe.content.len());
    let stmt_line = fe.smap.byte_to_line(stmt_start);
    let stmt_line_start = fe.smap.line_start_byte(stmt_line, fe.content.len());
    let indent_col = stmt_start.saturating_sub(stmt_line_start);

    // Include decorators (note: in rustpython-parser, stmt_range starts at `def`/`class`, while decorators are before it)
    let first_line = if let Some(first_dec) = decorators.first() {
        fe.smap.byte_to_line(first_dec.range().start().to_usize())
    } else {
        stmt_line
    };
    let start_line = find_contiguous_comment_start_line(&fe.smap, &fe.content, first_line, indent_col);
    let start_line_byte = fe.smap.line_start_byte(start_line, fe.content.len());
    let start_byte = (start_line_byte + indent_col).min(fe.content.len());

    // Trim trailing newline from stmt_end if any
    let mut end_byte = stmt_end;
    while end_byte > start_byte && matches!(fe.content.as_bytes()[end_byte - 1], b'\n' | b'\r') {
        end_byte -= 1;
    }
    let end_line = fe.smap.byte_to_line(end_byte.saturating_sub(1).max(start_byte));

    let code = fe.content.get(start_byte..end_byte).unwrap_or("").to_string();
    let sha = short_sha(&code);
    let name_byte = find_name_byte_offset(&fe.smap, &fe.content, stmt_start, name, kw_prefix);

    IndexedSymbol {
        id: sym_id,
        kind: kind.to_string(),
        name: name.to_string(),
        file: fe.rel_path.clone(),
        start: fe.smap.byte_to_utf16(start_byte, fe.content.len()),
        end: fe.smap.byte_to_utf16(end_byte, fe.content.len()),
        name_start: fe.smap.byte_to_utf16(name_byte, fe.content.len()),
        start_line,
        end_line,
        column: indent_col,
        sha,
        signature,
        code,
        exported,
        parent_id,
    }
}

fn extract_init_self_attrs(args: &Arguments, body: &[Stmt], attrs_map: &mut HashMap<String, String>) {
    let mut param_types: HashMap<String, String> = HashMap::new();
    for a in iter_all_args(args) {
        if let Some(ann) = &a.annotation {
            if let Some(tname) = extract_type_name(ann) {
                param_types.insert(a.arg.to_string(), tname);
            }
        }
    }
    for s in body {
        match s {
            Stmt::AnnAssign(aa) => {
                if let Expr::Attribute(attr) = aa.target.as_ref() {
                    if matches!(attr.value.as_ref(), Expr::Name(n) if n.id.as_str() == "self") {
                        if let Some(tname) = extract_type_name(&aa.annotation) {
                            attrs_map.insert(attr.attr.to_string(), tname);
                        }
                    }
                }
            }
            Stmt::Assign(a) => {
                for tgt in &a.targets {
                    if let Expr::Attribute(attr) = tgt {
                        if matches!(attr.value.as_ref(), Expr::Name(n) if n.id.as_str() == "self") {
                            match a.value.as_ref() {
                                Expr::Name(vn) => {
                                    if let Some(tname) = param_types.get(vn.id.as_str()) {
                                        attrs_map.insert(attr.attr.to_string(), tname.clone());
                                    }
                                }
                                Expr::Call(c) => {
                                    let cname = base_name(&c.func);
                                    if !cname.is_empty() {
                                        attrs_map.insert(attr.attr.to_string(), cname);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

pub fn resolve_relative_module(fe: &FileEntry, level: usize, module: Option<&str>) -> String {
    if level == 0 {
        return module.unwrap_or("").to_string();
    }
    let pkg_parts: Vec<&str> = if fe.module_name.is_empty() {
        Vec::new()
    } else if fe.is_pkg_init {
        fe.module_name.split('.').collect()
    } else {
        let mut p: Vec<&str> = fe.module_name.split('.').collect();
        p.pop();
        p
    };
    let up = level.saturating_sub(1);
    let base: Vec<&str> = if up > pkg_parts.len() {
        Vec::new()
    } else {
        pkg_parts[..pkg_parts.len() - up].to_vec()
    };
    match module {
        Some(m) if !m.is_empty() => {
            if base.is_empty() {
                m.to_string()
            } else {
                format!("{}.{}", base.join("."), m)
            }
        }
        _ => base.join("."),
    }
}

fn extract_imports_for_file(
    fe: &FileEntry,
    mod_to_rel: &HashMap<String, String>,
    exports_by_rel: &HashMap<String, Vec<String>>,
) -> HashMap<String, ImportBinding> {
    let mut bindings = HashMap::new();
    let Some(suite) = &fe.suite else {
        return bindings;
    };
    for stmt in suite {
        match stmt {
            Stmt::Import(imp) => {
                for alias in &imp.names {
                    let full = alias.name.as_str();
                    let top = full.split('.').next().unwrap_or(full);
                    let local = alias.asname.as_deref().unwrap_or(top).to_string();
                    let mod_path = if alias.asname.is_some() {
                        full.to_string()
                    } else {
                        top.to_string()
                    };
                    bindings.insert(
                        local,
                        ImportBinding {
                            is_module: true,
                            module_path: mod_path,
                            orig_name: None,
                        },
                    );
                    if alias.asname.is_none() && full.contains('.') {
                        bindings.insert(
                            full.to_string(),
                            ImportBinding {
                                is_module: true,
                                module_path: full.to_string(),
                                orig_name: None,
                            },
                        );
                    }
                }
            }
            Stmt::ImportFrom(imp) => {
                let level = imp.level.map(|l| l.to_usize()).unwrap_or(0);
                let base_mod = resolve_relative_module(fe, level, imp.module.as_deref());
                for alias in &imp.names {
                    let orig = alias.name.as_str();
                    if orig == "*" {
                        if let Some(target_rel) = mod_to_rel.get(&base_mod) {
                            if let Some(names) = exports_by_rel.get(target_rel) {
                                for n in names {
                                    bindings.insert(
                                        n.clone(),
                                        ImportBinding {
                                            is_module: false,
                                            module_path: base_mod.clone(),
                                            orig_name: Some(n.clone()),
                                        },
                                    );
                                }
                            }
                        }
                        continue;
                    }
                    let local = alias.asname.as_deref().unwrap_or(orig).to_string();
                    let sub_mod = if base_mod.is_empty() {
                        orig.to_string()
                    } else {
                        format!("{}.{}", base_mod, orig)
                    };
                    if mod_to_rel.contains_key(&sub_mod) {
                        bindings.insert(
                            local,
                            ImportBinding {
                                is_module: true,
                                module_path: sub_mod,
                                orig_name: Some(orig.to_string()),
                            },
                        );
                    } else {
                        bindings.insert(
                            local,
                            ImportBinding {
                                is_module: false,
                                module_path: base_mod.clone(),
                                orig_name: Some(orig.to_string()),
                            },
                        );
                    }
                }
            }
            _ => {}
        }
    }
    bindings
}

// --- AST Helpers ---

pub fn iter_all_args(args: &Arguments) -> Vec<&ast::Arg> {
    let mut out: Vec<&ast::Arg> = Vec::new();
    for a in &args.posonlyargs {
        out.push(&a.def);
    }
    for a in &args.args {
        out.push(&a.def);
    }
    for a in &args.kwonlyargs {
        out.push(&a.def);
    }
    if let Some(v) = &args.vararg {
        out.push(v);
    }
    if let Some(k) = &args.kwarg {
        out.push(k);
    }
    out
}

pub fn base_name(expr: &Expr) -> String {
    match expr {
        Expr::Name(n) => n.id.to_string(),
        Expr::Attribute(a) => a.attr.to_string(),
        Expr::Subscript(s) => base_name(&s.value),
        _ => String::new(),
    }
}

pub fn extract_type_name(ann: &Expr) -> Option<String> {
    match ann {
        Expr::Name(n) => Some(n.id.to_string()),
        Expr::Attribute(a) => Some(a.attr.to_string()),
        Expr::Constant(c) => {
            if let Constant::Str(s) = &c.value {
                let first = s.trim().split(['[', '|', ' ', ',']).next()?;
                let last = first.rsplit('.').next()?;
                if !last.is_empty() {
                    return Some(last.to_string());
                }
            }
            None
        }
        Expr::Subscript(s) => {
            let b = base_name(&s.value);
            if matches!(b.as_str(), "Optional" | "Annotated" | "ClassVar" | "Final") {
                if let Expr::Tuple(t) = s.slice.as_ref() {
                    if let Some(first) = t.elts.first() {
                        return extract_type_name(first);
                    }
                }
                return extract_type_name(&s.slice);
            }
            if !b.is_empty() { Some(b) } else { None }
        }
        Expr::BinOp(bo) if matches!(bo.op, ast::Operator::BitOr) => {
            if let Some(l) = extract_type_name(&bo.left) {
                if l != "None" {
                    return Some(l);
                }
            }
            extract_type_name(&bo.right)
        }
        _ => None,
    }
}

pub fn collect_annotation_names(
    expr: &Expr,
    smap: &SourceMap,
    out: &mut Vec<(String, usize, Option<String>)>,
) {
    match expr {
        Expr::Name(n) => {
            out.push((n.id.to_string(), smap.byte_to_line(n.range().start().to_usize()), None));
        }
        Expr::Attribute(a) => {
            if let Expr::Name(vn) = a.value.as_ref() {
                out.push((
                    a.attr.to_string(),
                    smap.byte_to_line(a.range().start().to_usize()),
                    Some(vn.id.to_string()),
                ));
            } else {
                collect_annotation_names(&a.value, smap, out);
            }
        }
        Expr::Constant(c) => {
            if let Constant::Str(s) = &c.value {
                if let Ok(sub) = Expr::parse(s, "<ann>") {
                    let line = smap.byte_to_line(c.range().start().to_usize());
                    let mut tmp = Vec::new();
                    collect_annotation_names(&sub, smap, &mut tmp);
                    for (name, _, qual) in tmp {
                        out.push((name, line, qual));
                    }
                }
            }
        }
        _ => {
            visit_expr_children(expr, &mut |ch| collect_annotation_names(ch, smap, out));
        }
    }
}

pub fn collect_local_var_types_in_stmts(
    ws: &PythonWorkspace,
    fe: &FileEntry,
    stmts: &[Stmt],
    out: &mut HashMap<String, String>,
) {
    for s in stmts {
        match s {
            Stmt::AnnAssign(aa) => {
                if let Expr::Name(n) = aa.target.as_ref() {
                    if let Some(tname) = extract_type_name(&aa.annotation) {
                        if let Some(cid) = ws.resolve_type_to_class_id(fe, &tname) {
                            out.insert(n.id.to_string(), cid);
                        }
                    }
                }
            }
            Stmt::Assign(a) if a.targets.len() == 1 => {
                if let Expr::Name(n) = &a.targets[0] {
                    if let Expr::Call(c) = a.value.as_ref() {
                        let cname = base_name(&c.func);
                        if !cname.is_empty() {
                            if let Some(cid) = ws.resolve_type_to_class_id(fe, &cname) {
                                out.insert(n.id.to_string(), cid);
                            }
                        }
                    }
                }
            }
            Stmt::If(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
            }
            Stmt::For(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
            }
            Stmt::AsyncFor(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
            }
            Stmt::While(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
            }
            Stmt::With(x) => collect_local_var_types_in_stmts(ws, fe, &x.body, out),
            Stmt::AsyncWith(x) => collect_local_var_types_in_stmts(ws, fe, &x.body, out),
            Stmt::Try(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    collect_local_var_types_in_stmts(ws, fe, &eh.body, out);
                }
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
                collect_local_var_types_in_stmts(ws, fe, &x.finalbody, out);
            }
            Stmt::TryStar(x) => {
                collect_local_var_types_in_stmts(ws, fe, &x.body, out);
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    collect_local_var_types_in_stmts(ws, fe, &eh.body, out);
                }
                collect_local_var_types_in_stmts(ws, fe, &x.orelse, out);
                collect_local_var_types_in_stmts(ws, fe, &x.finalbody, out);
            }
            _ => {}
        }
    }
}

pub fn visit_stmt_exprs<F: FnMut(&Expr)>(stmt: &Stmt, f: &mut F) {
    match stmt {
        Stmt::FunctionDef(x) => {
            for d in &x.decorator_list {
                f(d);
            }
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::AsyncFunctionDef(x) => {
            for d in &x.decorator_list {
                f(d);
            }
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::ClassDef(x) => {
            for d in &x.decorator_list {
                f(d);
            }
            for b in &x.bases {
                f(b);
            }
            for kw in &x.keywords {
                f(&kw.value);
            }
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::Return(x) => {
            if let Some(v) = &x.value {
                f(v);
            }
        }
        Stmt::Delete(x) => {
            for t in &x.targets {
                f(t);
            }
        }
        Stmt::Assign(x) => {
            for t in &x.targets {
                f(t);
            }
            f(&x.value);
        }
        Stmt::AugAssign(x) => {
            f(&x.target);
            f(&x.value);
        }
        Stmt::AnnAssign(x) => {
            f(&x.target);
            f(&x.annotation);
            if let Some(v) = &x.value {
                f(v);
            }
        }
        Stmt::For(x) => {
            f(&x.target);
            f(&x.iter);
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::AsyncFor(x) => {
            f(&x.target);
            f(&x.iter);
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::While(x) => {
            f(&x.test);
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::If(x) => {
            f(&x.test);
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::With(x) => {
            for item in &x.items {
                f(&item.context_expr);
                if let Some(ov) = &item.optional_vars {
                    f(ov);
                }
            }
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::AsyncWith(x) => {
            for item in &x.items {
                f(&item.context_expr);
                if let Some(ov) = &item.optional_vars {
                    f(ov);
                }
            }
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::Match(x) => {
            f(&x.subject);
            for c in &x.cases {
                visit_pattern_exprs(&c.pattern, f);
                if let Some(g) = &c.guard {
                    f(g);
                }
                for s in &c.body {
                    visit_stmt_exprs(s, f);
                }
            }
        }
        Stmt::Raise(x) => {
            if let Some(e) = &x.exc {
                f(e);
            }
            if let Some(c) = &x.cause {
                f(c);
            }
        }
        Stmt::Try(x) => {
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for h in &x.handlers {
                let ast::ExceptHandler::ExceptHandler(eh) = h;
                if let Some(t) = &eh.type_ {
                    f(t);
                }
                for s in &eh.body {
                    visit_stmt_exprs(s, f);
                }
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
            for s in &x.finalbody {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::TryStar(x) => {
            for s in &x.body {
                visit_stmt_exprs(s, f);
            }
            for h in &x.handlers {
                let ast::ExceptHandler::ExceptHandler(eh) = h;
                if let Some(t) = &eh.type_ {
                    f(t);
                }
                for s in &eh.body {
                    visit_stmt_exprs(s, f);
                }
            }
            for s in &x.orelse {
                visit_stmt_exprs(s, f);
            }
            for s in &x.finalbody {
                visit_stmt_exprs(s, f);
            }
        }
        Stmt::Assert(x) => {
            f(&x.test);
            if let Some(m) = &x.msg {
                f(m);
            }
        }
        Stmt::Expr(x) => f(&x.value),
        Stmt::TypeAlias(x) => f(&x.value),
        Stmt::Import(_) | Stmt::ImportFrom(_) | Stmt::Global(_) | Stmt::Nonlocal(_) | Stmt::Pass(_) | Stmt::Break(_) | Stmt::Continue(_) => {}
    }
}

pub fn visit_expr_children<F: FnMut(&Expr)>(expr: &Expr, f: &mut F) {
    match expr {
        Expr::BoolOp(x) => {
            for v in &x.values {
                f(v);
            }
        }
        Expr::NamedExpr(x) => {
            f(&x.target);
            f(&x.value);
        }
        Expr::BinOp(x) => {
            f(&x.left);
            f(&x.right);
        }
        Expr::UnaryOp(x) => f(&x.operand),
        Expr::Lambda(x) => {
            for a in x.args.posonlyargs.iter().chain(x.args.args.iter()).chain(x.args.kwonlyargs.iter()) {
                if let Some(d) = &a.default {
                    f(d);
                }
            }
            f(&x.body);
        }
        Expr::IfExp(x) => {
            f(&x.test);
            f(&x.body);
            f(&x.orelse);
        }
        Expr::Dict(x) => {
            for k in x.keys.iter().flatten() {
                f(k);
            }
            for v in &x.values {
                f(v);
            }
        }
        Expr::Set(x) => {
            for e in &x.elts {
                f(e);
            }
        }
        Expr::ListComp(x) => {
            f(&x.elt);
            for g in &x.generators {
                f(&g.target);
                f(&g.iter);
                for c in &g.ifs {
                    f(c);
                }
            }
        }
        Expr::SetComp(x) => {
            f(&x.elt);
            for g in &x.generators {
                f(&g.target);
                f(&g.iter);
                for c in &g.ifs {
                    f(c);
                }
            }
        }
        Expr::DictComp(x) => {
            f(&x.key);
            f(&x.value);
            for g in &x.generators {
                f(&g.target);
                f(&g.iter);
                for c in &g.ifs {
                    f(c);
                }
            }
        }
        Expr::GeneratorExp(x) => {
            f(&x.elt);
            for g in &x.generators {
                f(&g.target);
                f(&g.iter);
                for c in &g.ifs {
                    f(c);
                }
            }
        }
        Expr::Await(x) => f(&x.value),
        Expr::Yield(x) => {
            if let Some(v) = &x.value {
                f(v);
            }
        }
        Expr::YieldFrom(x) => f(&x.value),
        Expr::Compare(x) => {
            f(&x.left);
            for c in &x.comparators {
                f(c);
            }
        }
        Expr::Call(x) => {
            f(&x.func);
            for a in &x.args {
                f(a);
            }
            for kw in &x.keywords {
                f(&kw.value);
            }
        }
        Expr::FormattedValue(x) => {
            f(&x.value);
            if let Some(fs) = &x.format_spec {
                f(fs);
            }
        }
        Expr::JoinedStr(x) => {
            for v in &x.values {
                f(v);
            }
        }
        Expr::Attribute(x) => f(&x.value),
        Expr::Subscript(x) => {
            f(&x.value);
            f(&x.slice);
        }
        Expr::Starred(x) => f(&x.value),
        Expr::List(x) => {
            for e in &x.elts {
                f(e);
            }
        }
        Expr::Tuple(x) => {
            for e in &x.elts {
                f(e);
            }
        }
        Expr::Slice(x) => {
            if let Some(l) = &x.lower {
                f(l);
            }
            if let Some(u) = &x.upper {
                f(u);
            }
            if let Some(s) = &x.step {
                f(s);
            }
        }
        Expr::Constant(_) | Expr::Name(_) => {}
    }
}

fn extract_ident_tokens(code: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let bytes = code.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            out.insert(code[start..i].to_string());
        } else {
            i += 1;
        }
    }
    out
}

pub fn iter_args_with_defaults(args: &Arguments) -> impl Iterator<Item = &ArgWithDefault> {
    args.posonlyargs
        .iter()
        .chain(args.args.iter())
        .chain(args.kwonlyargs.iter())
}

pub fn visit_pattern_exprs<F: FnMut(&Expr)>(pat: &ast::Pattern, f: &mut F) {
    match pat {
        ast::Pattern::MatchClass(mc) => {
            f(&mc.cls);
            for p in &mc.patterns {
                visit_pattern_exprs(p, f);
            }
            for p in &mc.kwd_patterns {
                visit_pattern_exprs(p, f);
            }
        }
        ast::Pattern::MatchValue(mv) => f(&mv.value),
        ast::Pattern::MatchAs(ma) => {
            if let Some(p) = &ma.pattern {
                visit_pattern_exprs(p, f);
            }
        }
        ast::Pattern::MatchSequence(ms) => {
            for p in &ms.patterns {
                visit_pattern_exprs(p, f);
            }
        }
        ast::Pattern::MatchMapping(mm) => {
            for k in &mm.keys {
                f(k);
            }
            for p in &mm.patterns {
                visit_pattern_exprs(p, f);
            }
        }
        ast::Pattern::MatchOr(mo) => {
            for p in &mo.patterns {
                visit_pattern_exprs(p, f);
            }
        }
        ast::Pattern::MatchSingleton(_) | ast::Pattern::MatchStar(_) => {}
    }
}

fn collect_target_ident_names(expr: &Expr, out: &mut HashSet<String>) {
    match expr {
        Expr::Name(n) => {
            out.insert(n.id.to_string());
        }
        Expr::Tuple(t) => {
            for e in &t.elts {
                collect_target_ident_names(e, out);
            }
        }
        Expr::List(l) => {
            for e in &l.elts {
                collect_target_ident_names(e, out);
            }
        }
        Expr::Starred(s) => collect_target_ident_names(&s.value, out),
        _ => {}
    }
}

pub fn collect_local_assigned_names(stmts: &[Stmt], out: &mut HashSet<String>) {
    for s in stmts {
        match s {
            Stmt::Assign(a) => {
                for t in &a.targets {
                    collect_target_ident_names(t, out);
                }
            }
            Stmt::AnnAssign(aa) => collect_target_ident_names(&aa.target, out),
            Stmt::AugAssign(aa) => collect_target_ident_names(&aa.target, out),
            Stmt::For(x) => {
                collect_target_ident_names(&x.target, out);
                collect_local_assigned_names(&x.body, out);
                collect_local_assigned_names(&x.orelse, out);
            }
            Stmt::AsyncFor(x) => {
                collect_target_ident_names(&x.target, out);
                collect_local_assigned_names(&x.body, out);
                collect_local_assigned_names(&x.orelse, out);
            }
            Stmt::If(x) => {
                collect_local_assigned_names(&x.body, out);
                collect_local_assigned_names(&x.orelse, out);
            }
            Stmt::While(x) => {
                collect_local_assigned_names(&x.body, out);
                collect_local_assigned_names(&x.orelse, out);
            }
            Stmt::With(x) => {
                for item in &x.items {
                    if let Some(ov) = &item.optional_vars {
                        collect_target_ident_names(ov, out);
                    }
                }
                collect_local_assigned_names(&x.body, out);
            }
            Stmt::AsyncWith(x) => {
                for item in &x.items {
                    if let Some(ov) = &item.optional_vars {
                        collect_target_ident_names(ov, out);
                    }
                }
                collect_local_assigned_names(&x.body, out);
            }
            Stmt::Try(x) => {
                collect_local_assigned_names(&x.body, out);
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(n) = &eh.name {
                        out.insert(n.to_string());
                    }
                    collect_local_assigned_names(&eh.body, out);
                }
                collect_local_assigned_names(&x.orelse, out);
                collect_local_assigned_names(&x.finalbody, out);
            }
            Stmt::TryStar(x) => {
                collect_local_assigned_names(&x.body, out);
                for h in &x.handlers {
                    let ast::ExceptHandler::ExceptHandler(eh) = h;
                    if let Some(n) = &eh.name {
                        out.insert(n.to_string());
                    }
                    collect_local_assigned_names(&eh.body, out);
                }
                collect_local_assigned_names(&x.orelse, out);
                collect_local_assigned_names(&x.finalbody, out);
            }
            Stmt::FunctionDef(x) => {
                out.insert(x.name.to_string());
            }
            Stmt::AsyncFunctionDef(x) => {
                out.insert(x.name.to_string());
            }
            Stmt::ClassDef(x) => {
                out.insert(x.name.to_string());
            }
            _ => {}
        }
    }
}
