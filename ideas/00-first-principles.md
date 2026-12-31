# 00 — First Principles & Token Math

Before writing any code, this document lays out the mathematical justification, core invariants, and language constructs behind **`layers`**.

---

## 1. The Token Cost Model

In an agentic coding session of $T$ turns, every token added on turn $t$ ($\Delta_t$) is re-sent as input on every subsequent turn. Total cumulative input tokens across the session:

$$\text{Total Input Tokens} = \sum_{t=1}^{T} (T - t + 1)\,\Delta_t$$

Tokens loaded early (Turns 1–2) are paid for **$T$ times**. Reducing early exploration ($\Delta_1, \Delta_2$) *and* reducing turn count ($T$) multiplies together.

### Baseline Comparison (50-function repo, avg $L = 300$ tokens/function)

Assume each function's tokens decompose roughly as:
- `Z=0` Contract (signature, types, effects, invariants): ~25 tokens ($\approx 8\%$)
- `Z=2` Implementation: ~150 tokens ($\approx 50\%$)
- `Z=3..5` Ops, Tests, Rationale: ~125 tokens ($\approx 42\%$)

For a typical task editing $k=2$ functions with $d=5$ callees:

| Phase | Flat 2D Code | Layered 3D Code |
| :--- | :--- | :--- |
| **Orient (Turn 1)** | Grep + read 6 whole files ≈ **9,000 tok** | `map --depth 0` (50 contracts) = **1,250 tok** |
| **Focus (Turn 2)** | Read 2 test files + type defs ≈ **3,000 tok** | `zoom` 2 targets + 5 callee contracts ≈ **725 tok** |
| **Turns ($T$)** | ~10 turns | ~4–5 turns |
| **Cumulative exploration cost** | $\approx 9(9000) + 8(3000) \approx \mathbf{105{,}000\text{ tok}}$ | $\approx 4(1250) + 3(725) \approx \mathbf{7{,}175\text{ tok}}$ |

### The Anti-Duplication Constraint (When Layering Backfires)
A layer only pays off mathematically when:
1. It is **never duplicated by hand** (either it is a distinct concern like `@test`/`@why`, or it is **compiler-projected** from a single source of truth), AND
2. Neighboring code rarely needs it ($P(\text{neighbor needs layer } z) \ll 1$).

Duplicating logic across layers (e.g., hand-written `@flow` prose + `@impl` code) increases slow output tokens and guarantees drift.

---

## 2. Fast Search & Editing

1. **Stable Semantic Addresses (`module.symbol@layer`)**
   - Never rely on fragile line numbers that shift after every edit.
   - Edits target one bounded node (e.g., `ledger.transfer@impl`), replacing ~20 lines atomically instead of fuzzy-patching a 1,000-line file.
2. **Graph & Type Queries (Not Regex/Grep)**
   - Query by compiler graph: callers, callees, return types, error variants, declared effects (`--effect DB.Write`, `--returns TransferErr`).
   - Eliminates false positives from strings, comments, and identically named methods.

---

## 3. The 1-Hop Context Envelope

Viewing a symbol (`layers zoom ledger.transfer`) automatically returns a bounded **1-hop context envelope** in a single call:
1. **Target node:** `contract` + `impl` + `test` + `why` (and `ops` if present)
2. **Referenced types:** Minimal inline definitions of types used in the target's contract
3. **1-hop callees:** Their `Z=0` contracts only + exact semantic addresses
4. **1-hop callers:** Their semantic addresses + call-site signatures

This gives complete local context plus exact addresses to step 1 hop further if needed—no blind exploration.

---

## 4. Compiler-Enforced Connection Constructs

Layers must be **structurally impossible to desync**:

1. **Checked Contracts (`Z=0` ↔ `Z=2`)**
   - Types, error variants, and `effects [...]` in `Z=0` are strictly checked against `@impl`. Calling an effectful callee without declaring the effect in `Z=0` is a compile error.
2. **First-Class `step` Blocks (Projected `Z=1` ↔ `Z=2`)**
   - High-level flow is written *inside* `@impl` as named `step` blocks:
     ```text
     @impl {
       step "load accounts" -> (src, dst) { ... }
       step "verify balance" { ... }
       step "apply ledger entries" -> entry { ... }
       step "emit receipt" -> Receipt { ... }
     }
     ```
   - `Z=1` is **100% compiler-projected** by collapsing the `{ ... }` bodies. Zero duplication, zero drift.
3. **Symbol-Bound `@test` Blocks (`Z=0` ↔ `Z=4`)**
   - Tests live inside the symbol's definition. Changing `Z=0` immediately flags broken `@test` blocks in the same `zoom` view.
4. **No Ambient Globals / Implicit Magic**
   - All external capabilities enter via explicit parameters or declared `effects`. This guarantees the 1-hop Context Envelope is complete—nothing hidden off-screen can silently alter behavior.
