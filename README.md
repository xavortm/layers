# layers

`layers` is a local MCP server that helps AI coding assistants work on large codebases without reading entire files.

Instead of dumping 1,000+ line files into an AI's context window, `layers` runs a fast background service (`layersd`) for your project. It sends the AI only the functions, types, callers, and tests it actually needs, lets it make targeted edits with automatic imports and type-checking, and handles multi-file renames cleanly.

**Supported languages (16):**
- **Full compiler-grade support** (types, references, incremental checks): TypeScript, Go, Python
- **Fast syntax-tree support** (via Rust Tree-sitter): Rust, JavaScript, C, C++, Java, C#, Ruby, PHP, Swift, Kotlin, Zig, Lua, Bash

---

## When to Use `layers`

| Good fit (`layers` helps) | Skip it (standard file tools are faster) |
|---|---|
| **Large files (500–5,500+ lines)** where reading the whole file wastes tokens | **Small files (under ~400 lines)** — reading a few small files directly is faster and cheaper |
| **Multi-file changes & unfamiliar code** where you need to trace callers, types, and tests across files | **Quick, known edits** — if you already know the exact file and line, `grep` + read/edit is simpler |
| **Native MCP mode** (parallel tool calls with no shell overhead) | **Other languages** outside the 16 supported ones |

---

## Benchmarks

![Input Token Savings vs. Standard (No MCP)](benchmarks/chart-token-savings.png)

![Multi-Metric Breakdown on Flagship Large Codebases](benchmarks/chart-multimetric.png)

Each benchmark compares standard file tools (**No MCP**) against **`layers`** side by side on `Gemini Hydrogen (Medium)`. Every run passed type-checking and tests (**100% pass rate**). Both wins and losses are shown below so you can see where `layers` actually helps and where regular tools are still better.

Raw data is in [benchmarks/](benchmarks/). To regenerate the charts, run:
```bash
uv run --with matplotlib --with numpy benchmarks/generate_chart.py
```

### 1. Large Multi-File Projects (1,000–1,900 lines/file)

| Project | Tasks | Metric | Standard (No MCP) | `layers` | Change |
|---|---|---|---:|---:|---:|
| **`enterprise-erp`** *(12,093 lines TS, 26 files)* | 3 multi-file tasks | Turns / Tool Calls | 21 / 38 | **18 / 16** | **-14.3% / -57.9%** |
| | | Uncached / Total Input Tokens | 99,649 / 419,571 | **71,518 / 264,420** | **-28.2% / -37.0%** *(up to -53%)* |
| **`go-erp`** *(8,089 lines Go, 1k–1.9k lines/file)* | 3 multi-file tasks | Turns | 19 | **17** | **-10.5%** |
| | | Uncached / Total Input Tokens | 105,083 / 438,782 | **81,650 / 314,943** | **-22.3% / -28.2%** *(up to -40%)* |

### 2. Large Open-Source Files (Read, Edit, and Test)

