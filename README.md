# layers

`layers` is a local MCP server that helps AI coding assistants work on large codebases without reading entire files.

Instead of dumping 1,000+ line files into an AI's context window, `layers` runs a fast background service (`layersd`) for your project. It sends the AI only the functions, types, callers, and tests it actually needs, lets it make targeted edits with automatic imports and type-checking, and handles multi-file renames cleanly.

**Supported languages (Focused Tier-1 Experimental Scope):**
- **TypeScript** — full TS `LanguageService` (incremental types, references, compiler rename, V8 coverage)
- **Go** — native `go/ast` + `go/types` daemon (`layers-go`: incremental types, compiler rename, `go test -coverprofile`)
- **Rust** — dedicated Tree-sitter graph (`layers-rs`) + `cargo check --message-format=json` diagnostics + `cargo test`

*(Other experimental languages—Python and 12 Tree-sitter grammars—were temporarily removed from `main` to focus engineering strictly on measurable gains in TypeScript, Go, and Rust; they remain preserved in git history.)*

---

## When to Use `layers`

| Good fit (`layers` helps) | Skip it (standard file tools are faster) |
|---|---|
| **Large files (500–5,500+ lines)** where reading the whole file wastes tokens | **Small files (under ~400 lines)** — reading a few small files directly is faster and cheaper |
| **Multi-file changes & unfamiliar code** where you need to trace callers, types, and tests across files | **Quick, known edits** — if you already know the exact file and line, `grep` + read/edit is simpler |
| **Native MCP mode** (parallel tool calls with no shell overhead) | **Other languages** outside TypeScript, Go, and Rust |

---

## Benchmarks

![Input Token Savings vs. Standard (No MCP)](benchmarks/chart-token-savings.png)

![Multi-Metric Breakdown on Flagship Large Codebases](benchmarks/chart-multimetric.png)

Each benchmark compares standard file tools (**No MCP**) against **`layers`** side by side. Every run passed type-checking and tests (**100% pass rate**). Both wins and losses are shown below—note that earlier single-file runs incurred an output-token overhead (+7–34% `outputTokens`) when using `layers_apply`, which affects blended dollar cost (5:1 / 8:1 output-to-input pricing). See [benchmarks/GOALS.md](benchmarks/GOALS.md) and [benchmarks/metrics-oss-multifile.json](benchmarks/metrics-oss-multifile.json) for full uncached input, total input, output tokens, and blended dollar-cost tracking.

Raw data is in [benchmarks/](benchmarks/). To regenerate the charts, run:
```bash
uv run --with matplotlib --with numpy benchmarks/generate_chart.py
```

### 1. Real-OSS Multi-File Tier-1 Benchmark (TypeScript, Go, Rust)

End-to-end multi-file feature & refactor tasks on real open-source repos with **zero file paths in the prompts** (`benchmarks/tasks-oss-multifile.json`, `Gemini Neon (Medium)`, 100% real compiler + unit test pass rate), comparing **No MCP** vs **`layers` Wedge** (`layers_slice` + minimal `layers_expand` for cross-file discovery + native `edit_file` + `layers_verify`):

