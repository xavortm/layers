use tree_sitter::Language;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LangId {
    Rust,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockStyle {
    Brace,
}

pub struct LangSpec {
    #[allow(dead_code)]
    pub id: LangId,
    #[allow(dead_code)]
    pub extensions: &'static [&'static str],
    pub block_style: BlockStyle,
    pub import_kinds: &'static [&'static str],
    pub header_kinds: &'static [&'static str],
    pub attr_kinds: &'static [&'static str],
    pub comment_kinds: &'static [&'static str],
    pub string_kinds: &'static [&'static str],
    pub ident_kinds: &'static [&'static str],
    pub type_ident_kinds: &'static [&'static str],
}

impl LangId {
    pub fn from_name(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "rust" | "rs" => Some(Self::Rust),
            _ => None,
        }
    }

    pub fn from_path(rel_path: &str) -> Option<Self> {
        let lower = rel_path.to_ascii_lowercase();
        if lower.ends_with(".rs") {
            Some(Self::Rust)
        } else {
            None
        }
    }

    pub fn spec(self) -> &'static LangSpec {
        &RUST_SPEC
    }

    pub fn grammar(self) -> Language {
        tree_sitter_rust::LANGUAGE.into()
    }

    pub fn is_test_file(self, rel_path: &str) -> bool {
        let lower = rel_path.to_ascii_lowercase();
        if lower.starts_with("tests/") || lower.contains("/tests/") {
            return true;
        }
        let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
        base.ends_with("_test.rs") || base.starts_with("test_")
    }
}

pub const RUST_SPEC: LangSpec = LangSpec {
    id: LangId::Rust,
    extensions: &[".rs"],
    block_style: BlockStyle::Brace,
    import_kinds: &["use_declaration", "extern_crate_declaration"],
    header_kinds: &["inner_attribute_item"],
    attr_kinds: &["attribute_item"],
    comment_kinds: &["line_comment", "block_comment"],
    string_kinds: &["string_literal", "raw_string_literal", "char_literal"],
    ident_kinds: &["identifier", "field_identifier", "type_identifier"],
    type_ident_kinds: &["type_identifier"],
};
