# Benchmarking TODO (Real OSS Repos Only)

## Rules & Constraints
- **Real repos only:** All active baselines and benchmark tests run on real open-source codebases in `benchmarks/oss/` with their real test suites and typecheckers/compilers. Synthetic sample repos (`enterprise-erp`, `go-erp`, `ledger-api`, `task-engine`) are retired from active benchmarking.
- **Model:** `Gemini Hydrogen (Medium)` for all arms (keeps focus on cheaper/faster models and preserves apples-to-apples comparisons).
- **Target:** Strict improvement over the last recorded measurement on every cycle (uncached input tokens, total input tokens, turns, tool calls, wall time) with **100% pass rate** (real repo compile/typecheck + real test suite).
- **Task Focus:** Play to `layers` MCP strengths:
  - Large real codebases (multi-file, 75–360+ source files)
  - Cross-file search & discovery (never spoon-feed exact file paths in prompts)
  - Cross-file debugging (tracing callers, callees, types, and invariants across modules)
  - Project-wide code edits & refactors (renames, signature changes, option propagation across 4–10+ files)

---

## 1. Establish & Beat the Real-OSS Multi-File Baseline

Suite definition: `benchmarks/tasks-oss-multifile.json`
Worktree setup: `node benchmarks/setup-oss-multifile.mjs`
Metrics collector & real-test verifier: `node benchmarks/collect-oss-multifile.mjs`

- [ ] **`zod-slug-validation`** (`colinhacks/zod`, TypeScript, 173 files — search + multi-file feature)
  - Real verification: `npx tsc --noEmit && npx jest src/__tests__/string.test.ts --no-coverage`
- [ ] **`fasthttp-header-helpers`** (`valyala/fasthttp`, Go, 217 files — cross-file search + project edit)
  - Real verification: `go test -run 'TestHeader|TestRequest|TestResponse' .`
- [ ] **`flask-strict-blueprint-endpoints`** (`pallets/flask`, Python, 75 files — cross-file sansio/runtime architecture)
  - Real verification: `uv run --with pytest --with werkzeug --with jinja2 --with itsdangerous --with click --with blinker --with markupsafe pytest tests/test_blueprints.py -q`
- [ ] **`ripgrep-printer-max-line-stat`** (`BurntSushi/ripgrep`, Rust, 92 files — project-wide multi-file refactor)
  - Real verification: `cargo test -p grep-printer --lib`

Run isolated side-by-side **No-MCP vs. `layers` MCP** pairs on `Gemini Hydrogen (Medium)`, record `benchmarks/metrics-oss-multifile.json`, and use it as the baseline to beat on every subsequent cycle.

---

## 2. Expand Real-OSS Multi-File Coverage (Next Wave)

- [ ] Add real **cross-file debugging** tasks (using deterministic bug-injection patches via `bugPatch` in `benchmarks/tasks-oss-multifile.json` so both arms debug the exact same failing multi-file test).
- [ ] Expand to additional real OSS repos already in `benchmarks/oss/` (`hono` 363 TS files, `express` 142 JS files, `libuv` 347 C files, `nlohmann-json` 237 C++ files, `sinatra` 107 Ruby files).

---

## 3. Re-measure `51bc315` Fixes on Real-OSS 16-Language Suite

Re-run the real OSS repos targeted by `51bc315` against `benchmarks/metrics-languages-mcp.json`:

- [ ] Ruby (`sinatra/sinatra`) — beat `20 turns | 50.7k uncached | 325k total | 41s`
- [ ] C++ (`nlohmann/json`) — beat `10 turns | 34.7k uncached | 133k total | 24s`
- [ ] C (`libuv/libuv`) — beat `9 turns | 32.4k uncached | 120k total | 24s`
- [ ] Bash (`nvm-sh/nvm`) — beat `14 turns | 42.4k uncached | 238k total | 32s`
- [ ] Go (`valyala/fasthttp`) — beat `21 turns | 89.4k uncached | 632k total | 97s`
- [ ] JavaScript (`expressjs/express`) — beat `8 turns | 30.1k uncached | 99k total | 19s`
- [ ] Kotlin (`square/okhttp`) — beat `13 turns | 46.7k uncached | 224k total | 29s`

---

## 4. Repeatable Optimization Loop

For every future optimization cycle:

1. `node benchmarks/setup-oss-multifile.mjs` to create fresh detached worktrees of the real OSS repos.
2. Run isolated side-by-side No-MCP vs. `layers` MCP arms on `Gemini Hydrogen (Medium)`.
3. `node benchmarks/collect-oss-multifile.mjs` — verifies 100% real-repo compile/test pass rate and computes deltas vs. No-MCP **and** vs. previous `benchmarks/metrics-oss-multifile.json`.
4. Keep only changes that strictly improve measurements without regressions.
5. Regenerate charts (`uv run --with matplotlib --with numpy benchmarks/generate_chart.py`) and update `README.md`.