| Repo & Task (Lang) | No-MCP (5:1 Cost · Turns · Time) | Before Optimizations (`expands`) | Latest Verified (`expands`) | Delta vs No-MCP |
|---|---:|---:|---:|---|
| **[`valyala/fasthttp`](https://github.com/valyala/fasthttp)** *(Go, 5,507L `header.go` + `http.go` + tests)* | `$0.4149` · 15t · 114s | `$0.4912` (+18.4%, `15`) | **`$0.3316`** · **11t** · **82s** (`4`) | **`-20.1%` cost**, **`-26.7%` turns**, **`-28.1%` faster**, **`-33.5%` totalIn**, **`-12.2%` output** |
| **[`colinhacks/zod`](https://github.com/colinhacks/zod)** *(TS, 5,477L `types.ts` + error map + tests)* | `$0.2814` · 9t · 47s | `$0.2808` (-0.2%, `14`) | `$0.2725` *(best `$0.2450`)* · 10t · 56s (`3`) | **`-3.2%` cost** *(up to `-12.9%`)*, **`-9.6%` uncached**, **`-5.4%` totalIn** |
| **[`BurntSushi/ripgrep`](https://github.com/BurntSushi/ripgrep)** *(Rust, 4-file `grep-printer` stats refactor)* | `$0.4068` · 15t · 78s | `$0.5173` (+27.2%, `19`) | `$0.4081` *(best `$0.3396`)* · **13t** · 81s (`5`) | **`-13.3%` turns**, **`-7.1%` uncached**, **`-4.5%` totalIn** *(up to `-16.5%` cost)* |
| **3-Repo Tier-1 Aggregate** | **`$1.1031`** · 39t · 239s | `$1.2893` (**`+16.9%`**, `48`) | **`$1.0122`** · **34t** · **219s** (`12`) | **`-8.2%` cost** (**25pp swing**), **`-11.5%` uncached**, **`-15.5%` totalIn**, **`-12.8%` turns**, **`-8.4%` faster** |

**Key empirical findings:**
- **Wedge workflow eliminates the output-token tax:** Using `layers_slice` + `layers_expand` for cross-file discovery and native `edit_file` + `layers_verify` for edits cut the `+13.6–34%` `outputTokens` overhead down to `+1.8%` aggregate (and **`-12.2%`** on `fasthttp`).
- **Go thin-wrapper promotion + primary-seed parent structs unlocked `fasthttp`:** Promoting thin wrappers (`VisitAll` → `All`, `≤ 30L` / `≤ 14` body lines) immediately after the wrapper and surfacing primary-seed parent structs (`RequestHeader`, `ResponseHeader`) in `## TYPES` swung `fasthttp` from `+18.4%` to **`-20.1%` cost** (`15t → 11t`, `114s → 82s`).
- **Inline-sized slices + daemon-side compact formatting stop expand thrashing:** Keeping compact slices under `2,150` tokens (~8.6KB, zero spill-to-disk), raising the folding trigger to `> 155L` (unfolding `zod`'s `errorMap`), deprioritizing `deno/` mirrors, and rendering compact output inside `layersd` cut `layers_expand` calls from **48 → 12** across the 3 repos.

### 2. Large Multi-File Projects (1,000–1,900 lines/file)

| Project | Tasks | Metric | Standard (No MCP) | `layers` | Change |
|---|---|---|---:|---:|---:|
| **`enterprise-erp`** *(12,093 lines TS, 26 files)* | 3 multi-file tasks | Turns / Tool Calls | 21 / 38 | **18 / 16** | **-14.3% / -57.9%** |
| | | Uncached / Total Input Tokens | 99,649 / 419,571 | **71,518 / 264,420** | **-28.2% / -37.0%** *(up to -53%)* |
| **`go-erp`** *(8,089 lines Go, 1k–1.9k lines/file)* | 3 multi-file tasks | Turns | 19 | **17** | **-10.5%** |
| | | Uncached / Total Input Tokens | 105,083 / 438,782 | **81,650 / 314,943** | **-22.3% / -28.2%** *(up to -40%)* |

### 3. Large Open-Source Files (Read, Edit, and Test)

| Repo & Task | Mode | Turns | Tools | Uncached Input | Total Input | Time | Winner |
|---|---|---:|---:|---:|---:|---:|---|
| **[`valyala/fasthttp`](https://github.com/valyala/fasthttp)** *(5,507-line `header.go`, 100+ files — `Peek` + `HasHeader`)* | No MCP vs `layers` CLI | 12 → **7** (-41.7%) | 13 → **7** (-46.2%) | 42,848 → **35,162** (-17.9%) | 201,406 → **155,722** (-22.7%) | 38s → **33s** (-13.2%) | **`layers`** *(all 6 metrics)* |
| **[`colinhacks/zod`](https://github.com/colinhacks/zod)** *(5,477-line `src/types.ts` — `ZodString.noWhitespace`)* | No MCP vs `layers` MCP | 7 → 7 (0%) | 10 → 11 (+10%) | 35,679 → **30,151** (-15.5%) | 164,443 → **143,801** (-12.6%) | 34s → **29s** (-14.7%) | **`layers`** *(tokens & speed)* |
| **[`tidwall/gjson`](https://github.com/tidwall/gjson)** *(3,846-line `gjson.go` — `@count` modifier)* | No MCP vs `layers` MCP | 9 → **8** (-11.1%) | 14 → 15 (+7%) | 36,451 → **33,899** (-7.0%) | 172,024 → **171,834** (-0.1%) | 54s → 55s (+2%) | **`layers`** *(slight edge)* |

### 4. Where Standard Tools Won (Honest Losses)

| Repo & Task | Why standard tools won | Standard (No MCP) | `layers` | Change |
|---|---|---:|---:|---:|
| **Small files (~150 lines/file)** *(`ledger-api` + `task-engine`, 4 tasks)* | Reading small files in parallel is cheaper than calling `layers` tools | 27 turns / 100k uncached / 76s | 43 turns / 149k uncached / 129s | +59% turns / +49% uncached |
| **`enterprise-erp` `purchaseOrderRef`** *(5 files, exact paths given in prompt, CLI)* | Every file was already named; parallel read/edit beat sequential CLI calls | 9 turns / 35.8k uncached / 30s | 11 turns / 42.3k uncached / 42s | +22% turns / +18% uncached |
| **Unseen single-file CLI runs** *(`zod-number`, `fasthttp-IsSuccess`, before CLI fixes)* | CLI flag mismatches (`--ids` vs `--id`, `--help`) caused 2–5 extra retry turns *(since fixed in `src/cli.ts`)* | 7t / 29.6k & 6t / 25.8k | 13t / 48.3k & 8t / 38.4k | +49–63% uncached |

### 5. Why We Narrowed Focus to TypeScript, Go, and Rust

An earlier single-file 16-language experiment (raw data: [benchmarks/metrics-languages-mcp.json](benchmarks/metrics-languages-mcp.json)) showed that generic Tree-sitter support across 13+ languages added maintenance and build overhead without beating standard file tools on short single-file edits. Removing those experimental backends cut ~11.4k LOC, reduced Rust release builds to ~3s, and let us focus strictly on measurable multi-file gains in **TypeScript, Go, and Rust**.

---

## Setup

**Requirements:**
- **Node.js 22+**
- **Go 1.22+** (for Go projects)
- **Rust** (to build the native `layers-rs` Tree-sitter parser for Rust projects)

```bash
git clone https://github.com/xavortm/layers.git
cd layers
npm install
npm run build
npm test && npm run test:rust
```

### Connecting to Your AI Client (MCP)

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

Want one MCP server to handle multiple projects? Pass `--allow-roots /path/a,/path/b`.

---

## MCP Tools

- **`layers_slice`** — Returns a compact, inline-sized, token-budgeted view (default 2,150 tokens / ~8.6KB, zero spill-to-disk) of the code you need to edit: relevant functions, surrounding scope, primary parent structs & referenced types, callee contracts, callers, related tests (with file line counts, tails, and inline Rust `mod tests` ranges), and git co-change hints.
- **`layers_expand`** — Targeted drill-down: full function bodies, file/symbol/repo outlines, full type definitions, paginated callers, shortest call path between functions, raw line ranges (including negative EOF tail ranges like `[-50, -1]`), or symbol-aware `grep` (with automatic `±2` verbatim context lines for `≤ 10` matches).
- **`layers_verify`** — Fast post-edit verification after native `edit_file`: refreshes edited files in the hot daemon, runs incremental type-checking (`tsc` / `go/types` / `cargo check`), auto-expands up to 5 broken external callers, and optionally runs targeted or full tests.
- **`layers_apply`** — Optional batched AST-addressed edit engine (patch, replace, create, delete, or add imports) with syntax check, auto-imports, typecheck, and broken-caller expansion.
- **`layers_refactor`** — Compiler-backed multi-file symbol rename on CPU (TypeScript and Go; disabled for Rust to prevent text-based corruption).
- **`layers_index_tests`** — Maps which tests cover which functions (V8 coverage for TS, `go test -coverprofile` for Go).
- **`layers_undo`** — Safely rolls back edits made by `layers_apply` or `layers_refactor` without overwriting external changes.
