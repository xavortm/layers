# layers

A local **MCP server + hot polyglot language daemon (`layersd`)** supporting **16 languages**: dedicated compiler-grade backends for **TypeScript, Go, and Python**, plus a native Rust Tree-sitter engine for **Rust, JavaScript, C, C++, Java, C#, Ruby, PHP, Swift, Kotlin, Zig, Lua, and Bash**.

Instead of feeding LLMs entire 1,000+ line files, `layers` keeps a resident AST + type-checker daemon per workspace (polyglot-ready) and serves token-budgeted symbol slices (with BM25F + exact/paired identifier search + hub-discounted Personalized PageRank + intra-symbol folding), AST outlines/skeletons, within-symbol targeted patches, auto-imports, incremental typechecks, targeted test runs, and CPU-side multi-file renames.

---

## When to Use `layers` (Honest Guide)

| Best Fit (`layers` wins) | Skip It (standard `read_file` / `edit_file` wins) |
|---|---|
| **Large files (500–5,500+ LOC)** where you need to understand & edit symbols without reading huge files | **Small files (<400 LOC)** — reading 2–4 small files in parallel is faster and cheaper |
| **Multi-file refactors & dependency chasing** (callers, types, implementations, tests across many files) | **Exact file + line already known** for a quick 1–2 file edit via `grep` + ranged `read_file` |
| **Native MCP mode** (parallel tool calls, zero shell quoting overhead) | **Unsupported languages** (16 languages currently supported) |

---

## Benchmarks

![Input Token Savings vs. Standard (No MCP)](benchmarks/chart-token-savings.png)

![Multi-Metric Breakdown on Flagship Large Codebases](benchmarks/chart-multimetric.png)

All runs are isolated side-by-side comparisons on `Gemini Hydrogen (Medium)` with **100% pass rate** (typecheck + tests). We keep **both wins and losses** so you can see where `layers` helps and where standard tools (no MCP) are still better. Raw JSON data lives in [benchmarks/](benchmarks/) (reproduce chart: `uv run --with matplotlib --with numpy benchmarks/generate_chart.py`).

### 1. Multi-File Large Repos (1,000–1,900 LOC/file)

| Suite | Tasks | Metric | No MCP (Standard) | `layers` | Delta |
|---|---|---|---:|---:|---:|
| **`enterprise-erp`** *(12,093 LOC TS, 26 files)* | 3 multi-file tasks | Turns / Tool Calls | 21 / 38 | **18 / 16** | **-14.3% / -57.9%** |
| | | Uncached / Total Input | 99,649 / 419,571 | **71,518 / 264,420** | **-28.2% / -37.0%** *(up to -53%)* |
| **`go-erp`** *(8,089 LOC Go, 1k–1.9k LOC/file)* | 3 multi-file tasks | Turns | 19 | **17** | **-10.5%** |
| | | Uncached / Total Input | 105,083 / 438,782 | **81,650 / 314,943** | **-22.3% / -28.2%** *(up to -40%)* |

### 2. Real Open-Source Large Files (Understand + Edit + Test)

| Repo & Task | Mode | Turns | Tools | Uncached Input | Total Input | Time | Winner |
|---|---|---:|---:|---:|---:|---:|---|
| **[`valyala/fasthttp`](https://github.com/valyala/fasthttp)** *(5,507L `header.go`, 100+ files — `Peek` + `HasHeader`)* | No MCP vs `layers` CLI | 12 → **7** (-41.7%) | 13 → **7** (-46.2%) | 42,848 → **35,162** (-17.9%) | 201,406 → **155,722** (-22.7%) | 38s → **33s** (-13.2%) | **`layers`** *(all 6 metrics)* |
| **[`colinhacks/zod`](https://github.com/colinhacks/zod)** *(5,477L `src/types.ts` — `ZodString.noWhitespace`)* | No MCP vs `layers` MCP | 7 → 7 (0%) | 10 → 11 (+10%) | 35,679 → **30,151** (-15.5%) | 164,443 → **143,801** (-12.6%) | 34s → **29s** (-14.7%) | **`layers`** *(tokens & speed)* |
| **[`tidwall/gjson`](https://github.com/tidwall/gjson)** *(3,846L `gjson.go` — `@count` modifier)* | No MCP vs `layers` MCP | 9 → **8** (-11.1%) | 14 → 15 (+7%) | 36,451 → **33,899** (-7.0%) | 172,024 → **171,834** (-0.1%) | 54s → 55s (+2%) | **`layers`** *(slight edge)* |

### 3. Where Standard Tools (No MCP) Won (Honest Losses)

| Repo & Task | Why No MCP Won | No MCP (Standard) | `layers` | Delta |
|---|---|---:|---:|---:|
| **Small files (~150 LOC/file)** *(`ledger-api` + `task-engine`, 4 tasks)* | Reading small files in parallel is cheaper than slice/tool round-trips | 27 turns / 100k uncached / 76s | 43 turns / 149k uncached / 129s | +59% turns / +49% uncached |
| **`enterprise-erp` `purchaseOrderRef`** *(5 files, exact paths named in prompt, CLI)* | Prompt already named every file; parallel `read_file` + `edit_file` beat sequential shell CLI | 9 turns / 35.8k uncached / 30s | 11 turns / 42.3k uncached / 42s | +22% turns / +18% uncached |
| **Unseen single-file CLI runs** *(`zod-number`, `fasthttp-IsSuccess`, pre-CLI-fix)* | CLI flag friction (`--ids` vs `--id`, `--help`) cost 2–5 retry turns *(fixed in `src/cli.ts`)* | 7t / 29.6k & 6t / 25.8k | 13t / 48.3k & 8t / 38.4k | +49–63% uncached |

---

## Setup

Requires **Node.js 22+** (and **Go 1.22+** for Go repos; **Rust** for the native `layers-py` binary with automatic zero-dep **Python 3.9+** fallback, plus Python for running tests/coverage).

```bash
git clone https://github.com/xavortm/layers.git
cd layers
npm install
npm run build
npm test
```

### MCP Configuration

Add `layers-mcp` to your MCP client (Antigravity, Claude Code, Cursor, etc.):

```json
{
  "mcpServers": {
    "layers": {
      "command": "/path/to/layers/bin/layers-mcp",
      "args": ["--root", "/path/to/your/workspace"]
    }
  }
}
```

Use `--allow-roots /path/a,/path/b` to allow a single MCP server to serve multiple workspaces.

---

## MCP Tools

- **`layers_slice`** — Token-budgeted working slice: editable symbol bodies (auto-folding giant >90-line functions & skeletonizing oversized containers), enclosing scope, referenced types, callee contracts, linked tests, callers, git co-change hints, and `exclude_ids`.
- **`layers_apply`** — Batched AST-addressed edits (`patch` with single-hunk shorthand or multi-hunk `edits`, `replace`, `create`, `delete`, `import`) with syntax validation, auto-imports, incremental typecheck, and optional `verify: "tests" | "tests_all"`.
- **`layers_refactor`** — Compiler-grade multi-file symbol rename on CPU.
- **`layers_expand`** — Escape hatch for symbol bodies (scope-deduplicated), AST `outline` (file, container, or workspace RepoMap), full types, callers, shortest call path, raw line ranges, or symbol-annotated workspace `grep`.
- **`layers_index_tests`** — Builds a dynamic `symbol -> test` map via V8 coverage (TS), `go test -coverprofile` (Go), or `sys.settrace` (Python).
- **`layers_undo`** — Restores pre-edit snapshots safely without clobbering external edits.
