# 01 — The Z-Axis Layer Model

Every symbol (module, type, function) exists across vertical **layers** (`Z=0` to `Z=N`). You can view an entire codebase at a shallow Z-depth, then "zoom in" on a single node to inspect or edit deeper layers.

## Draft Layer Stack

| Depth | Layer | Contains | Default Visibility |
| :--- | :--- | :--- | :--- |
| `Z=0` | **Contract** | Name, types, inputs/outputs, explicit effects, invariants, public exports | Always loaded for dependencies & repo maps |
| `Z=1` | **Flow (Projected)** | Auto-projected from first-class `step` blocks inside `@impl` (zero duplication) | Loaded for modules being reasoned about |
| `Z=2` | **Implementation** | Concrete logic inside `step` blocks, algorithms, edge-case handling | Loaded *only* for symbols being edited |
| `Z=3` | **Ops / Aspects** | Logging, metrics, retries, caching, auth/permissions | Toggled on demand; never clutters `Z=1`/`Z=2` |
| `Z=4` | **Verification** | Unit tests, property tests, example I/O pairs pinned to the node | Loaded alongside `Z=2` when editing |
| `Z=5` | **Rationale** | *Why* decisions/workarounds exist, constraints, ADR/ticket links | Loaded before refactoring so load-bearing hacks aren't broken |

## Design Rules (Draft)

1. **No silent drift:** Shallow layers (`Z=0`, `Z=1`) must be *verified by the compiler* against `Z=2` (or projected from the same AST), never stale hand-written comments.
2. **No hidden effects:** Anything in `Z=3` (e.g., network retry, auth check) that affects observable behavior must surface as an effect/tag in `Z=0`.
3. **Local reasoning first:** Reading `Z=0` of callees + `Z=2` of the target function should be enough to edit safely without opening transitive dependencies.

## Open Questions to Play With

- [ ] Are 6 layers too many for a v0? Could v0 start with just **3–4 layers** (`Contract`, `Impl`, `Verify`, `Rationale` — or `Contract`, `Flow`, `Impl`, `Verify`)?
- [ ] Is `Z=1` (Flow) authored by hand and checked against `Z=2`, or auto-derived from `Z=2` (e.g. labeled blocks/steps)?
- [ ] Should layers apply at the **function/symbol level**, **module level**, or both?
- [ ] What happens when a function is tiny (3 lines)—should `Z=1` be optional/collapsed?
