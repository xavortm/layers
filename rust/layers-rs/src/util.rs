pub use layers_core::{
    canonicalize_best_effort, collapse_ws, detect_indent_step, full_sha, indent_block,
    is_ignored_dir, safe_slice_prefix, short_sha, to_posix_rel, SourceMap, MAX_FILE_BYTES,
};

pub fn is_valid_ident(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '?' || c == '!')
}