| Repo & Task | Mode | Turns | Tools | Uncached Input | Total Input | Time | Winner |
|---|---|---:|---:|---:|---:|---:|---|
| **[`valyala/fasthttp`](https://github.com/valyala/fasthttp)** *(5,507-line `header.go`, 100+ files — `Peek` + `HasHeader`)* | No MCP vs `layers` CLI | 12 → **7** (-41.7%) | 13 → **7** (-46.2%) | 42,848 → **35,162** (-17.9%) | 201,406 → **155,722** (-22.7%) | 38s → **33s** (-13.2%) | **`layers`** *(all 6 metrics)* |
| **[`colinhacks/zod`](https://github.com/colinhacks/zod)** *(5,477-line `src/types.ts` — `ZodString.noWhitespace`)* | No MCP vs `layers` MCP | 7 → 7 (0%) | 10 → 11 (+10%) | 35,679 → **30,151** (-15.5%) | 164,443 → **143,801** (-12.6%) | 34s → **29s** (-14.7%) | **`layers`** *(tokens & speed)* |
| **[`tidwall/gjson`](https://github.com/tidwall/gjson)** *(3,846-line `gjson.go` — `@count` modifier)* | No MCP vs `layers` MCP | 9 → **8** (-11.1%) | 14 → 15 (+7%) | 36,451 → **33,899** (-7.0%) | 172,024 → **171,834** (-0.1%) | 54s → 55s (+2%) | **`layers`** *(slight edge)* |

### 3. Where Standard Tools Won (Honest Losses)

| Repo & Task | Why standard tools won | Standard (No MCP) | `layers` | Change |
|---|---|---:|---:|---:|
| **Small files (~150 lines/file)** *(`ledger-api` + `task-engine`, 4 tasks)* | Reading small files in parallel is cheaper than calling `layers` tools | 27 turns / 100k uncached / 76s | 43 turns / 149k uncached / 129s | +59% turns / +49% uncached |
| **`enterprise-erp` `purchaseOrderRef`** *(5 files, exact paths given in prompt, CLI)* | Every file was already named; parallel read/edit beat sequential CLI calls | 9 turns / 35.8k uncached / 30s | 11 turns / 42.3k uncached / 42s | +22% turns / +18% uncached |
| **Unseen single-file CLI runs** *(`zod-number`, `fasthttp-IsSuccess`, before CLI fixes)* | CLI flag mismatches (`--ids` vs `--id`, `--help`) caused 2–5 extra retry turns *(since fixed in `src/cli.ts`)* | 7t / 29.6k & 6t / 25.8k | 13t / 48.3k & 8t / 38.4k | +49–63% uncached |

### 4. All 16 Languages (Single-File Benchmark)

![16-Language End-to-End Benchmark: layers MCP vs. No MCP](benchmarks/chart-languages.png)

Side-by-side single-file open-source tasks on `Gemini Hydrogen (Medium)` comparing standard tools (**No MCP**) vs. **`layers` MCP** across all 16 languages (raw data: [benchmarks/metrics-languages-mcp.json](benchmarks/metrics-languages-mcp.json), script: [benchmarks/collect-lang-mcp.mjs](benchmarks/collect-lang-mcp.mjs)).

Languages with local toolchains installed (`TypeScript`, `Go`, `Python`, `Rust`, `JavaScript`, `C`, `C++`, `Ruby`, `Swift`, `Lua`, `Bash`) were verified with their compiler/tests. The remaining 5 (`Java`, `C#`, `PHP`, `Kotlin`, `Zig`) were verified via syntax checks and diff review.

**Takeaway:** On quick single-file edits where the prompt already names the exact file, `layers` uses fewer total tokens in **4 of 16 languages** (and fewer uncached tokens in **6 of 16**: Rust, TypeScript, Java, PHP, C#, and Python). Standard tools win on the other 12 because MCP tool overhead adds up on short, direct edits. `layers` pays off most on **multi-file changes and large unfamiliar codebases** (Sections 1 and 2).

| Language | Repo & File | Turns (No→MCP) | Tools (No→MCP) | Uncached Input (No→MCP) | Total Input (No→MCP) | Total Δ | Time (No→MCP) |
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

**Requirements:**
- **Node.js 22+**
- **Go 1.22+** (for Go projects)
- **Rust** (to build the fast native parsers for Python and the 13 Tree-sitter languages; Python also has a built-in **Python 3.9+** fallback)

```bash
git clone https://github.com/xavortm/layers.git
cd layers
npm install
npm run build
npm test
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

- **`layers_slice`** — Returns a compact, token-budgeted view of the code you need to edit: relevant functions (automatically folding very long functions and trimming large classes), surrounding scope, types, callers, related tests, and files that often change together.
- **`layers_apply`** — Applies targeted edits to specific symbols (patch, replace, create, delete, or add imports), checks syntax, adds missing imports, runs incremental type-checking, and can optionally run related or full tests (`verify: "tests"` or `"tests_all"`).
- **`layers_refactor`** — Safely renames a symbol across multiple files using the language's compiler/analyzer.
- **`layers_expand`** — Lets the AI zoom in for more detail when needed: full function bodies, file or repo outlines, full type definitions, callers, shortest call path between functions, raw line ranges, or symbol-aware search (`grep`).
- **`layers_index_tests`** — Maps which tests cover which functions (using V8 coverage for TypeScript, `go test -coverprofile` for Go, and `sys.settrace` for Python) so `layers` knows which tests to show and run.
- **`layers_undo`** — Safely rolls back edits made by `layers` without overwriting changes made outside of it.
