# layers *(Experimental)*

`layers` is an **experimental** local MCP server exploring whether scoped semantic slicing and post-edit verification can save tokens, turns, and wall-clock time when AI coding assistants work on large codebases.

> **Status:** Experimental research prototype — a discovery of possible savings, **not production-grade yet**.

Instead of dumping 1,000+ line files into an AI's context window, `layers` runs a hot background daemon (`layersd`) for your project. It returns a compact, inline-sized working slice of the functions, types, callers, and tests relevant to a task, and lets you verify native file edits with incremental type-checking and broken-caller expansion.

**Currently supported languages (focused experimental scope):**
- **TypeScript** — full TS `LanguageService` (incremental types, references, compiler rename, V8 coverage)
- **Go** — native `go/ast` + `go/types` daemon (`layers-go`: incremental types, compiler rename, `go test -coverprofile`)
- **Rust** — dedicated Tree-sitter graph (`layers-rs`) + `cargo check --message-format=json` diagnostics + `cargo test`

---

## When It Helps (and When It Doesn't)

| Good fit (`layers` can help) | Skip it (standard file tools are faster) |
|---|---|
| **Large files (500–5,500+ lines)** where reading whole files wastes tokens | **Small files (under ~400 lines)** — direct `read_file`/`edit_file` is simpler and cheaper |
| **Multi-file changes & unfamiliar code** where you need to trace callers, types, and tests across files | **Quick, known edits** — if you already know the exact file and line, `grep` + read/edit wins |
| **Wedge workflow** (`layers_slice` + minimal `layers_expand` for discovery, native `edit_file` for edits) | **Other languages** outside TypeScript, Go, and Rust |

---

## Current Benchmarks (Real-OSS Multi-File, Tier-1)

End-to-end multi-file feature & refactor tasks on real open-source repos with **zero file paths in the prompts** (`benchmarks/tasks-oss-multifile.json`, `Gemini Neon (Medium)`, **100% real compiler + unit test pass rate**), comparing **No MCP** (standard file tools) vs. **`layers` Wedge** (`layers_slice` + minimal `layers_expand` + native `edit_file`):

