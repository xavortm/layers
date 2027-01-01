#!/usr/bin/env node
/**
 * Collect side-by-side No-MCP vs layers-MCP metrics for the real-OSS multi-file suite,
 * run each repo's real test/typecheck verification, and diff against the previous baseline.
 *
 * Usage:
 *   node benchmarks/collect-oss-multifile.mjs [manifestPath]
 *
 * Manifest format (benchmarks/run-manifest-oss-multifile.json):
 * [
 *   { "taskId": "zod-slug-validation", "noMcpId": "<conv-id>", "mcpId": "<conv-id>" }
 * ]
 */
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const TASKS_PATH = path.join(ROOT, "benchmarks", "tasks-oss-multifile.json");
const MANIFEST_PATH = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, "benchmarks", "run-manifest-oss-multifile.json");
const OUT_PATH = path.join(ROOT, "benchmarks", "metrics-oss-multifile.json");
const WT_ROOT = path.join(ROOT, "benchmarks", "worktrees-oss-multifile");
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function parseTranscript(id) {
  const logPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  let turns = 0;
  let toolCalls = 0;
  let layersMcpCalls = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let firstTs = null;
  let lastTs = null;

  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const tsVal = obj.created_at ? Date.parse(obj.created_at) : null;
    if (tsVal && !Number.isNaN(tsVal)) {
      if (firstTs === null) firstTs = tsVal;
      lastTs = tsVal;
    }
    if (obj.type === "PLANNER_RESPONSE") {
      turns++;
      uncachedInputTokens += Number(obj.input_tokens ?? 0);
      cacheReadTokens += Number(obj.cache_read_tokens ?? 0);
      outputTokens += Number(obj.output_tokens ?? 0);
      if (Array.isArray(obj.tool_calls)) {
        toolCalls += obj.tool_calls.length;
        for (const tc of obj.tool_calls) {
          if (tc?.name === "call_mcp_tool" && tc?.args?.ServerName === "layers") {
            layersMcpCalls++;
          }
        }
      }
    }
  }

  return {
    id,
    turns,
    toolCalls,
    layersMcpCalls,
    uncachedInputTokens,
    cacheReadTokens,
    totalInputTokens: uncachedInputTokens + cacheReadTokens,
    outputTokens,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

function pctDelta(base, cur) {
  if (!base) return 0;
  return Number((((cur - base) / base) * 100).toFixed(1));
}

function blendedCostUsd(m, outMult = 5) {
  // Default 5:1 (Claude Sonnet/Opus: $3 uncached, $0.30 cached, $15 output)
  // 8:1 (GPT-5 / Gemini Pro: $1.25 uncached, $0.125 cached, $10 output)
  if (outMult === 8) {
    return Number((((m.uncachedInputTokens ?? 0) * 1.25 + (m.cacheReadTokens ?? 0) * 0.125 + (m.outputTokens ?? 0) * 10) / 1e6).toFixed(4));
  }
  return Number((((m.uncachedInputTokens ?? 0) * 3 + (m.cacheReadTokens ?? 0) * 0.3 + (m.outputTokens ?? 0) * 15) / 1e6).toFixed(4));
}

function enrichMetrics(m) {
  return {
    ...m,
    costUsd5to1: blendedCostUsd(m, 5),
    costUsd8to1: blendedCostUsd(m, 8),
  };
}

function makeDelta(base, cur) {
  return {
    totalInputPct: pctDelta(base.totalInputTokens, cur.totalInputTokens),
    uncachedInputPct: pctDelta(base.uncachedInputTokens, cur.uncachedInputTokens),
    outputPct: pctDelta(base.outputTokens, cur.outputTokens),
    cost5to1Pct: pctDelta(base.costUsd5to1, cur.costUsd5to1),
    cost8to1Pct: pctDelta(base.costUsd8to1, cur.costUsd8to1),
    turnsPct: pctDelta(base.turns, cur.turns),
    toolCallsPct: pctDelta(base.toolCalls, cur.toolCalls),
    durationPct: pctDelta(base.durationSec, cur.durationSec),
  };
}

function verifyWorktree(task, wtDir) {
  try {
    execFileSync(process.execPath, [CLI_PATH, "stop", "--root", wtDir], { stdio: "ignore" });
  } catch {
    // ignore
  }
  const env = { ...process.env };
  if (task.env) {
    for (const [k, v] of Object.entries(task.env)) {
      env[k] = v.startsWith(".") ? path.resolve(wtDir, v) : v;
    }
  }
  let pass = false;
  try {
    execSync(task.verifyCmd, { cwd: wtDir, env, stdio: "ignore" });
    pass = true;
  } catch {
    pass = false;
  }
  const diffStat = execFileSync("git", ["diff", "--shortstat"], {
    cwd: wtDir,
    encoding: "utf8",
  }).trim();
  return { pass, diffStat };
}

const tasksById = new Map(JSON.parse(fs.readFileSync(TASKS_PATH, "utf8")).map((t) => [t.id, t]));
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
const prev = fs.existsSync(OUT_PATH) ? JSON.parse(fs.readFileSync(OUT_PATH, "utf8")) : null;
const prevById = new Map((prev?.results ?? []).map((r) => [r.taskId, r]));

const results = [];
for (const entry of manifest) {
  const task = tasksById.get(entry.taskId);
  if (!task) throw new Error(`Unknown taskId: ${entry.taskId}`);

  const noMcpWt = path.join(WT_ROOT, task.id, "no-mcp");
  const mcpWt = path.join(WT_ROOT, task.id, "layers-mcp");
  const wedgeWt = entry.wedgeId ? path.join(WT_ROOT, task.id, "layers-wedge") : null;

  const noMcpVerify = verifyWorktree(task, noMcpWt);
  const mcpVerify = verifyWorktree(task, mcpWt);
  const noMcp = enrichMetrics({ ...parseTranscript(entry.noMcpId), ...noMcpVerify });
  const mcp = enrichMetrics({ ...parseTranscript(entry.mcpId), ...mcpVerify });

  const delta = makeDelta(noMcp, mcp);

  let wedge = null;
  let wedgeDelta = null;
  if (entry.wedgeId && wedgeWt) {
    const wedgeVerify = verifyWorktree(task, wedgeWt);
    wedge = enrichMetrics({ ...parseTranscript(entry.wedgeId), ...wedgeVerify });
    wedgeDelta = makeDelta(noMcp, wedge);
  }

  const prevRun = prevById.get(task.id);
  const vsPreviousMcp = prevRun
    ? {
        totalInputPct: pctDelta(prevRun.mcp.totalInputTokens, mcp.totalInputTokens),
        uncachedInputPct: pctDelta(prevRun.mcp.uncachedInputTokens, mcp.uncachedInputTokens),
        turnsPct: pctDelta(prevRun.mcp.turns, mcp.turns),
        durationPct: pctDelta(prevRun.mcp.durationSec, mcp.durationSec),
      }
    : null;

  results.push({
    taskId: task.id,
    lang: task.lang,
    label: task.label,
    category: task.category,
    repo: task.repo,
    noMcp,
    mcp,
    wedge,
    delta,
    wedgeDelta,
    vsPreviousMcp,
  });
}

const payload = {
  generated_at: new Date().toISOString(),
  model: "Gemini Neon (Medium)",
  protocol: "3-arm Real OSS multi-file tasks (no file paths in prompt): No-MCP vs layers-MCP (full) vs layers-Wedge (layers read/nav + native edit_file)",
  results,
};

fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + "\n");
console.log(`Wrote ${results.length} real-OSS multi-file results to ${OUT_PATH}`);
for (const r of results) {
  const wStr = r.wedge
    ? ` | WEDGE: pass=${r.wedge.pass}, cost5:1 ${r.wedgeDelta.cost5to1Pct}%, out ${r.wedgeDelta.outputPct}%, uncached ${r.wedgeDelta.uncachedInputPct}%, turns ${r.noMcp.turns}->${r.wedge.turns}, ${r.wedge.durationSec}s`
    : "";
  console.log(
    `  ${r.taskId}: NO-MCP(pass=${r.noMcp.pass}, $${r.noMcp.costUsd5to1}, ${r.noMcp.turns}t, ${r.noMcp.durationSec}s) | FULL: pass=${r.mcp.pass}, cost5:1 ${r.delta.cost5to1Pct}%, out ${r.delta.outputPct}%, uncached ${r.delta.uncachedInputPct}%, turns ${r.noMcp.turns}->${r.mcp.turns}, ${r.mcp.durationSec}s${wStr}`
  );
}
