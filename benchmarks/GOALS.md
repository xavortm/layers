# `layers` — Goals to Beat (Focused Wedge & PMF Gate)

> **Scope rule:** Focus strictly on `layers`'s highest-leverage strengths (**large, multi-file real-OSS codebases** in Tier-1 languages: TypeScript, Go, Python, Rust) and fix the exact bottlenecks proven by the 3-arm benchmark. Do **not** expand scope (no Windows pipes, no 18-binary release matrix, no patching all 13 Tree-sitter languages) until the **Exit Gate** below is beaten.

---

## 1. The Exit Gate (Must Beat to Unlock Public Beta)

Run the 4-repo real-OSS multi-file benchmark (`benchmarks/tasks-oss-multifile.json`, zero file paths in prompts, 100% real compiler + test pass rate):

| Metric | Current `No-MCP` Baseline | Current `layers-full` | Current `layers-wedge` | **Target to Beat** |
|---|---:|---:|---:|---|
| **Pass Rate** | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) | **4/4 (100%)** |
| **Blended Dollar Cost (5:1)** | **`$1.5620`** | `$1.7119` (+9.6%) | `$1.6744` (+7.2%) | **`≤ $1.3277` (≥ -15.0% vs No-MCP)** |
| **Blended Dollar Cost (8:1)** | **`$0.7850`** | `$0.8657` (+10.3%) | `$0.8461` (+7.8%) | **`≤ $0.6673` (≥ -15.0% vs No-MCP)** |
| **Uncached Input Tokens** | `221,336` | `223,239` (+0.9%) | `220,287` (-0.5%) | **`≤ 166,000` (≥ -25.0% vs No-MCP)** |
| **Total Input Tokens** | `1,426,874` | `1,665,364` (+16.7%) | `1,619,231` (+13.5%) | **`≤ 1,140,000` (≥ -20.0% vs No-MCP)** |
| **Output Tokens** | `35,763` | `40,642` (+13.6%) | `39,590` (+10.7%) | **`≤ 35,763` (≤ 0% vs No-MCP)** |
| **Turns** | `50` | `53` (+6.0%) | `55` (+10.0%) | **`≤ 42` (≥ -15% vs No-MCP)** |
| **Wall-Clock Time** | `331.0s` | `369.0s` (+11.5%) | `359.0s` (+8.5%) | **`≤ 310.0s` (faster than No-MCP)** |
| **`layers_expand` Calls** | `0` | `70` (17.5/task) | `57` (14.3/task) | **`≤ 16` (≤ 4/task)** |

### Per-Repo Baseline to Beat (`benchmarks/metrics-oss-multifile.json`, `Gemini Neon (Medium)`)

| Task (`Repo`, Lang) | No-MCP Cost (5:1) | Full Cost Δ (`expands`) | Wedge Cost Δ (`expands`) | Per-Repo Target |
|---|---:|---:|---:|---|
| **`zod-slug-validation`** (`colinhacks/zod`, TS) | `$0.2814` · 9t · 47s | +13.0% (`19`) | -0.2% (`14`) | **`≤ $0.239` (-15%+)**, `≤ 4` expands |
| **`fasthttp-header-helpers`** (`valyala/fasthttp`, Go) | `$0.4149` · 15t · 114s | -0.6% (`14`) | +18.4% (`15`) | **`≤ $0.353` (-15%+)**, `≤ 4` expands |
| **`flask-strict-blueprint-endpoints`** (`pallets/flask`, Py) | `$0.4589` · 11t · 92s | +2.4% (`12`) | **-16.1%** (`9`) | **Keep `≤ $0.385` (-16%+)**, `≤ 3` expands |
| **`ripgrep-printer-max-line-stat`** (`BurntSushi/ripgrep`, Rust) | `$0.4068` · 15t · 78s | +25.8% (`25`) | +27.2% (`19`) | **`≤ $0.346` (-15%+)**, `≤ 4` expands |

*(Once passing at `n=1`, verify stability with `n ≥ 3` runs and at least 2 models.)*

---

## 2. Prioritized Engineering Goals (Strict Scope)

### Goal 1 — Eliminate `layers_expand` Thrashing (Highest ROI)
Agents previously burned **12–25 `layers_expand` calls per task** (`ripgrep`: 25, `zod`: 19, `fasthttp`: 14, `flask`: 12) because `layers_slice` over-folded, spilled to disk, and dropped cross-file context:
- [x] **Fix `slicer.ts` over-folding, scope bloat & inline spill caps** (`src/slicer.ts`): compacted verbose multi-line import/`use` blocks in `enclosing_scope`, raised folding threshold to `>140L`, added `expand(mode="raw", file=..., range=[start, end])` hints for `>150L` methods, capped compact slices/outlines/bodies to stay inline (<10KB, zero spill-to-disk), added regex support + source-dir prioritization in `grep`, and added thin-wrapper callee promotion (e.g. `VisitAll` → `All`).
- [x] **Fix live slicer bugs**:
  - Stopped callers from leaking into `## CALLEES (contracts)`.
  - Stopped duplicating `## TYPES` inside `## CALLEES (contracts)`.
  - Fixed `layers_slice` caller counts to use `getMergedCallers` (accurate totals + `...`).
  - Fixed `fileFilter` in `src/indexer.ts` and `src/semantic.ts` so filtering happens **before** top-K truncation.
- [x] **Fix Go & Rust navigation blindspots**:
  - Fixed non-deterministic `expand(mode="callers")` pagination (stable sort by `file`, `line`, `id`).
  - Indexed individual identifiers in Go non-`iota` grouped `const (...)` / `var (...)` blocks (`go/layers-go/index.go`), plus added RPC `defer recover()` and 30s `go list` timeout (`go/layers-go/main.go`).
  - Inspected `ripgrep` transcripts and fixed Rust `layers-any` cross-file method resolution (`method_by_short_name` in `rust/layers-any/src/workspace.rs`) so `Stats::add_matched_lines` resolves all 3 printer sinks (`StandardSink`, `SummarySink`, `JSONSink`) in 1 shot.