| Repo & Task (Lang) | No-MCP (5:1 Cost · Turns · Time) | `layers` Wedge (`expands`) | Delta vs No-MCP |
|---|---:|---:|---|
| **[`valyala/fasthttp`](https://github.com/valyala/fasthttp)** *(Go, 5,507L `header.go` + `http.go` + tests)* | `$0.4149` · 15t · 114s | **`$0.3316`** · **11t** · **82s** (`4`) | **`-20.1%` cost**, **`-26.7%` turns**, **`-28.1%` faster**, **`-33.5%` totalIn**, **`-12.2%` output** |
| **[`colinhacks/zod`](https://github.com/colinhacks/zod)** *(TS, 5,477L `types.ts` + error map + tests)* | `$0.2814` · 9t · 47s | `$0.2725` · 10t · 56s (`3`) | **`-3.2%` cost**, **`-9.6%` uncached**, **`-5.4%` totalIn** |
| **[`BurntSushi/ripgrep`](https://github.com/BurntSushi/ripgrep)** *(Rust, 4-file `grep-printer` stats refactor)* | `$0.4068` · 15t · 78s | `$0.4081` · **13t** · 81s (`5`) | **`-13.3%` turns**, **`-7.1%` uncached**, **`-4.5%` totalIn** |
| **3-Repo Aggregate** | **`$1.1031`** · 39t · 239s | **`$1.0122`** · **34t** · **219s** (`12`) | **`-8.2%` cost**, **`-11.5%` uncached**, **`-15.5%` totalIn**, **`-12.8%` turns**, **`-8.4%` faster** |

**Current takeaways & caveats:**
- **Biggest wins come from large multi-file discovery:** Multi-focal submodular slicing, cross-file `## EDIT FOOTPRINT` projection, structural branch/table folding, and compact inline slices (`≤ 1,950` tokens / `<8.6KB`, zero spill-to-disk) drove strong gains (e.g. `-20.1%` cost / `-28.1%` time on `fasthttp`; `-7.0%` cost / `-15.7%` totalIn on `zod`).
- **Offline 5-repo retrieval & compression benchmark** (3 Tier-1 repos + 2 unseen real OSS repos `honojs/hono` & `tidwall/gjson`): **100.0% file recall**, **100.0% term recall**, **6,742B avg slice size (-17.2%)**, **5/5 strictly inline (`<9KB`)**.
- **Use `--wedge` mode for lowest MCP overhead:** Passing `--wedge` (or `LAYERS_WEDGE=1`) exposes only the 3 Wedge tools (`layers_slice`, `layers_expand`, `layers_verify`), cutting MCP `tools/list` schema overhead by **-80.6%** (`9,076B → 1,759B`, saving ~21.9k raw / ~5.85k cached-equivalent tokens per 12-turn session). Default 7-tool mode is also compacted by **-25.8%**.
- **Use native `edit_file` for edits:** Using `layers` strictly for discovery/verification (the Wedge workflow) avoids the output-token overhead of sending edits through MCP.
- **Run-to-run variance exists:** These are single-model experimental measurements (`n=1` per round); multi-model, multi-run stability testing is still needed before calling this production-ready.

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

To allow one MCP server to handle multiple projects, pass `--allow-roots /path/a,/path/b`.

For the lowest token overhead (Wedge workflow: `layers_slice` + `layers_expand` + `layers_verify` with native `edit_file`), pass `--wedge` (or set `LAYERS_WEDGE=1`). To automatically hide tools (`tools: []`) on small or unsupported repos where direct `read_file`/`edit_file` is cheaper, also pass `--auto-gate` (or `LAYERS_AUTO_GATE=1`; threshold configurable via `--min-loc 400` / `LAYERS_MIN_LOC`):

```json
{
  "mcpServers": {
    "layers": {
      "command": "/path/to/layers/bin/layers-mcp",
      "args": ["--root", "/path/to/your/workspace", "--wedge", "--auto-gate"]
    }
  }
}
```

---

## MCP Tools

- **`layers_slice`** — Returns a compact, inline-sized, token-budgeted view (default 1,950 tokens / `<8.6KB`, zero spill-to-disk) powered by multi-focal query decomposition, graph-aware submodular knapsack packing, structural branch/table folding (`if/else if`, `switch/case`, Rust `match`, literal tables), cross-file `## EDIT FOOTPRINT` call-site snippets, small-parent sibling completion, referenced types, callee contracts, linked tests (with line counts & 6-line verbatim tails), callers, and git co-change hints.
- **`layers_expand`** — Targeted drill-down: full function bodies, file/symbol/repo outlines, full type definitions, paginated callers, shortest call path between functions, raw line ranges (including negative EOF tail ranges like `[-50, -1]`), symbol-aware `grep` (with automatic `±2` verbatim context lines for `≤ 10` matches), or **`mode="batch"`** (bundle up to 6 sub-expands in 1 call with cross-batch deduplication and `<8.8KB` inline clamping).
- **`layers_verify`** — Fast post-edit verification after native `edit_file`: refreshes edited files in the hot daemon, runs incremental type-checking (`tsc` / `go/types` / `cargo check`), auto-expands up to 5 broken external callers, and optionally runs targeted or full tests.
- **`layers_apply`** — Optional batched AST-addressed edit engine (patch, replace, create, delete, or add imports) with syntax check, auto-imports, typecheck, and broken-caller expansion.
- **`layers_refactor`** — Compiler-backed multi-file symbol rename on CPU (TypeScript and Go; disabled for Rust to prevent text-based corruption).
- **`layers_index_tests`** — Maps which tests cover which functions (V8 coverage for TS, `go test -coverprofile` for Go).
- **`layers_undo`** — Safely rolls back edits made by `layers_apply` or `layers_refactor` without overwriting external changes.
