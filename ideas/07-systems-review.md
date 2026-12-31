# 07 — Skeptical Systems & Agent Review (`06-working-slices-spec.md`)

Audit of [06-working-slices-spec.md](06-working-slices-spec.md) by a skeptical Staff Systems, DevTools & LLM-Agent Architect.

---

## 1. Retrieval & Graph Indexing Blindspots

1. **Static `CALLS` misses half of real TypeScript:**
   - Callbacks/HOFs/route wiring (`router.post('/transfer', authMiddleware, postTransfer)`, `bus.on(...)`, `<Form onSubmit={...} />`) pass functions as *values*, not `CallExpression`s.
   - Interfaces & DI (`handler.execute(cmd)`) point to interfaces, not implementations; barrel re-exports (`index.ts`) require `checker.getAliasedSymbol()`.
2. **Steiner tree on noisy seeds = confident wrong tunnel:**
   - Indexing only signatures/JSDoc misses implementation details (error strings, SQL queries, config keys). Noisy seeds pull irrelevant glue code.
   - Needs explicit escape hatches (`expand`, `grep`, raw file-range read).
3. **CLI cold-start latency:**
   - Cold-booting `ts.createIncrementalProgram` per CLI call takes 3–8s → **must be a persistent daemon (`layersd`)**.
4. **Signatures ≠ debugging:**
   - When a bug lives inside a callee, `declare function` hides it and forces extra turns unless the agent can quickly `expand` callees.

---

## 2. Bidirectional AST Lens Traps in Real TypeScript

5. **Invisible module-scoped context:**
   - Ripping `transfer()` out of its file hides module-level `const logger`, private helpers, and file-scoped types.
6. **Broken test slicing:**
   - Ripping a `test(...)` block out of its enclosing `describe()` / `beforeEach()` / `vi.mock()` hides fixtures (`a`, `b`) and makes tests un-editable.
7. **Class methods, `this`, decorators, and JSDoc splicing bugs:**
   - Methods need enclosing class fields/constructor properties to understand `this.*`.
   - `node.getStart()` excludes JSDoc by default, while decorators live inside `node.modifiers`—naive splicing duplicates JSDoc or deletes `@Transactional()`/`@Injectable()`.
8. **Addressing collisions:**
   - Function overloads share 1 symbol name; duplicate test names exist across `describe` blocks; default/anonymous exports and destructured consts don't map cleanly to `path::Name`.
9. **Hand-rolled import resolution is a trap:**
   - Fails on `node_modules`, ambiguous names, `verbatimModuleSyntax` (`import type`), `NodeNext` `.js` extensions, and path aliases. Use `ts.LanguageService.getCodeFixesAtPosition()` instead.
10. **Underspecified structural ops:**
    - `@section NEW` doesn't specify insertion location (top/bottom/inside class/inside describe), nor rename/move across files.

---

## 3. Transactional Check-on-Write & Test Runner Traps

11. **Virtual FS vs. real test runner contradiction (fatal):**
    - Vitest/Jest run in worker processes reading **real disk**, not a TS in-memory `CompilerHost`.
12. **Hard rollback sabotages multi-turn refactors & flaky tests:**
    - Multi-step refactors or a single flaky/pre-existing test failure permanently wedges the agent and forces re-emitting diffs (2× output tokens).
13. **Vitest cold-start latency:**
    - 1.5–4s per run without a warm persistent worker.
14. **Static `TESTED_BY` produces false greens:**
    - Misses integration/HTTP tests (`request(app).post(...)`) and unit tests >2 hops deep.
15. **Reverse-dependency typecheck blowup:**
    - Editing a core type exported via a barrel `index.ts` can trigger a near-full typecheck.

---

## 4. Context, Wire Format & Benchmark Traps

16. **The 40-caller auto-expand bomb + rollback deadlock:**
    - Auto-appending 40 broken callers blows the token budget; capping at 5 *with* hard rollback deadlocks the agent into emitting all 40 edits in one giant output turn.
17. **Custom `@section` heredoc wire format invites LLM formatting errors:**
    - Dropped SHAs, bad headers, markdown fences inside heredocs → use a strict **JSON tool schema** (`edits: [{ id, sha, code }]`).
18. **Benchmark confounds:**
    - Must include **Baseline B+** (standard LSP symbol read + **batched `replace_symbols` + compact `tsc`/test check**, without Steiner tree or virtual slices) across 15–20 tasks in 2–3 real, messy TS repos.

---

## 5. Verdict — What MUST Change Before PoC Line 1

1. **Cut hard rollback** on type/test failures (only reject parse errors or stale SHAs; keep edits applied with an instant undo snapshot).
2. **Cut virtual FS for tests** — write to disk (or shadow worktree) and run Vitest on real files.
3. **Cut `@section` heredoc wire format** — use structured JSON tool calls (`slice`, `expand`, `apply_edits`).
4. **Cut hand-rolled import resolution** — use `ts.LanguageService.getCodeFixesAtPosition()`.
5. **Run as a persistent daemon (`layersd`)** using `ts.createLanguageService` (and dynamic V8 per-test coverage for `symbol -> tests`).
6. **Include minimal enclosing scope** in slices (referenced module-local `const`/helpers, class fields for methods, enclosing `describe`/`beforeEach` for tests) + cap auto-expanded callers (e.g., max 5/turn) + add `expand` / raw `read` escape hatches.
7. **Benchmark against Baseline B+** before investing in complex retrieval/lens machinery.
