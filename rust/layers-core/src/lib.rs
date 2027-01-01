use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, BufRead, BufWriter, Write};
use std::path::{Path, PathBuf};

/// Skip giant generated blobs (>2MB) across all backends.
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Ignored directory names (note: "bin" is intentionally NOT ignored because
/// Rust `src/bin/`, Ruby `bin/`, and Bash `bin/` contain executable source code).
pub const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    ".git",
    ".layers",
    "coverage",
    ".next",
    ".worktrees",
    "vendor",
    "testdata",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".eggs",
    ".gradle",
    "obj",
    "zig-out",
    "zig-cache",
    ".zig-cache",
    ".build",
];

pub fn is_ignored_dir(name: &str) -> bool {
    name.starts_with('.') || IGNORED_DIRS.contains(&name)
}

pub fn short_sha(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let out = hasher.finalize();
    hex_encode(&out[..4])
}

pub fn full_sha(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let out = hasher.finalize();
    hex_encode(&out)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

/// Canonicalizes `path` if it exists; if `path` was deleted (or does not exist yet),
/// canonicalizes the deepest existing ancestor and re-joins the remaining tail components.
/// This ensures symlinked roots (e.g. macOS `/var` -> `/private/var`) still match `starts_with(root_dir)`.
pub fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(path) {
        return c;
    }
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        match cur.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => {
                if let Ok(mut canon_parent) = fs::canonicalize(parent) {
                    for seg in tail.into_iter().rev() {
                        canon_parent.push(seg);
                    }
                    return canon_parent;
                }
                cur = parent;
            }
            _ => break,
        }
    }
    path.to_path_buf()
}

pub fn to_posix_rel(root: &Path, abs: &Path) -> String {
    match abs.strip_prefix(root) {
        Ok(rel) => rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
        Err(_) => abs.to_string_lossy().replace('\\', "/"),
    }
}

/// Safely slices `s[start..]` up to at most `max_bytes`, backing off to a valid UTF-8 char boundary.
pub fn safe_slice_prefix(s: &str, start: usize, max_bytes: usize) -> &str {
    if start >= s.len() || !s.is_char_boundary(start) {
        return "";
    }
    let mut end = start.saturating_add(max_bytes).min(s.len());
    while end > start && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[start..end]
}

/// O(1) / O(log N) bidirectional mapping between UTF-8 byte offsets, 1-indexed lines, and JS UTF-16 offsets.
#[derive(Clone)]
pub struct SourceMap {
    pub ascii_only: bool,
    pub line_starts: Vec<usize>,
    pub utf16_prefix: Vec<usize>,
}

impl SourceMap {
    pub fn new(text: &str) -> Self {
        let ascii_only = text.is_ascii();
        let bytes = text.as_bytes();
        let mut line_starts = Vec::with_capacity(bytes.len() / 32 + 2);
        line_starts.push(0);
        for (i, &b) in bytes.iter().enumerate() {
            if b == b'\n' {
                line_starts.push(i + 1);
            }
        }
        let utf16_prefix = if ascii_only {
            Vec::new()
        } else {
            let mut pref = vec![0usize; text.len() + 1];
            let mut u16_acc = 0usize;
            for (byte_idx, ch) in text.char_indices() {
                pref[byte_idx] = u16_acc;
                let u16_len = ch.len_utf16();
                let ch_len = ch.len_utf8();
                for k in 1..ch_len {
                    pref[byte_idx + k] = u16_acc;
                }
                u16_acc += u16_len;
            }
            pref[text.len()] = u16_acc;
            pref
        };
        Self {
            ascii_only,
            line_starts,
            utf16_prefix,
        }
    }

    #[inline]
    pub fn byte_to_utf16(&self, byte_off: usize, text_len: usize) -> usize {
        let clamped = byte_off.min(text_len);
        if self.ascii_only {
            clamped
        } else {
            self.utf16_prefix[clamped]
        }
    }

    #[inline]
    pub fn utf16_to_byte(&self, u16_off: usize, text_len: usize) -> usize {
        if self.ascii_only {
            return u16_off.min(text_len);
        }
        match self.utf16_prefix.binary_search(&u16_off) {
            Ok(mut idx) => {
                while idx > 0 && self.utf16_prefix[idx - 1] == u16_off {
                    idx -= 1;
                }
                idx
            }
            Err(idx) => idx.min(text_len),
        }
    }

