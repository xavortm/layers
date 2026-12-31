# `layers` — v1 Architecture & PoC Plan

> **Goal:** Dramatically speed up LLM code search, multi-file editing, and verification on real **TypeScript** codebases by offloading heavy indexing, scoping, refactoring, and verification to a **persistent local CPU/RAM daemon (`layersd`)**—minimizing LLM turns, uncached context, and output tokens.

This plan incorporates all fixes from [05-architect-critique.md](ideas/05-architect-critique.md) and [07-systems-review.md](ideas/07-systems-review.md).

---

## 1. Core Design Principles

1. **CPU & RAM are free; LLM turns and output tokens are expensive.** Run a hot resident daemon (`layersd`) holding the TypeScript Language Service, symbol/reference graph, search index, and undo snapshots in RAM.
2. **Real TypeScript, zero new-language tax.** 100% LLM fluency on Turn 1; works on existing repos and Git workflows.
3. **Structured JSON tools, never fragile text protocols.** Every tool (`slice`, `expand`, `apply_edits`, `refactor`, `undo`) uses a strict JSON schema (CLI + MCP-ready).
4. **Never hide enclosing scope.** Every projected symbol ships with the minimal readonly context it depends on (referenced module-local bindings, class fields for methods, `describe`/`beforeEach`/`vi.mock` for tests).
5. **Keep-edits + instant undo (no hard rollback deadlocks).** Reject only stale SHAs or syntax/parse errors; keep valid partial progress on disk during multi-turn refactors and expose instant `undo`.
6. **Prove it against Baseline B+.** Gate advanced features (GPU embeddings, dynamic V8 test coverage) behind a benchmark proving `layers` beats *both* raw files and a batched LSP symbol-edit baseline.

---

## 2. System Architecture (`layersd`)

One persistent daemon per workspace root (local Unix socket / HTTP+JSON, auto-started on first call):

- **Hot `ts.createLanguageService` (with test-config awareness):**
  - Incremental AST & semantic typechecking (<50–150ms per edit).
  - Supports `tsconfig.test.json` / excluded test files (merges test files into the host or pools `LanguageService` instances by nearest `tsconfig.json` so tests are never silently dropped).
  - **Fast startup graph:** Builds the forward `REFERENCES` / `USES_TYPE` graph in a **single AST + `TypeChecker` pass** (~1–3s, skipping `.d.ts`/`node_modules`) and inverts edges in memory for callers—never $O(N^2)$ whole-repo `findReferences()` at startup.
  - **Lazy precision queries:** Calls `findReferences` and `getImplementationAtPosition` on-demand only for the ≤5 seeds in `slice` / `expand("callers")`. Uses `getCodeFixesAtPosition` for auto-imports and `findRenameLocations` for deterministic CPU renames.
- **In-Memory Graph & Full-Text Symbol Index:**
  - Nodes: `Function`, `Method`, `Class`, `Interface`, `TypeAlias`, `TopLevelConst`, `DefaultExport`, `TestBlock`.
  - Edges: `REFERENCES` (calls + value references), `USES_TYPE`, `IMPLEMENTS`, `TESTED_BY`.
  - Search index: BM25 over **full symbol body + signature + JSDoc + identifier tokens** (so error strings, SQL, and config keys are searchable). Phase 3 adds local embeddings.
- **Concurrency, Watchers & Daemon Hygiene:**
  - Single async mutation mutex serializing `apply_edits`, `refactor`, `undo`, and file-watcher invalidations.
  - Watches workspace files + `.git/HEAD` to bump `LanguageService` file version numbers immediately on external edits or branch switches.
  - Idle auto-shutdown (e.g., 30m), stale Unix socket cleanup, and CLI↔daemon protocol version check.
- **Safe In-Memory Undo Stack:**
  - Ring buffer storing `{ filePath: { preEditText, postEditHash } }` per `snapshot_id`. `undo` verifies current disk hash matches `postEditHash` (refusing unless `force: true`) so it never clobbers external VS Code / git edits.

