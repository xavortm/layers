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

### 4. All 16 Languages — End-to-End `layers` MCP vs. No MCP

![16-Language End-to-End Benchmark: layers MCP vs. No MCP](benchmarks/chart-languages.png)

Isolated side-by-side single-file OSS tasks on `Gemini Hydrogen (Medium)` comparing standard tools (**No MCP**) vs. **`layers` MCP** across all 16 supported languages (raw JSON: [benchmarks/metrics-languages-mcp.json](benchmarks/metrics-languages-mcp.json), collector: [benchmarks/collect-lang-mcp.mjs](benchmarks/collect-lang-mcp.mjs)). All languages with local toolchains installed (`TypeScript`, `Go`, `Python`, `Rust`, `JavaScript`, `C`, `C++`, `Ruby`, `Swift`, `Lua`, `Bash`) passed compiler/syntax/test verification; languages without a local compiler installed (`Java`, `C#`, `PHP`, `Kotlin`, `Zig`) were verified via AST syntax validation and diff review.

**Key takeaway:** On quick single-file edits where the prompt already names the exact file, `layers` MCP wins in **4/16 languages on total input** (**6/16 on uncached input** — Rust, TypeScript, Java, PHP, C#, Python), while standard `grep` + ranged `read_file` + `edit_file` wins on the other 12/16 because lazy MCP schema loading + slice/apply round-trips cost more than a 6–12 turn direct edit. `layers` earns its keep on **multi-file refactors & unfamiliar large codebases** (Sections 1–2 above), not quick single-file named-path edits.

| Language | OSS Repo & Target File | Turns (No→MCP) | Tools (No→MCP) | Uncached Input (No→MCP) | Total Input (No→MCP) | Total Δ | Time (No→MCP) |
|---|---|---:|---:|---:|---:|---:|---:|
| **Rust** | `BurntSushi/ripgrep` (`defs.rs`, 8,154L) | 11 → **9** | 12 → 15 | 40.9k → **37.5k** (-8.3%) | 182k → **147k** | **-19.4%** | 25s → 28s |
| **TypeScript** | `colinhacks/zod` (`types.ts`, 5,477L) | 7 → 7 | 10 → 11 | 35.7k → **30.2k** (-15.5%) | 164k → **144k** | **-12.6%** | 34s → **29s** |
| **Java** | `google/gson` (`Gson.java`, 1,289L) | 14 → **12** | 13 → 13 | 46.7k → **41.2k** (-11.7%) | 200k → **190k** | **-4.9%** | 26s → **25s** |
| **PHP** | `Seldaek/monolog` (`Logger.php`, 827L) | 17 → **13** | 17 → **15** | 49.4k → **40.5k** (-17.9%) | 205k → **201k** | **-2.3%** | 28s → **25s** |
| **Python** | `pallets/flask` (`app.py`, 1,687L) | 12 → **11** | 11 → 14 | 39.2k → **38.4k** (-2.0%) | 136k → 170k | +24.8% | 24s → **23s** |
| **JavaScript** | `expressjs/express` (`application.js`, 640L) | 8 → 8 | 7 → 9 | 26.8k → 30.1k (+12.4%) | 78k → 99k | +27.6% | 16s → 19s |
| **Zig** | `zigtools/zls` (`analysis.zig`, 7,052L) | 12 → 12 | 11 → 14 | 38.7k → 39.6k (+2.5%) | 149k → 194k | +30.2% | 32s → **31s** |
| **Kotlin** | `square/okhttp` (`HttpUrl.kt`, 1,816L) | 13 → 13 | 12 → 14 | 43.3k → 46.7k (+7.9%) | 163k → 224k | +37.3% | 33s → **29s** |
| **C#** | `Newtonsoft.Json` (`JToken.cs`, 2,863L) | 11 → 12 | 11 → 14 | 40.3k → **34.4k** (-14.6%) | 117k → 163k | +39.2% | 20s → 26s |
| **Swift** | `Alamofire/Alamofire` (`Session.swift`, 1,441L) | 9 → 12 | 8 → 13 | 34.4k → 44.8k (+30.3%) | 120k → 174k | +45.2% | 39s → 49s |
| **Lua** | `lunarmodules/Penlight` (`xml.lua`, 1,185L) | 7 → 8 | 6 → 9 | 25.0k → 28.5k (+14.0%) | 68k → 99k | +45.5% | 15s → 16s |
| **Go** | `valyala/fasthttp` (`header.go`, 5,507L) | 22 → **21** | 26 → 28 | 63.3k → 89.4k (+41.2%) | 406k → 632k | +55.4% | 75s → 97s |
| **Bash** | `nvm-sh/nvm` (`nvm.sh`, 8,240L) | 12 → 14 | 12 → 18 | 36.2k → 42.4k (+17.2%) | 144k → 238k | +65.2% | 25s → 32s |
| **C++** | `nlohmann/json` (`json.hpp`, 8,839L) | 7 → 10 | 6 → 14 | 24.4k → 34.7k (+42.4%) | 70k → 133k | +91.7% | 13s → 24s |
| **C** | `libuv/libuv` (`core.c`, 2,210L) | 6 → 9 | 7 → 11 | 21.7k → 32.4k (+49.1%) | 57k → 120k | +111.6% | 10s → 24s |
| **Ruby** | `sinatra/sinatra` (`base.rb`, 2,171L) | 11 → 20 | 13 → 22 | 29.7k → 50.7k (+70.5%) | 123k → 325k | +164.7% | 26s → 41s |

---

## Setup

Requires **Node.js 22+**, **Go 1.22+** (for Go repos), and **Rust** (for the native `layers-py` and 13-language `layers-any` Tree-sitter binaries; `layers-py` also has a zero-dep **Python 3.9+** fallback).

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