    #[inline]
    pub fn byte_to_line(&self, byte_off: usize) -> usize {
        match self.line_starts.binary_search(&byte_off) {
            Ok(i) => i + 1,
            Err(i) => i.max(1),
        }
    }

    #[inline]
    pub fn line_start_byte(&self, line_1: usize, text_len: usize) -> usize {
        if line_1 <= 1 {
            return 0;
        }
        let idx = line_1 - 1;
        if idx >= self.line_starts.len() {
            text_len
        } else {
            self.line_starts[idx]
        }
    }

    #[inline]
    pub fn line_end_byte(&self, line_1: usize, text: &str) -> usize {
        if line_1 == 0 {
            return 0;
        }
        let line_start = self.line_start_byte(line_1, text.len());
        let idx = line_1 - 1;
        let next_start = if idx + 1 < self.line_starts.len() {
            self.line_starts[idx + 1]
        } else {
            text.len()
        };
        let bytes = text.as_bytes();
        let mut end = next_start;
        if end > line_start && bytes[end - 1] == b'\n' {
            end -= 1;
        }
        if end > line_start && bytes[end - 1] == b'\r' {
            end -= 1;
        }
        end
    }

    #[inline]
    pub fn line_full_end_byte(&self, line_1: usize, text_len: usize) -> usize {
        if line_1 == 0 {
            return 0;
        }
        let idx = line_1 - 1;
        if idx + 1 < self.line_starts.len() {
            self.line_starts[idx + 1]
        } else {
            text_len
        }
    }

    #[inline]
    pub fn line_slice<'a>(&self, line_1: usize, text: &'a str) -> &'a str {
        let s = self.line_start_byte(line_1, text.len());
        let e = self.line_end_byte(line_1, text);
        text.get(s..e).unwrap_or("")
    }

    /// Returns the exact leading whitespace (`' '` / `'\t'`) of the line containing `byte_off`.
    #[inline]
    pub fn line_indent_prefix<'a>(&self, byte_off: usize, text: &'a str) -> &'a str {
        let line = self.byte_to_line(byte_off);
        let slice = self.line_slice(line, text);
        let ws_len = slice
            .bytes()
            .take_while(|&b| b == b' ' || b == b'\t')
            .count();
        &slice[..ws_len]
    }
}

pub fn collapse_ws(s: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(s.len().min(max_len + 4));
    let mut prev_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    let trimmed = out.trim_end();
    if trimmed.len() > max_len {
        let mut end = max_len.saturating_sub(3);
        while !trimmed.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!("{}...", &trimmed[..end])
    } else {
        trimmed.to_string()
    }
}

pub fn detect_indent_step(text: &str) -> String {
    for line in text.lines() {
        if line.starts_with('\t') {
            return "\t".to_string();
        }
        let spaces = line.bytes().take_while(|&b| b == b' ').count();
        if (spaces == 2 || spaces == 4) && line.len() > spaces {
            return " ".repeat(spaces);
        }
    }
    "    ".to_string()
}

pub fn indent_block(code: &str, prefix: &str) -> String {
    let lines: Vec<&str> = code.split('\n').collect();
    let min_indent = lines
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.len() - l.trim_start_matches([' ', '\t']).len())
        .min()
        .unwrap_or(0);

    let mut out = Vec::with_capacity(lines.len());
    for l in lines {
        if l.trim().is_empty() {
            out.push(String::new());
        } else {
            let dedented = if l.len() >= min_indent {
                &l[min_indent..]
            } else {
                ""
            };
            out.push(format!("{}{}", prefix, dedented));
        }
    }
    out.join("\n")
}

pub mod rpc {
    use super::*;

    #[derive(Deserialize)]
    pub struct RpcRequest {
        pub id: u64,
        pub method: String,
        #[serde(default)]
        pub params: Value,
    }

    #[derive(Serialize)]
    pub struct RpcResponse {
        pub id: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub error: Option<String>,
    }

