import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(ROOT, "benchmarks", "run-manifest-go.json"), "utf8")
);
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function parseTranscript(id) {
  const logPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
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
    totalInputTokens: uncachedInputTokens + cacheReadTokens,
    outputTokens,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

const results = [];
for (const entry of MANIFEST) {
  const worktree = path.join(ROOT, "benchmarks", "worktrees-go", entry.task, entry.arm);
  try {
    execFileSync(process.execPath, [CLI_PATH, "stop", "--root", worktree], { stdio: "ignore" });
  } catch {
    // ignore
  }

  let testPass = false;
  try {
    execFileSync("go", ["test", "-count=1", "./..."], { cwd: worktree, stdio: "ignore" });
    testPass = true;
  } catch {
    // fail
  }

  const diffStat = execFileSync("git", ["diff", "--shortstat"], {
    cwd: worktree,
    encoding: "utf8",
  }).trim();
  const metrics = parseTranscript(entry.id);
  results.push({ ...entry, testPass, diffStat, ...metrics });
}

fs.writeFileSync(
  path.join(ROOT, "benchmarks", "metrics-go.json"),
  JSON.stringify(results, null, 2)
);

console.log(JSON.stringify(results, null, 2));
