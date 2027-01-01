#!/usr/bin/env node
/**
 * Real-world OSS benchmark & validation harness for layers (Python + Universal Rust Tree-sitter).
 * Runs against shallow-cloned GitHub repos in benchmarks/oss/ and writes benchmarks/metrics-universal.json.
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { LayersDaemon } from "../dist/daemon.js";
import { estimateTokens } from "../dist/util.js";

const OSS_DIR = path.resolve(import.meta.dirname, "oss");
const OUT_PATH = path.resolve(import.meta.dirname, "metrics-universal.json");

const REPOS = [
  { name: "flask", lang: "python", query: "Flask full_dispatch_request", largeFileHint: "src/flask/app.py" },
  { name: "ripgrep", lang: "rust", query: "SearchWorker search", largeFileHint: "crates/core/flags/defs.rs" },
  { name: "libuv", lang: "c", query: "uv_run", largeFileHint: "src/unix/core.c" },
  { name: "gson", lang: "java", query: "Gson fromJson", largeFileHint: "gson/src/main/java/com/google/gson/Gson.java" },
  { name: "sinatra", lang: "ruby", query: "Base call", largeFileHint: "lib/sinatra/base.rb" },
  { name: "express", lang: "javascript", query: "createApplication handle", largeFileHint: "lib/application.js" },
];

async function benchRepo(cfg) {
  const dir = path.join(OSS_DIR, cfg.name);
  if (!fs.existsSync(dir)) {
    return { name: cfg.name, skipped: true };
  }

  const t0 = performance.now();
  const daemon = new LayersDaemon(dir, 0);
  await daemon.ready();
  const indexMs = performance.now() - t0;

  const files = await daemon.host.getProjectFiles();
  let totalLines = 0;
  for (const f of files) {
    try {
      totalLines += fs.readFileSync(f, "utf8").split("\n").length;
    } catch {
      // ignore
    }
  }
  const allSyms = daemon.index.getAllSymbols();

  // Warm slice benchmark
  const ts0 = performance.now();
  const slice = await daemon.slicer.buildSlice({ query: cfg.query, budget: 2200 });
  const sliceMs = performance.now() - ts0;

  // Token compression on target large file
  let rawFileTokens = 0;
  let largeFileLines = 0;
  const largeAbs = path.join(dir, cfg.largeFileHint);
  if (fs.existsSync(largeAbs)) {
    const raw = fs.readFileSync(largeAbs, "utf8");
    rawFileTokens = estimateTokens(raw);
    largeFileLines = raw.split("\n").length;
  }
  const sliceTokens = slice.estimated_tokens;
  const compressionPct =
    rawFileTokens > 0 ? Number(((1 - sliceTokens / rawFileTokens) * 100).toFixed(1)) : null;

  // Rename latency check (computeRename only — does not mutate repo)
  let renameMs = null;
  let renameLocs = 0;
  const seedSym = slice.seeds[0] ? daemon.index.getSymbol(slice.seeds[0]) : allSyms[0];
  if (seedSym) {
    const tr0 = performance.now();
    const plan = await daemon.host.computeRename(seedSym, `${seedSym.name}_renamed`);
    renameMs = Number((performance.now() - tr0).toFixed(2));
    renameLocs = plan.totalLocations;
  }

  // Real patch + validate + undo sanity test on the first editable symbol!
  let editRoundtripMs = null;
  let editRoundtripOk = false;
  const editableFirst = slice.editable[0];
  if (editableFirst) {
    const sym = daemon.index.getSymbol(editableFirst.id);
    if (sym) {
      const commentPrefix = daemon.host.getLineCommentPrefix(sym.file);
      const firstLine = sym.code.split("\n")[0];
      const pad = " ".repeat(sym.column);
      const te0 = performance.now();
      const applyRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: sym.id,
            sha: sym.sha,
            target: firstLine,
            replacement: `${commentPrefix} layers-bench-marker\n${pad}${firstLine}`,
          },
        ],
        auto_imports: false,
        verify: "none",
      });
      if (applyRes.status === "ok" && applyRes.snapshot_id) {
        const undoRes = await daemon.editor.undo({ snapshot_id: applyRes.snapshot_id });
        editRoundtripOk = undoRes.status === "ok";
      }
      editRoundtripMs = Number((performance.now() - te0).toFixed(2));
    }
  }

  daemon.host.dispose();

  return {
    name: cfg.name,
    detected_languages: daemon.host.languages,
    files: files.length,
    total_loc: totalLines,
    symbols: allSyms.length,
    index_ms: Number(indexMs.toFixed(1)),
    loc_per_sec: Math.round((totalLines / indexMs) * 1000),
    slice_ms: Number(sliceMs.toFixed(2)),
    slice_tokens: sliceTokens,
    large_file: cfg.largeFileHint,
    large_file_loc: largeFileLines,
    large_file_raw_tokens: rawFileTokens,
    token_savings_vs_raw_file_pct: compressionPct,
    rename_ms: renameMs,
    rename_locations: renameLocs,
    edit_undo_ms: editRoundtripMs,
    edit_undo_ok: editRoundtripOk,
  };
}

const results = [];
for (const r of REPOS) {
  results.push(await benchRepo(r));
}

fs.writeFileSync(OUT_PATH, JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 2));

console.log("\n=== Real GitHub OSS Benchmark Results ===\n");
console.log(
  "Repo".padEnd(10) +
    "Langs".padEnd(18) +
    "Files".padStart(6) +
    "LOC".padStart(8) +
    "Syms".padStart(7) +
    "Index".padStart(9) +
    "LOC/s".padStart(10) +
    "Slice".padStart(8) +
    "TokSave".padStart(9) +
    "Rename".padStart(9) +
    "Edit+Undo".padStart(11)
);
console.log("-".repeat(105));
for (const r of results) {
  if (r.skipped) {
    console.log(`${r.name.padEnd(10)} SKIPPED`);
    continue;
  }
  console.log(
    r.name.padEnd(10) +
      r.detected_languages.join(",").slice(0, 17).padEnd(18) +
      String(r.files).padStart(6) +
      String(r.total_loc).padStart(8) +
      String(r.symbols).padStart(7) +
      `${r.index_ms}ms`.padStart(9) +
      `${(r.loc_per_sec / 1000).toFixed(0)}k/s`.padStart(10) +
      `${r.slice_ms}ms`.padStart(8) +
      (r.token_savings_vs_raw_file_pct !== null ? `${r.token_savings_vs_raw_file_pct}%` : "-").padStart(9) +
      (r.rename_ms !== null ? `${r.rename_ms}ms` : "-").padStart(9) +
      `${r.edit_undo_ok ? "OK" : "FAIL"}(${r.edit_undo_ms ?? "-"}ms)`.padStart(11)
  );
}
console.log(`\nSaved to ${OUT_PATH}`);
