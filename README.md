# layers

A local **MCP server + hot language daemon (`layersd`)** for **TypeScript and Go** codebases.

Instead of feeding LLMs entire 1,000+ line files, `layers` keeps a resident AST + type-checker daemon per workspace (polyglot-ready) and serves token-budgeted symbol slices, within-symbol targeted patches, auto-imports, incremental typechecks, targeted test runs, and CPU-side multi-file renames.

> Best for **large files (500–3,000+ LOC)** and **multi-file refactors**. For small files (<400 LOC), standard `read_file` / `edit_file` is already fast.

---

## Benchmarks

Side-by-side isolated runs comparing **Raw 2D files** (`read_file` / `edit_file` / CLI) vs **`layers` MCP** across 3 multi-file tasks per language (100% pass rate on all runs):

### TypeScript (`enterprise-erp` — 12,093 LOC, 26 files)

| Metric (3 tasks) | Raw 2D | `layers` | Delta |
|---|---:|---:|---:|
| **Turns** | 21 | **18** | **-14.3%** |
| **Tool Calls** | 38 | **16** | **-57.9%** |
| **Uncached Input Tokens** | 99,649 | **71,518** | **-28.2%** |
| **Total Input Tokens** | 419,571 | **264,420** | **-37.0%** *(up to -53%)* |

### Go (`go-erp` — 8,089 LOC, 1,000–1,900 LOC/file)

| Metric (3 tasks) | Raw 2D | `layers` MCP | Delta |
|---|---:|---:|---:|
| **Turns** | 19 | **17** | **-10.5%** |
| **Uncached Input Tokens** | 105,083 | **81,650** | **-22.3%** *(up to -33.8%)* |
| **Total Input Tokens** | 438,782 | **314,943** | **-28.2%** *(up to -40.1%)* |

### Real OSS Go File ([`tidwall/gjson`](https://github.com/tidwall/gjson) — 3,846-line `gjson.go` + 3,012-line `gjson_test.go`)

Task: explain how `@modifiers` are registered/parsed/executed, implement `@count`, and add unit tests (cold session):

| Metric | Raw 2D | `layers` MCP | Delta |
|---|---:|---:|---:|
| **Turns** | 9 | **8** *(7 warm)* | **-11.1%** |
| **Uncached Input Tokens** | 36,451 | **33,899** | **-7.0%** |
| **Total Input Tokens** | 172,024 | **171,834** | **-0.1%** *(cold incl. schema load)* |
| **Wall Time** | **54s** | 55s | +1.9% |

*Details in [benchmarks/REPORT.md](benchmarks/REPORT.md), [benchmarks/metrics-go.json](benchmarks/metrics-go.json), and [benchmarks/metrics-go-oss-gjson.json](benchmarks/metrics-go-oss-gjson.json).*

---

## Setup

Requires **Node.js 22+** (and **Go 1.22+** for Go repos — zero external Go dependencies).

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

- **`layers_slice`** — Token-budgeted working slice: editable symbol bodies + enclosing scope, referenced types, callee contracts, linked tests, callers, and git co-change hints.
- **`layers_apply`** — Batched AST-addressed edits (`patch`, `replace`, `create`, `delete`, `import`) with syntax validation, auto-imports, incremental typecheck, and optional `verify: "tests" | "tests_all"`.
- **`layers_refactor`** — Compiler-grade multi-file symbol rename on CPU.
- **`layers_expand`** — Escape hatch for symbol bodies, full types, callers, shortest call path, raw line ranges, or workspace grep.
- **`layers_index_tests`** — Builds a dynamic `symbol -> test` map via V8 coverage (TS) or `go test -coverprofile` (Go).
- **`layers_undo`** — Restores pre-edit snapshots safely without clobbering external edits.
