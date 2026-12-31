import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(ROOT, "benchmarks", "run-manifest.json"), "utf8")
);
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function parseTranscript(id) {
  const compactPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
  const fullPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript_full.jsonl");
  const logPath = fs.existsSync(compactPath) ? compactPath : fullPath;
  if (!fs.existsSync(logPath)) {
    return {
      turns: 0,
      toolCalls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      durationSec: 0,
    };
  }
  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  let turns = 0;
  let toolCalls = 0;
  let inputTokens = 0;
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
      inputTokens += Number(obj.input_tokens ?? 0);
      cacheReadTokens += Number(obj.cache_read_tokens ?? 0);
      outputTokens += Number(obj.output_tokens ?? 0);
      if (Array.isArray(obj.tool_calls)) {
        toolCalls += obj.tool_calls.length;
      }
    }
  }

  return {
    turns,
    toolCalls,
    uncachedInputTokens: inputTokens,
    cacheReadTokens,
    totalInputTokens: inputTokens + cacheReadTokens,
    outputTokens,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

const results = [];
const diffsByTask = new Map();

for (const entry of MANIFEST) {
  const worktree = path.join(ROOT, "benchmarks", "worktrees", entry.task, entry.arm);
  try {
    execFileSync(process.execPath, [CLI_PATH, "stop", "--root", worktree], { stdio: "ignore" });
  } catch {
    // ignore
  }

  let typecheckPass = false;
  let testPass = false;
  try {
    execFileSync("npm", ["run", "typecheck"], { cwd: worktree, stdio: "ignore" });
    typecheckPass = true;
  } catch {
    // failed
  }
  try {
    execFileSync("npm", ["test"], { cwd: worktree, stdio: "ignore" });
    testPass = true;
  } catch {
    // failed
  }

  const diffStat = execFileSync("git", ["diff", "--shortstat"], {
    cwd: worktree,
    encoding: "utf8",
  }).trim();
  const diff = execFileSync("git", ["diff"], { cwd: worktree, encoding: "utf8" });
  const metrics = parseTranscript(entry.id);

  results.push({
    ...entry,
    typecheckPass,
    testPass,
    diffStat,
    ...metrics,
  });

  if (!diffsByTask.has(entry.task)) diffsByTask.set(entry.task, []);
  diffsByTask.get(entry.task).push({ arm: entry.arm, typecheckPass, testPass, diff });
}

fs.writeFileSync(
  path.join(ROOT, "benchmarks", "metrics.json"),
  JSON.stringify(results, null, 2)
);

// Generate deterministic anonymized blind diffs (X, Y, Z) for Neon judge
const permutations = [
  ["armB-lsp", "armC-layers", "armA-raw"],
  ["armC-layers", "armA-raw", "armB-lsp"],
  ["armA-raw", "armC-layers", "armB-lsp"],
  ["armB-lsp", "armA-raw", "armC-layers"],
];
const labels = ["Solution X", "Solution Y", "Solution Z"];
const blindKey = {};
const mdLines = ["# Anonymized Benchmark Diffs for Blind Quality Grading\n"];

let taskIdx = 0;
for (const [task, items] of diffsByTask) {
  const perm = permutations[taskIdx % permutations.length];
  taskIdx++;
  blindKey[task] = {};
  mdLines.push(`## Task: ${task}\n`);
  perm.forEach((arm, i) => {
    const label = labels[i];
    blindKey[task][label] = arm;
    const item = items.find((x) => x.arm === arm);
    mdLines.push(
      `### ${label} (typecheck: ${item.typecheckPass ? "PASS" : "FAIL"}, tests: ${item.testPass ? "PASS" : "FAIL"})\n`,
      "```diff",
      item.diff.trim(),
      "```\n"
    );
  });
}

fs.writeFileSync(path.join(ROOT, "benchmarks", "blind-key.json"), JSON.stringify(blindKey, null, 2));
fs.writeFileSync(path.join(ROOT, "benchmarks", "blind-diffs.md"), mdLines.join("\n"));

// Print compact summary table
console.log("Task | Arm | Pass | Turns | Tools | UncachedIn | CachedIn | OutputTok | Time(s)");
for (const r of results) {
  console.log(
    `${r.task} | ${r.arm} | ${r.typecheckPass && r.testPass ? "PASS" : "FAIL"} | ${r.turns} | ${r.toolCalls} | ${r.uncachedInputTokens} | ${r.cacheReadTokens} | ${r.outputTokens} | ${r.durationSec}`
  );
}