### Goal 2 — Eliminate the `+10–34%` `outputTokens` Tax & Nail the Wedge
- [x] **Double down on the Wedge workflow** (`layers_slice` + minimal `layers_expand` + native `edit_file` + `layers_verify`).
- [x] **Add fast post-edit `layers_verify`** (`src/editor.ts`, `src/daemon.ts`, `src/client.ts`, `src/mcp-server.ts`) for instant incremental diagnostics + broken external caller auto-expansion + optional targeted tests after native `edit_file`.
- [x] **Complete MCP tool schemas** (`src/mcp-server.ts`): added full JSON schema properties for `layers_apply.edits.items` and descriptions for all 13 `layers_expand` parameters.

### Goal 3 — Day-1 Safety, Honesty & Real-Repo Hygiene (Pre-Public-Beta)
- [x] **Add `LICENSE`** (MIT) + `"license": "MIT"` and aligned version `0.2.0` in `package.json`.
- [x] **Fix `/tmp/layersd` security leak** (`src/daemon.ts`, `src/editor.ts`, `src/client.ts`): scoped state dir to `XDG_RUNTIME_DIR/layersd` or `layersd-${uid}` with `0o700` dir and `0o600` snapshots/pid/socket.
- [x] **Disable unsafe Tree-sitter rename** (`src/universal-backend.ts`): restricted `layers_refactor` to compiler-backed TS/Go/Python.
- [x] **Stop fake `passed: true`** in `UniversalBackend.runTests` (`src/universal-backend.ts`): returns `passed: false, unverified: true` when no native test runner matched.
- [x] **Add `.gitignore` parsing** (`createWorkspaceIgnoreMatcher` in `src/util.ts`), raised discovery cap from 500 to 10,000, and stopped dropping `.js` in default-`tsconfig` mixed TS+JS repos (`src/router.ts`).
- [x] **Migrate `src/mcp-server.ts` to `@modelcontextprotocol/sdk`**: supports `2025-03-26`, `roots/list`, `readOnlyHint`/`destructiveHint` annotations, and stops auto-indexing `process.cwd()` on `initialize`.
- [x] **Fix `layers status` auto-starting daemon** (`src/cli.ts`) and `SubwordVectorIndex` tombstone leak (`freeSlots` reuse in `src/semantic.ts`).
- [x] **Honesty scrub in `README.md`**: labeled Tier 1 (TS, Go, Rust) vs Tier 2 Beta clearly, removed "Full compiler-grade Python", and noted `outputTokens` / blended dollar-cost tracking.

### Verified Tier-1 Benchmark Progress (TS + Go + Rust, `Gemini Neon (Medium)`, 100% Pass Rate)

| Task (`Repo`, Lang) | Orig No-MCP (5:1) | Before Wedge (5:1, `expands`) | After Wedge (5:1, `expands`) | Delta vs Orig No-MCP |
|---|---:|---:|---:|---:|
| **`zod-slug-validation`** (`colinhacks/zod`, TS) | `$0.2814` · 9t · 47s | `$0.2808` (-0.2%, `14`) | `$0.2725` *(best `$0.2450`)* · 10t · 56s (`3`) | **`-3.2%` cost** *(up to `-12.9%`)*, **`-9.6%` uncached**, **`3` expands** |
| **`fasthttp-header-helpers`** (`valyala/fasthttp`, Go) | `$0.4149` · 15t · 114s | `$0.4912` (+18.4%, `15`) | **`$0.3316`** · **11t** · **82s** (`4`) | **`-20.1%` cost**, **`-26.7%` turns**, **`-28.1%` faster**, **`-33.5%` totalIn**, **`-12.2%` output** |
| **`ripgrep-printer-max-line-stat`** (`BurntSushi/ripgrep`, Rust) | `$0.4068` · 15t · 78s | `$0.5173` (+27.2%, `19`) | `$0.4081` *(best `$0.3396`)* · **13t** · 81s (`5`) | **`-13.3%` turns**, **`-7.1%` uncached**, **`-4.5%` totalIn** *(up to `-16.5%` cost)* |
| **3-Repo Tier-1 Aggregate** | `$1.1031` · 39t · 239s | `$1.2893` (**`+16.9%`**, `48`) | **`$1.0122`** · **34t** · **219s** (`12`) | **`-8.2%` cost** (**25pp swing**), **`-11.5%` uncached**, **`-15.5%` totalIn**, **`-12.8%` turns**, **`-8.4%` faster** |

### Explicit Non-Goals (Deferred Until Exit Gate Passes)
- ❌ Windows named pipes & `.exe`/`.cmd` shims
- ❌ 18-binary cross-platform release matrix (start with `darwin-arm64` + `linux-x64` after Exit Gate)
- ❌ Patching all 13 Tree-sitter languages (Ruby/C/C++/Lua/Kotlin/Swift/PHP/etc.)
- ❌ Full multi-`tsconfig` monorepo pooling rewrite

---

## 3. How to Re-Run & Verify Every Cycle

```bash
# 1. Build & unit test
npm run build && npm test && npm run test:rust

# 2. Reset clean isolated worktrees for all 4 repos x 3 arms
node benchmarks/setup-oss-multifile.mjs

# 3. Run isolated subagents on each worktree, update benchmarks/run-manifest-oss-multifile.json

# 4. Independently verify all worktrees & compute blended dollar-cost deltas
node benchmarks/collect-oss-multifile.mjs
```
