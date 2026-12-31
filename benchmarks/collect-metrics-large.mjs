import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(ROOT, "benchmarks", "run-manifest-large.json"), "utf8")
);
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function parseTranscript(id) {
  const compactPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
  const logPath = compactPath;
  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  let turns = 0;
  let toolCalls = 0;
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
      if (Array.isArray(obj.tool_calls)) toolCalls += obj.tool_calls.length;
    }
  }

  return {
    turns,
    toolCalls,
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

const results = [];
const diffsByTask = new Map();

for (const entry of MANIFEST) {
  const worktree = path.join(ROOT, "benchmarks", "worktrees-large", entry.task, entry.arm);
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
  } catch {}
  try {
    execFileSync("npm", ["test"], { cwd: worktree, stdio: "ignore" });
    testPass = true;
  } catch {}

  const diffStat = execFileSync("git", ["diff", "--shortstat"], {
    cwd: worktree,
    encoding: "utf8",
  }).trim();
  const diff = execFileSync("git", ["diff"], { cwd: worktree, encoding: "utf8" });
  const metrics = parseTranscript(entry.id);

  results.push({ ...entry, typecheckPass, testPass, diffStat, ...metrics });
  if (!diffsByTask.has(entry.task)) diffsByTask.set(entry.task, []);
  diffsByTask.get(entry.task).push({ arm: entry.arm, typecheckPass, testPass, diff });
}

fs.writeFileSync(
  path.join(ROOT, "benchmarks", "metrics-large.json"),
  JSON.stringify(results, null, 2)
);

const perms = [
  ["armC-layers", "armA-raw"],
  ["armA-raw", "armC-layers"],
  ["armC-layers", "armA-raw"],
];
const labels = ["Solution A", "Solution B"];
const blindKey = {};
const mdLines = ["# Anonymized Large-Repo Benchmark Diffs (Round 2)\n"];
let idx = 0;
for (const [task, items] of diffsByTask) {
  const perm = perms[idx++ % perms.length];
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

fs.writeFileSync(
  path.join(ROOT, "benchmarks", "blind-key-large.json"),
  JSON.stringify(blindKey, null, 2)
);
fs.writeFileSync(
  path.join(ROOT, "benchmarks", "blind-diffs-large.md"),
  mdLines.join("\n")
);

console.log("Task | Arm | Pass | Turns | Tools | UncachedIn | CachedIn | OutputTok | Time(s)");
for (const r of results) {
  console.log(
    `${r.task} | ${r.arm} | ${r.typecheckPass && r.testPass ? "PASS" : "FAIL"} | ${r.turns} | ${r.toolCalls} | ${r.uncachedInputTokens} | ${r.cacheReadTokens} | ${r.outputTokens} | ${r.durationSec}`
  );
}