---

## 3. Symbol Addressing & Safe AST Splicing

| Kind | Address Format | Span Rules |
| :--- | :--- | :--- |
| Top-level fn/class/type/const | `rel/path.ts::Name` | Includes contiguous leading JSDoc (`/** ... */` via `ts.getLeadingCommentRanges`) + decorators (`node.modifiers`), excludes unrelated section banners; multi-declarator `const a=1, b=2` addressed as one `VariableStatement` |
| Function overloads | `rel/path.ts::Name` | Grouped as **one** addressable unit (first overload start → implementation end) |
| Class method / field | `rel/path.ts::Class.member` | Includes decorators + contiguous JSDoc; replacement lines 2..N auto re-indented to match target column |
| Default / anonymous export | `rel/path.ts::default` | Entire `export default ...` statement |
| Destructured export | `rel/path.ts::const@L<line>` | Entire `VariableStatement` |
| Test block | `rel/path.test.ts::describe > testName` | Disambiguated with `#2` if duplicate names; `test.each` treated as one node |

---

## 4. Tool Interface (Strict JSON Schema)

### 4.1 `slice({ query?, seeds?, budget = 2500 })`
Builds a **token-budgeted, scoped working slice** in <50ms:
1. **Seed selection:** Explicit `seeds` and/or BM25 (+ Phase 3 embeddings) over full symbol text → top $K=5$ seeds.
2. **Connected subgraph:** Shortest paths ($\le 2$ hops) across `REFERENCES + USES_TYPE` (interface → impl capped at 3 impls; if >3, emit count + `expand` hint).
3. **Scoped projection with strict budget tiers:**
   - **Editable Targets (≤ 50% budget):** Full body + `sha` + simple structural **Enclosing Scope Header** (file imports if ≤15 lines or filtered by identifier match + directly referenced top-level `const`s capped at 20 lines; for class methods: class header + fields + constructor signature; for tests: enclosing `describe` + `beforeEach`/`beforeAll`/`vi.mock`/`let` headers).
   - **Referenced Types (≤ 20% budget):** Full depth-1 definitions of referenced types up to a **25-line cap** (`/* +N lines; expand(id, "types") */`). *(Type-field pruning cut from Phase 1 as unsound for spreads/structural subtyping.)*
   - **1-Hop Callees (≤ 15% budget):** Signatures only (`declare ...`) + exact `id`.
   - **Linked Tests (≤ 10% budget):** Up to 2 most-specific tests + their enclosing `describe`/`beforeEach` setup.
   - **Callers Summary (≤ 5% budget):** List up to 5 callers; if >5, emit `// +N callers (expand(id, "callers"))`.

### 4.2 `expand({ ids?, mode, file?, range?, query?, glob?, limit? })`
Explicit escape hatch so the LLM is never trapped in a blind tunnel:
- `mode: "body"` — load full body + enclosing scope of a callee/caller (essential for debugging inside callees).
- `mode: "types"` — expand truncated or nested types.
- `mode: "callers"` — paginated caller list (`limit`, `offset`).
- `mode: "raw"` — read raw line range `[start, end]` of any file (including non-TS files: `package.json`, Prisma schemas, `.env.example`, configs).
- `mode: "grep"` — fast raw text search (`query`, optional `glob`) across non-TS files and top-level statements outside indexed symbols.

### 4.3 `apply_edits({ edits, auto_imports = true, verify = "types" | "tests" | "tests_all" | "none" })`
Each item in `edits` is one of:
- `{ op: "replace", id, sha, code }`
- `{ op: "create", file, position: "top" | "bottom" | "after:<id>" | "inside:<classOrDescribeId>", code }`
- `{ op: "delete", id, sha }`

