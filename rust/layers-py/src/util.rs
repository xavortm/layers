pub use layers_core::{
    canonicalize_best_effort, collapse_ws, detect_indent_step, full_sha, indent_block,
    is_ignored_dir, safe_slice_prefix, short_sha, to_posix_rel, SourceMap, MAX_FILE_BYTES,
};

pub fn is_test_file(rel_path: &str) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
    if !base.ends_with(".py") {
        return false;
    }
    base.starts_with("test_") || base.ends_with("_test.py") || base == "conftest.py"
}

pub fn is_py_keyword(name: &str) -> bool {
    matches!(
        name,
        "False"
            | "None"
            | "True"
            | "and"
            | "as"
            | "assert"
            | "async"
            | "await"
            | "break"
            | "class"
            | "continue"
            | "def"
            | "del"
            | "elif"
            | "else"
            | "except"
            | "finally"
            | "for"
            | "from"
            | "global"
            | "if"
            | "import"
            | "in"
            | "is"
            | "lambda"
            | "nonlocal"
            | "not"
            | "or"
            | "pass"
            | "raise"
            | "return"
            | "try"
            | "while"
            | "with"
            | "yield"
    )
}

pub fn is_valid_py_ident(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return false;
    }
    !is_py_keyword(name)
}
