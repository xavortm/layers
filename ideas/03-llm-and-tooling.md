# 03 — LLM Workflow, Tooling & Benchmarks

The point of `layers` isn't just aesthetics—it's measurably **fewer tokens, faster turns, and higher edit accuracy**.

## The "LOD Query" CLI (How an Agent Uses `layers`)

Instead of `read_file` on whole 2D files, an agent (or human) interacts via depth queries:

```bash
# 1. Whole-repo map at Z=0 (contracts + effects only)
layers map --depth 0

# 2. Module overview at Z=0..1 (contracts + flow)
layers view ledger --depth 0,1

# 3. Zoom into one symbol for editing (contract + impl + tests + rationale)
layers zoom ledger.transfer --layers contract,impl,test,why

# 4. Targeted symbol-layer edit (no full-file rewrite)
layers edit ledger.transfer@impl ...

# 5. Fast, minimal, structured check (only failures, JSON or ultra-compact)
layers check --format compact
layers test ledger.transfer --quiet
```

## Token-Efficiency Features for the Compiler

- **Strict, exhaustive static checking** so refactors return an exact list of affected symbols (`symbol@layer`) instead of runtime stack traces.
- **Compact diagnostic format:** e.g. `ledger.transfer@impl:4 type_mismatch expected=Money got=Int` (~12 tokens instead of 150).
- **Affected-slice reporting:** Changing `ledger.transfer@contract` immediately lists every caller that needs updating.

## How to Test If It Actually Works (Experiment Metrics)

Take the **same small app** (e.g., a 10–15 module mini banking/task/inventory system) written in:
1. Standard flat TypeScript / Python
2. `layers` (with the LOD CLI)

Run identical coding tasks (add a feature, fix a subtle bug, refactor a data type) and compare:
- **Total input + output tokens**
- **Number of agent turns**
- **Pass rate on first attempt / test suite**
- **Context size at peak**
