# 05 — Skeptical Language Architect Critique

Audit of [00-first-principles.md](00-first-principles.md) and the draft `layers` design docs. These are the unanswered questions and structural failure modes to resolve **before** writing a PoC.

---

## 1. Holes in the Token Math & Benchmark

1. **Apples-to-oranges baseline (tooling vs. language):**
   - The baseline pits flat 2D code using dumb `grep` + whole-file reads against `layers` with a bespoke semantic graph CLI (`map`, `zoom`, `edit`, compact diagnostics).
   - *Unanswered:* What is the delta if flat TypeScript/Rust/Go gets the **exact same** tree-sitter/LSP CLI (`ts-map`, `ts-zoom`, `ts-edit`)? If 85% of the win is the CLI, the benchmark doesn't validate a new language.

2. **Missing tokens in the `zoom` arithmetic:**
   - Pricing `zoom` on 2 targets + 5 callees at 725 tokens ($2 \times 300 + 5 \times 25$) leaves **0 tokens** for referenced type definitions, 1-hop caller signatures, and structural framing—all mandated by Section 3.

3. **Prompt caching & output-token asymmetry:**
   - The $\sum (T-t+1)\Delta_t$ formula prices every re-sent input token at 100%, ignoring 75–90% prefix-cache discounts. Meanwhile, **output tokens** (10–50× cached input) and **extra repair turns** ($T \to T+2$) dominate real cost.
   - *Unanswered:* How many repair turns does an LLM burn fighting a novel language with **zero pretraining data**? Even 2 failed syntax/effect turns can wipe out the input savings.

4. **"Z=0 is enough for callees" breaks during real debugging:**
   - Contracts state what a callee *claims*, not why it has a subtle bug or edge-case mismatch. Sequential `zoom` calls across 4–6 callees can *increase* turn count $T$ compared to reading one cohesive module upfront.

---

## 2. Language Semantics & Compiler Soundness Traps

5. **`requires amount > 0` ambiguity (static vs. runtime vs. magic):**
   - The example declares `requires amount > 0` in `Z=0`, yet `@test` asserts `transfer(a, b, 0) == Err(InvalidAmount)`.
   - If static (SMT/refinement), `transfer(a, b, 0)` shouldn't compile (and SMT is slow/undecidable). If runtime, how did `amount > 0` magically map to `TransferErr::InvalidAmount`?

6. **`step` blocks break on real control flow and scoping:**
   - In the example, bindings leak across steps, early `return Err(...)` disappears when `Z=1` collapses the body, and `->` means variable binding in one step and return type in another.
   - *Unanswered:* Can `step` nest inside `if`/`match`/`for`/`while`? If yes, `Z=1` becomes the whole control-flow skeleton. If no, `Z=1` hides branching/early returns and becomes misleading.

7. **Effects + Higher-Order Functions / Polymorphism:**
   - How do you type `list.map(f)` or `retry(f)` when `f` has effects? Without effect polymorphism, HOFs break; *with* effect polymorphism (Koka-style rows), `Z=0` signatures bloat and LLMs hallucinate rows.
   - Even the 25-line example had ambient `db.get(...)`, missed `DB.Read`, and declared unused `Audit.Log`.

8. **`@ops` mutating runtime semantics (the AOP trap):**
   - Putting `retry(max: 3, on: DB.Conflict)` in `@ops` while hiding `@ops` from `@impl` is **unsound**—retrying an effectful function changes idempotency, partial-write safety, and duplicate audit logs. If `@ops` must always be loaded during `zoom`, separating `Z=3` buys nothing.

9. **Colocated `@test` blocks vs. real mocks/fixtures & integration tests:**
   - `expect transfer(rich, poor, 50).is_ok()` needs fixtures and mock `DB`/`Audit` handlers. Duplicating mocks per function violates Anti-Duplication; external fixture modules break the self-contained `zoom` envelope. Multi-function integration tests don't belong to a single symbol.

---

## 3. Scaling & Graph Blowups

10. **`map --depth 0` is $O(N)$ and explodes past toy repos:**
    - 50 functions = 1,250 tok. 5,000 functions = **125,000 tokens** on Turn 1. Past a few hundred functions, you still need hierarchical summaries or search.

11. **1-Hop Envelope blowup (fan-in & transitive types):**
    - Zooming a core utility (`Money::add`, `auth.check`) with **250 callers** injects 5,000–15,000 tokens in one call.
    - Inline referenced types have no stopping rule (`Receipt -> Account -> User -> Org -> BillingPlan`).

12. **Address fragility & Git friction:**
    - `module.symbol@layer` breaks on renames, trait impls, overloads, and module splits. Single-file storage still gives 2D Git conflicts; file-per-layer desyncs; AST stores break Git/PR workflows (the Unison trap).

---

## 4. The Existential Question: Language vs. Tooling?

| Claimed `layers` Feature | Requires a New Language? | Existing Equivalent |
| :--- | :--- | :--- |
| `map --depth 0` (signatures + types) | **No** | Tree-sitter / LSP symbol extractor |
| `zoom` (1-hop callers/callees/types) | **No** | LSP `callHierarchy` + `typeDefinition` |
| `edit module.symbol@impl` | **No** | AST-addressed edit tool |
| Compact compiler diagnostics | **No** | Wrapper on `tsc` / `cargo check --message-format=json` |
| Colocated tests & rationale | **No** | Rust `#[cfg(test)]`, doc comments |
| Strict `Result` / exhaustive `match` | **No** | Rust / OCaml / Swift / Zig |
| Checked `effects [...]` | **Yes** (or strict dialect) | Approximated via explicit capability params (`db: &impl Db`) |
| `step` blocks & `@ops` aspects | **Yes** | Also the two most semantically unsound parts of the design |

**Core Challenge:** Before building a standalone language, prove what measurable win remains when `layers` is compared against an **LSP/AST-assisted baseline** on TypeScript, Go, or Rust—and whether that win survives the LLM zero-training-data penalty.
