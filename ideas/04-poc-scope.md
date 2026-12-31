# 04 — Proof of Concept Scope Options

Three levels of PoC we could build once we settle on the ideas:

## Level 1: Layered Projection + Checker Tool (Fastest — 1 session)
- Pick **Option A** (`.ly` layered files) where `@impl` and `@test` contain a tiny subset of TypeScript/Python (or a minimal expression language).
- Build a `layers` CLI that can:
  - Parse `.ly` files into a structured symbol × layer graph
  - Run `layers map`, `layers view`, `layers zoom`, `layers edit`
  - Validate contracts (`@contract` vs `@impl`) and run colocated `@test` blocks
  - Emit ultra-compact diagnostics
- Transpile/run via Node or Python so it actually executes.

## Level 2: Standalone Mini Language (Medium — 1–2 sessions)
- Design a tiny, strict, self-contained `layers` language (ADTs, exhaustive `match`, explicit `effects`, `Result`, colocated `@test`, `@why`, `@flow`).
- Build parser + type/effect checker + interpreter (in TypeScript, Rust, or Go) + the LOD CLI.

## Level 3: Benchmark Harness (Validation)
- Build a realistic 10-module sample app in both flat code and `layers`.
- Measure real token usage and turn count on 3–5 standardized coding tasks.

---

## Scratchpad (Your Notes / Wild Ideas)

-