**Execution flow (single tool call, serialized behind daemon mutex):**
1. **Pre-flight Shadow Splice (atomic, before disk write):** Resolve all `id -> byteSpan` against the pre-edit AST, verify every `sha`, splice into an **in-memory copy of each full file** (bottom-up per file, auto-indenting methods/nested tests), and parse the **full spliced file** to check `parseDiagnostics`. *(Parsing full spliced files handles class methods, fields, and decorators cleanly.)* If any SHA is stale or syntax fails, abort before writing.
2. **Snapshot + Write to Disk:** Record `{ preEditText, postEditHash }` in undo stack and write spliced files to disk.
3. **Iterative Auto-Imports (optional):** Query `LanguageService.getCodeFixesAtPosition()` on `TS2304`/`TS2552`, filtering strictly to `fix.fixName === "import"`. Apply only when `importFixes.length === 1`, **iteratively** (apply 1 fix → bump `LanguageServiceHost` version → re-query, max 10 iterations) so offsets never corrupt; report ambiguous candidates concisely.
4. **Incremental Verification:**
   - Run `LanguageService.getSemanticDiagnostics()` on touched files + reverse-dependency files (with a time/file cap that falls back to project-wide check on barrel edits).
   - If `verify === "tests"`: run affected test files (explicitly labeled `test_scope: "targeted (N/M files)"` so partial runs never masquerade as full-suite green). Support `verify: "tests_all"` for full suite.
5. **Compact Response (keeps edits on disk):**
   - Returns `{ status, snapshot_id, updated (including refreshed { id, sha } for shifted symbols), diagnostics (compact), tests (test_scope + summary + failures only), auto_expanded_callers (capped at max 5 broken callers + remaining_count) }`.

### 4.4 `refactor({ op: "rename", id, new_name })`
Executes `LanguageService.findRenameLocations()` across the entire project on CPU in <100ms, saving pre-edit snapshot to undo stack. Zero LLM output tokens spent on multi-file mechanical renames.

### 4.5 `undo({ snapshot_id? })`
Restores files from the in-memory undo snapshot immediately.

---

## 5. Phased Build & Benchmark Gate

### Phase 1 — Minimal Core PoC
- `layersd` daemon (`ts.createLanguageService`, file/git watcher, undo stack)
- Full-text BM25 symbol index + `REFERENCES`/`USES_TYPE` graph
- JSON CLI: `slice`, `expand`, `apply_edits`, `refactor(rename)`, `undo`
- Basic `verify: "types"` + targeted `vitest run <files> --reporter=dot`

### Phase 2 — Fair 3-Way Benchmark (Go / No-Go Gate)
Run **15 realistic tasks** (feature add, bug fix, multi-file signature refactor, edge case, integration change) across **2 real open-source TypeScript repos** (1 backend/DI API + 1 library/CLI):
- **Baseline A:** Raw files (`grep` + `read_file` + `edit_file` + `tsc` + `vitest`)
- **Baseline B+:** Hot `layersd` symbol read + batched `apply_edits` + `refactor(rename)` + compact `tsc`/test check *(NO `slice` retrieval, NO Steiner subgraph, NO auto-expand)*
- **Treatment C:** Full `layers` (`slice` + scoped envelopes + `apply_edits` + auto-expand + `refactor(rename)`)

**Execution & Grading Protocol:**
- **Side-by-side worker runs:** Send the exact same tasks with equal prompts to two isolated agents (each in its own clean copy of the repo) running on **Hydrogen** first, capturing wall-clock time, turns $T$, uncached/cached input tokens, output tokens, and final diffs/test outcomes.
- **Quality evaluation:** Run deterministic test suites *and* have **Neon** evaluate the coding results (correctness, cleanliness, edge-case coverage, minimal diff / no unintended regressions).

### Phase 3 — Only If Phase 2 Beats Baseline B+
- Local GPU/ONNX semantic embeddings layered onto BM25
- Background V8 per-file/per-test dynamic coverage map (`symbol -> tests`)
- Warm persistent Vitest worker pool
- Native MCP server interface
