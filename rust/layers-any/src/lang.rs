use tree_sitter::Language;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LangId {
    Rust,
    JavaScript,
    C,
    Cpp,
    Java,
    CSharp,
    Ruby,
    Php,
    Swift,
    Kotlin,
    Zig,
    Lua,
    Bash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockStyle {
    Brace,
    EndKeyword,
}

pub struct LangSpec {
    pub id: LangId,
    pub extensions: &'static [&'static str],
    pub block_style: BlockStyle,
    pub import_kinds: &'static [&'static str],
    pub header_kinds: &'static [&'static str], // package / namespace / module header before imports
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
            "javascript" | "js" => Some(Self::JavaScript),
            "c" => Some(Self::C),
            "cpp" | "c++" | "cxx" => Some(Self::Cpp),
            "java" => Some(Self::Java),
            "csharp" | "c#" | "cs" => Some(Self::CSharp),
            "ruby" | "rb" => Some(Self::Ruby),
            "php" => Some(Self::Php),
            "swift" => Some(Self::Swift),
            "kotlin" | "kt" => Some(Self::Kotlin),
            "zig" => Some(Self::Zig),
            "lua" => Some(Self::Lua),
            "bash" | "sh" | "shell" => Some(Self::Bash),
            _ => None,
        }
    }

    pub fn from_path(rel_path: &str) -> Option<Self> {
        let lower = rel_path.to_ascii_lowercase();
        let dot = lower.rfind('.')?;
        let ext = &lower[dot..];
        for spec in ALL_SPECS {
            if spec.extensions.contains(&ext) {
                return Some(spec.id);
            }
        }
        None
    }

    pub fn spec(self) -> &'static LangSpec {
        ALL_SPECS.iter().find(|s| s.id == self).unwrap()
    }

    pub fn grammar(self) -> Language {
        match self {
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Self::C => tree_sitter_c::LANGUAGE.into(),
            Self::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Self::Java => tree_sitter_java::LANGUAGE.into(),
            Self::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
            Self::Ruby => tree_sitter_ruby::LANGUAGE.into(),
            Self::Php => tree_sitter_php::LANGUAGE_PHP.into(),
            Self::Swift => tree_sitter_swift::LANGUAGE.into(),
            Self::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
            Self::Zig => tree_sitter_zig::LANGUAGE.into(),
            Self::Lua => tree_sitter_lua::LANGUAGE.into(),
            Self::Bash => tree_sitter_bash::LANGUAGE.into(),
        }
    }

    pub fn is_test_file(self, rel_path: &str) -> bool {
        let lower = rel_path.to_ascii_lowercase();
        if lower.starts_with("tests/")
            || lower.starts_with("test/")
            || lower.contains("/tests/")
            || lower.contains("/test/")
            || lower.contains("/__tests__/")
            || lower.contains(".tests/")
            || lower.contains("/jvmtest/")
            || lower.contains("/commontest/")
            || lower.contains("/androidtest/")
        {
            return true;
        }
        let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
        match self {
            Self::Rust => base.ends_with("_test.rs") || base.starts_with("test_"),
            Self::JavaScript => {
                base.ends_with(".test.js")
                    || base.ends_with(".spec.js")
                    || base.ends_with(".test.mjs")
                    || base.ends_with(".spec.mjs")
                    || base.ends_with(".test.cjs")
                    || base.ends_with(".test.jsx")
            }
            Self::C => base.starts_with("test_") || base.ends_with("_test.c"),
            Self::Cpp => {
                base.starts_with("test_")
                    || base.ends_with("_test.cpp")
                    || base.ends_with("_test.cc")
                    || base.ends_with("_test.cxx")
            }
            Self::Java => {
                base.ends_with("Test.java")
                    || base.ends_with("Tests.java")
                    || base.starts_with("Test")
            }
            Self::CSharp => base.ends_with("Test.cs") || base.ends_with("Tests.cs"),
            Self::Ruby => {
                base.ends_with("_spec.rb")
                    || base.ends_with("_test.rb")
                    || base.starts_with("test_")
            }
            Self::Php => base.ends_with("Test.php"),
            Self::Swift => base.ends_with("Tests.swift") || base.ends_with("Test.swift"),
            Self::Kotlin => base.ends_with("Test.kt") || base.ends_with("Tests.kt"),
            Self::Zig => base.ends_with("_test.zig") || base.starts_with("test_"),
            Self::Lua => {
                base.ends_with("_spec.lua")
                    || base.ends_with("_test.lua")
                    || base.starts_with("test_")
            }
            Self::Bash => base.starts_with("test_") || base.ends_with("_test.sh"),
        }
    }
}