    pub fn ok_resp(id: u64, result: Value) -> RpcResponse {
        RpcResponse {
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err_resp(id: u64, msg: impl Into<String>) -> RpcResponse {
        RpcResponse {
            id,
            result: None,
            error: Some(msg.into()),
        }
    }

    pub fn run_rpc_loop<F>(mut handler: F)
    where
        F: FnMut(RpcRequest) -> RpcResponse,
    {
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());

        for line in stdin.lock().lines() {
            let Ok(line) = line else {
                break;
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
                Ok(req) => handler(req),
                Err(e) => {
                    // Best-effort: extract `id` so the RPC client fails fast instead of timing out.
                    if let Ok(raw) = serde_json::from_str::<Value>(trimmed) {
                        if let Some(id) = raw.get("id").and_then(|v| v.as_u64()) {
                            err_resp(id, format!("invalid request: {}", e))
                        } else {
                            eprintln!("invalid json: {}", e);
                            continue;
                        }
                    } else {
                        eprintln!("invalid json: {}", e);
                        continue;
                    }
                }
            };
            if let Ok(encoded) = serde_json::to_string(&resp) {
                if out.write_all(encoded.as_bytes()).is_err()
                    || out.write_all(b"\n").is_err()
                    || out.flush().is_err()
                {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignored_dirs_does_not_exclude_bin() {
        assert!(!is_ignored_dir("bin"));
        assert!(is_ignored_dir("target"));
        assert!(is_ignored_dir(".git"));
        assert!(is_ignored_dir("node_modules"));
    }

    #[test]
    fn sourcemap_unicode_and_emoji_roundtrip() {
        // 'é' = 2 UTF-8 bytes, 1 UTF-16 unit
        // '🦀' = 4 UTF-8 bytes, 2 UTF-16 units
        let text = "fn café() {\n    let x = \"🦀\";\n}\n";
        let smap = SourceMap::new(text);
        assert!(!smap.ascii_only);

        let mut expected_u16 = 0usize;
        for (byte_idx, ch) in text.char_indices() {
            assert_eq!(smap.byte_to_utf16(byte_idx, text.len()), expected_u16);
            assert_eq!(smap.utf16_to_byte(expected_u16, text.len()), byte_idx);
            expected_u16 += ch.len_utf16();
        }
        assert_eq!(smap.byte_to_utf16(text.len(), text.len()), expected_u16);
        assert_eq!(smap.utf16_to_byte(expected_u16, text.len()), text.len());

        // Line indent prefix ignores tabs in earlier strings
        let with_tab_str = "let s = \"\\t\t\";\n    fn bar() {}\n";
        let smap2 = SourceMap::new(with_tab_str);
        let bar_off = with_tab_str.find("fn bar").unwrap();
        assert_eq!(smap2.line_indent_prefix(bar_off, with_tab_str), "    ");
    }

    #[test]
    fn safe_slice_prefix_respects_utf8_boundaries() {
        let s = "pub fn café_🦀() {}";
        // Cutting inside 'é' or '🦀' must never panic
        for max_b in 0..=s.len() + 5 {
            let sliced = safe_slice_prefix(s, 0, max_b);
            assert!(s.starts_with(sliced));
        }
    }

    #[test]
    fn line_end_byte_never_precedes_line_start_on_trailing_newline() {
        let s = "foo\n";
        let smap = SourceMap::new(s);
        assert_eq!(smap.line_start_byte(2, s.len()), 4);
        assert_eq!(smap.line_end_byte(2, s), 4);
        let crlf = "foo\r\n";
        let smap2 = SourceMap::new(crlf);
        assert_eq!(smap2.line_start_byte(2, crlf.len()), 5);
        assert_eq!(smap2.line_end_byte(2, crlf), 5);
    }

    #[test]
    fn canonicalize_best_effort_handles_deleted_file() {
        let tmp = std::env::temp_dir();
        let canon_tmp = fs::canonicalize(&tmp).unwrap();
        let nonexistent = tmp.join("layers_core_definitely_deleted_file_12345.rs");
        let resolved = canonicalize_best_effort(&nonexistent);
        assert!(resolved.starts_with(&canon_tmp));
        assert_eq!(
            resolved.file_name().unwrap(),
            "layers_core_definitely_deleted_file_12345.rs"
        );
    }
}
