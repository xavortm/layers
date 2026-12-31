import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

const RUNS = [
  { size: 50, arm: "raw", id: "5a4c68c6-27c2-4491-b83b-5081a2a1dd07" },
  { size: 50, arm: "layers", id: "9c9149ce-6abd-4acd-8351-ff4ca3ca9eab" },
  { size: 150, arm: "raw", id: "73e4016c-5dfd-479a-9389-3ed432796738" },
  { size: 150, arm: "layers", id: "d605f2d9-c125-4385-95ef-17987f8b60cd" },
  { size: 300, arm: "raw", id: "a49a743d-4bb7-4369-9bd3-a5c82aa1a1cb" },
  { size: 300, arm: "layers", id: "a71ee032-e1a6-4487-bfcc-570e92d0def3" },
  { size: 500, arm: "raw", id: "50a0f227-0447-4125-adb1-74f819136a6a" },
  { size: 500, arm: "layers", id: "1c185db5-d4a4-4b7c-ad17-04bc4d5becdf" },
  { size: 1000, arm: "raw", id: "3eabd468-9998-40e1-8a86-ad5415c0ad23" },
  { size: 1000, arm: "layers", id: "f699267f-b3c5-4105-8372-23f91b95b532" },
  { size: 2000, arm: "raw", id: "ae171966-5c72-4153-bd6a-9b5b981ff644" },
  { size: 2000, arm: "layers", id: "ddd81437-0c20-4dc2-bf61-fc2fd30ebc42" },
];

function parseTranscript(id) {
  const logPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  let turns = 0;
  let toolCalls = 0;
  let uncachedIn = 0;
  let cachedIn = 0;
  let outputTok = 0;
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
      uncachedIn += Number(obj.input_tokens ?? 0);
      cachedIn += Number(obj.cache_read_tokens ?? 0);
      outputTok += Number(obj.output_tokens ?? 0);
      if (Array.isArray(obj.tool_calls)) toolCalls += obj.tool_calls.length;
    }
  }

  return {
    turns,
    toolCalls,
    uncachedIn,
    cachedIn,
    totalIn: uncachedIn + cachedIn,
    outputTok,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

const rows = [];
for (const r of RUNS) {
  const dir = path.join(ROOT, "benchmarks", "crossover", `${r.arm}-${r.size}`);
  if (r.arm === "layers") {
    try {
      execFileSync(process.execPath, [CLI_PATH, "stop", "--root", dir], { stdio: "ignore" });
    } catch {}
  }
  let pass = false;
  try {
    execFileSync("npm", ["run", "typecheck"], { cwd: dir, stdio: "ignore" });
    execFileSync("npm", ["test"], { cwd: dir, stdio: "ignore" });
    pass = true;
  } catch {}
  const m = parseTranscript(r.id);
  rows.push({ ...r, pass, ...m });
}

console.log(
  "LOC | Arm | Pass | Turns | Tools | UncachedIn | CachedIn | TotalIn | OutTok | Time(s)"
);
for (const x of rows) {
  console.log(
    `${x.size} | ${x.arm} | ${x.pass ? "PASS" : "FAIL"} | ${x.turns} | ${x.toolCalls} | ${x.uncachedIn} | ${x.cachedIn} | ${x.totalIn} | ${x.outputTok} | ${x.durationSec}`
  );
}

console.log("\n=== DELTA (layers vs raw) ===");
for (const size of [50, 150, 300, 500, 1000, 2000]) {
  const raw = rows.find((r) => r.size === size && r.arm === "raw");
  const lay = rows.find((r) => r.size === size && r.arm === "layers");
  const pct = (a, b) => (((b - a) / Math.max(a, 1)) * 100).toFixed(1) + "%";
  console.log(
    `LOC ${String(size).padStart(4)}: UncachedIn ${pct(raw.uncachedIn, lay.uncachedIn).padStart(7)} | TotalIn ${pct(raw.totalIn, lay.totalIn).padStart(7)} | OutTok ${pct(raw.outputTok, lay.outputTok).padStart(7)} | Turns ${raw.turns}->${lay.turns} | Tools ${raw.toolCalls}->${lay.toolCalls} | Time ${raw.durationSec}s->${lay.durationSec}s`
  );
}
