# 06 — Bidirectional Working Slices (Spec v0)

Pivoting `layers` from a standalone programming language to a **3D/LOD Projection & Transactional Edit Engine** over an existing mainstream language (**TypeScript** first), keeping 100% LLM fluency while solving:
1. Finding the exact connected code fast,
2. Editing across multiple large files without ever loading large files, and
3. Verifying edits + surfacing broken callers in a single round-trip.

---

## 1. Core Concept: Bidirectional Working Slices

Instead of making an LLM navigate a 500-file repository, `layers` projects a **temporary, self-contained virtual file (~100–250 lines)** tailored to the current task, and **lenses edits back** into the real files on disk via AST byte-ranges.

```text
Real 500-file TS repo
   │  (1) Connected Retrieval (semantic seeds + Steiner subgraph)
   ▼
Virtual Slice (~150 lines: EDITABLE + CONTRACT + TYPE + TEST)
   │  (2) LLM edits 1–4 symbols across multiple files in ONE turn
   ▼
Transactional Check-on-Write (in-memory TS incremental check + affected tests)
   ├── Clean  ──► Atomic write to real files on disk → "OK (3 symbols, 4/4 tests)"
   └── Broken ──► Roll back + auto-append broken external callers to slice + compact errors
```

---

## 2. Graph Index & Addressing (TypeScript Compiler API)

- **Engine:** Single-process TypeScript Compiler API (`ts.createIncrementalProgram`) maintaining an in-memory AST + symbol graph, updated incrementally via file mtime/content hashes.
- **Node Types:** `Function`, `Method`, `Class`, `Interface`, `TypeAlias`, `TopLevelConst`, `TestBlock` (`test(...)` / `it(...)`).
- **Semantic Address:** `rel/path.ts::SymbolName` (or `rel/path.ts::Class.method`; test blocks addressed by `rel/path.test.ts::"test name"`).
- **Directed Graph Edges:**
  - `CALLS` (function/method call sites)
  - `USES_TYPE` (parameters, return types, generics)
  - `EXTENDS / IMPLEMENTS`
  - `TESTED_BY` (static call edges from `TestBlock` nodes to symbols, 1–2 hops)

---

## 3. Stage 1 — Connected Retrieval (`layers slice`)

```bash
layers slice --query "add idempotency key to transfer" --budget 2500
# or seeded explicitly:
layers slice --seed src/ledger/transfer.ts::transfer --budget 2500
```

1. **Seed Selection:** Hybrid search (BM25 + local embeddings over `symbol signature + JSDoc + identifier tokens`) selects the top $K$ (default 4–5) seed symbols.
2. **Minimal Connecting Subgraph (Bounded Steiner Tree):** Finds shortest paths ($\text{length} \le 2$) in the `CALLS` + `USES_TYPE` graph connecting the seeds, pulling in the exact glue/orchestration symbols that tie them together.
3. **Budgeted Packing (Explicit Stopping Rules):**
   To prevent fan-in and transitive-type blowups, packing strictly enforces token caps:
   - **Tier 1 — Editable Targets (≤ 50% budget):** Full body of seed/bridge symbols.
   - **Tier 2 — Referenced Types (≤ 20% budget):** Depth-1 definitions of types referenced in Tier 1 signatures. Nested types beyond depth 1 emit a stub (`// expand: src/types.ts::Org`).
   - **Tier 3 — 1-Hop Callees (≤ 15% budget):** Signatures only (`declare function ...`).
   - **Tier 4 — Linked Tests (≤ 10% budget):** Up to 2 most-specific `TESTED_BY` blocks touching Tier 1.
   - **Tier 5 — Callers Summary (≤ 5% budget):** If $\le 5$ callers, list their addresses + call-site line; if $> 5$ (high fan-in utility), emit `// +247 callers (run: layers callers <id>)`.

---

## 4. Stage 2 — Virtual Slice Format & Bidirectional Lens

The slice renders as valid, familiar TypeScript partitioned by `@section` headers:

```ts
// === SLICE s_7f3a (1,820 / 2,500 tok) ===

// @section TYPE [readonly] src/ledger/types.ts::AccountId
export type AccountId = string & { readonly __brand: "AccountId" };

// @section CONTRACT [readonly] src/db/accounts.ts::getAccount
export declare function getAccount(id: AccountId): Promise<Account | null>;

// @section EDITABLE [sha:9a2c] src/ledger/transfer.ts::transfer
export async function transfer(from: AccountId, to: AccountId, amount: number): Promise<Receipt> {
  const src = await getAccount(from);
  ...
}

// @section TEST [sha:4b1e] src/ledger/transfer.test.ts::"rejects zero amount"
test("rejects zero amount", async () => {
  await expect(transfer(a, b, 0)).rejects.toThrow("InvalidAmount");
});

// @section CALLERS [summary] src/ledger/transfer.ts::transfer (2 callers)
// - src/api/routes.ts::postTransfer (line 42)
// - src/jobs/reconcile.ts::retryPending (line 88)
```

