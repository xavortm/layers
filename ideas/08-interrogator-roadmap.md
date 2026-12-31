# 08 — User-Advocate Technical Interrogation & Daily-Driver Roadmap

The 6 sharpest non-obvious questions audited directly against `src/` and `benchmarks/REPORT.md`:

| # | Question | Honest Status Today | Impact | Concrete Fix |
|---|---|---|---|---|
| 1 | **Monorepos & TS `references`?** | Single root `tsconfig.json` only; ignores `projectReferences` & per-package `paths` | **High** | Pool `LanguageService` instances per sub-`tsconfig` |
| 2 | **Edit latency at 1,500 files?** | `refreshAfterEdit()` calls `rebuildAll()` + full-project typecheck on every edit/save | **High** | File-incremental `SymbolIndex` + dirty/reverse-dep typecheck; benchmark on real OSS repo |
| 3 | **MCP `root` security & RAM cap?** | Per-call `root` can escape `--root`; no max-daemon LRU cap (10 repos = 10 daemons in RAM) | **High** | Lock MCP to `--root` by default (`--allow-roots` opt-in) + max 3–4 daemon LRU cap |
| 4 | **V8 coverage on Vitest/Jest?** | Hardcoded to `node --test`; bails out with 0 symbols on Vitest/Jest | **Med–High** | Reuse `detectTestRunner()` / Vitest V8 JSON output + invalidate on `applyEdits` |
| 5 | **Will agents organically pick `layers-mcp`?** | Unproven — benchmarks used forced-arm CLI prompts; `layers-mcp` not yet benchmarked mixed-tool | **Med–High** | Run mixed-tool MCP eval (native `read_file`/`edit_file` + `layers_*` both available) |
| 6 | **Functional/router TS (tRPC/Express) & non-TS?** | Class-centric (`extractFileSymbols` skips object-literal/router child methods); tightly coupled to `typescript` | **Medium** | Index object-literal/router properties as child symbols; commit to best-in-class TS for v1 |