pub const ALL_SPECS: &[LangSpec] = &[
    LangSpec {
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
    },
    LangSpec {
        id: LangId::JavaScript,
        extensions: &[".js", ".jsx", ".mjs", ".cjs"],
        block_style: BlockStyle::Brace,
        import_kinds: &["import_statement"],
        header_kinds: &[],
        attr_kinds: &["decorator"],
        comment_kinds: &["comment"],
        string_kinds: &["string", "template_string", "regex"],
        ident_kinds: &["identifier", "property_identifier", "shorthand_property_identifier"],
        type_ident_kinds: &[],
    },
    LangSpec {
        id: LangId::C,
        extensions: &[".c", ".h"],
        block_style: BlockStyle::Brace,
        import_kinds: &["preproc_include"],
        header_kinds: &[],
        attr_kinds: &[],
        comment_kinds: &["comment"],
        string_kinds: &["string_literal", "char_literal", "system_lib_string"],
        ident_kinds: &["identifier", "field_identifier", "type_identifier"],
        type_ident_kinds: &["type_identifier"],
    },
    LangSpec {
        id: LangId::Cpp,
        extensions: &[".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
        block_style: BlockStyle::Brace,
        import_kinds: &["preproc_include", "using_declaration"],
        header_kinds: &[],
        attr_kinds: &["attribute_declaration"],
        comment_kinds: &["comment"],
        string_kinds: &["string_literal", "raw_string_literal", "char_literal", "system_lib_string"],
        ident_kinds: &["identifier", "field_identifier", "type_identifier", "namespace_identifier"],
        type_ident_kinds: &["type_identifier"],
    },
    LangSpec {
        id: LangId::Java,
        extensions: &[".java"],
        block_style: BlockStyle::Brace,
        import_kinds: &["import_declaration"],
        header_kinds: &["package_declaration"],
        attr_kinds: &["marker_annotation", "annotation"],
        comment_kinds: &["line_comment", "block_comment"],
        string_kinds: &["string_literal", "character_literal"],
        ident_kinds: &["identifier", "type_identifier"],
        type_ident_kinds: &["type_identifier"],
    },
    LangSpec {
        id: LangId::CSharp,
        extensions: &[".cs"],
        block_style: BlockStyle::Brace,
        import_kinds: &["using_directive"],
        header_kinds: &["file_scoped_namespace_declaration"],
        attr_kinds: &["attribute_list"],
        comment_kinds: &["comment"],
        string_kinds: &["string_literal", "verbatim_string_literal", "interpolated_string_expression", "character_literal"],
        ident_kinds: &["identifier"],
        type_ident_kinds: &[],
    },
    LangSpec {
        id: LangId::Ruby,
        extensions: &[".rb", ".rake"],
        block_style: BlockStyle::EndKeyword,
        import_kinds: &["call"], // filtered to require / require_relative
        header_kinds: &[],
        attr_kinds: &[],
        comment_kinds: &["comment"],
        string_kinds: &["string", "heredoc_body", "simple_symbol", "regex"],
        ident_kinds: &["identifier", "constant"],
        type_ident_kinds: &["constant"],
    },
    LangSpec {
        id: LangId::Php,
        extensions: &[".php"],
        block_style: BlockStyle::Brace,
        import_kinds: &["namespace_use_declaration"],
        header_kinds: &["namespace_definition", "php_tag"],
        attr_kinds: &["attribute_list"],
        comment_kinds: &["comment"],
        string_kinds: &["string", "encapsed_string", "heredoc", "nowdoc"],
        ident_kinds: &["name", "variable_name"],
        type_ident_kinds: &["named_type"],
    },
    LangSpec {
        id: LangId::Swift,
        extensions: &[".swift"],
        block_style: BlockStyle::Brace,
        import_kinds: &["import_declaration"],
        header_kinds: &[],
        attr_kinds: &["attribute"],
        comment_kinds: &["comment", "multiline_comment"],
        string_kinds: &["line_string_literal", "multi_line_string_literal"],
        ident_kinds: &["identifier", "simple_identifier", "type_identifier"],
        type_ident_kinds: &["type_identifier"],
    },
    LangSpec {
        id: LangId::Kotlin,
        extensions: &[".kt", ".kts"],
        block_style: BlockStyle::Brace,
        import_kinds: &["import_header", "import_list"],
        header_kinds: &["package_header"],
        attr_kinds: &["annotation"],
        comment_kinds: &["line_comment", "multiline_comment"],
        string_kinds: &["string_literal", "character_literal"],
        ident_kinds: &["identifier", "simple_identifier", "type_identifier"],
        type_ident_kinds: &["type_identifier"],
    },
    LangSpec {
        id: LangId::Zig,
        extensions: &[".zig"],
        block_style: BlockStyle::Brace,
        import_kinds: &[],
        header_kinds: &[],
        attr_kinds: &[],
        comment_kinds: &["comment", "doc_comment", "container_doc_comment"],
        string_kinds: &["string_literal", "multiline_string_literal", "character_literal"],
        ident_kinds: &["identifier"],
        type_ident_kinds: &[],
    },
    LangSpec {
        id: LangId::Lua,
        extensions: &[".lua"],
        block_style: BlockStyle::EndKeyword,
        import_kinds: &[],
        header_kinds: &[],
        attr_kinds: &[],
        comment_kinds: &["comment"],
        string_kinds: &["string"],
        ident_kinds: &["identifier"],
        type_ident_kinds: &[],
    },
    LangSpec {
        id: LangId::Bash,
        extensions: &[".sh", ".bash"],
        block_style: BlockStyle::Brace,
        import_kinds: &[],
        header_kinds: &[],
        attr_kinds: &[],
        comment_kinds: &["comment"],
        string_kinds: &["string", "raw_string", "heredoc_body"],
        ident_kinds: &["word", "variable_name"],
        type_ident_kinds: &[],
    },
];