### Unprojection (Lens) Rules: Slice → Real Files
- **Optimistic Concurrency:** Every editable section carries a short content hash (`sha:...`). If the underlying symbol changed on disk since the slice was generated, `apply` aborts with a clear conflict instead of silently clobbering edits.
- **Exact AST Splicing:** Only modified sections are spliced back into their real files using exact AST byte ranges (`node.getStart()` .. `node.getEnd()`), preserving all unrelated code, comments, and formatting in the real files.
- **Import Auto-Resolution:** If an edited section references a new identifier that uniquely matches an exported symbol in the repo (or another symbol in the slice), `layers` automatically inserts/updates the `import` statement in the real file; if ambiguous, it returns a compact error listing the candidate imports.
- **Structural Ops:** New symbols use `// @section NEW path.ts::newSymbol`; deletions use `// @delete path.ts::oldSymbol`.

---

## 5. Stage 3 — Transactional Check-on-Write (`layers apply`)

To avoid wasting output tokens re-emitting unchanged code, the LLM submits **only the changed sections** (not the whole slice):

```bash
layers apply s_7f3a <<'EOF'
// @section EDITABLE [sha:9a2c] src/ledger/transfer.ts::transfer
export async function transfer(
  from: AccountId,
  to: AccountId,
  amount: number,
  idempotencyKey: string
): Promise<Receipt> {
  ...
}
EOF
```

Inside **one single tool call**, `layers apply`:
1. Validates hashes and splices changes into an **in-memory virtual FS overlay** (disk is untouched yet).
2. Runs incremental TypeScript `getSemanticDiagnostics()` on touched files + reverse-dependency files.
3. Runs only the affected tests (via `TESTED_BY` edges) with quiet/failure-only output.
4. **Result:**
   - **If clean:** Atomically writes modified real files to disk and returns:
     `OK: 1 symbol updated (src/ledger/transfer.ts), 0 type errors, 2/2 tests passed`
   - **If broken (e.g., external caller signature mismatch):** Rolls back (leaves disk clean) and returns compact diagnostics **plus** automatically appends the broken external caller(s) as `@section EDITABLE` to `s_7f3a`:
     ```text
     FAILED (rolled back): 2 errors
     - src/api/routes.ts::postTransfer TS2554: Expected 4 arguments, got 3
     - src/jobs/reconcile.ts::retryPending TS2554: Expected 4 arguments, got 3

     [AUTO-EXPANDED INTO SLICE s_7f3a]:
     // @section EDITABLE [sha:e102] src/api/routes.ts::postTransfer
     ...
     ```

---

## 6. Revised Token & Cost Model (Accounting for Caching & Output Tokens)

Unlike the v0 math, we explicitly account for:
- **Prefix caching** (cached input ≈ 0.1–0.25× uncached input)
- **Output tokens** (3–5× uncached input; primary latency driver)
- **Turn count $T$** (each turn adds reasoning + tool-call latency)

Where Working Slices win even *with* prefix caching:
1. **Halves turns $T$:** Multi-file edit + typecheck + affected tests + fetching broken external callers collapses from 4–6 sequential turns into **1–2 turns**.
2. **Minimizes output tokens:** `layers apply` accepts only changed `@section` blocks—no full-file rewrites, no repeated search tool-calls.
3. **Minimizes uncached tool outputs:** Every tool response is strictly budget-capped and failure-only, preventing 5,000-line test logs or 2,000-line files from entering context.

---

## 7. Fair 3-Way Benchmark Plan (Before Scaling Up)

Test on 5 realistic tasks (feature add, bug fix, signature refactor, edge-case fix, cross-module change) in a real 10k–30k LOC TypeScript repo:

- **Baseline A (Raw Files):** Standard `grep` + `read_file` + `edit_file` + `tsc` + `vitest`
- **Baseline B (Standard Symbol LSP CLI):** `find_symbol` + `get_callers` + `replace_symbol` + `tsc` + `vitest`
- **Treatment C (`layers` Working Slices):** `layers slice` + `layers apply` (transactional check + auto-expand)

**Metrics:** Wall-clock time, total turns $T$, uncached input tokens, cached input tokens, output tokens, and pass rate. Treatment C must decisively beat **both A and B** to justify continuing.
