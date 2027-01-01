#!/usr/bin/env node
/**
 * Collect real end-to-end MCP vs No-MCP agent metrics across all 16 languages
 * from subagent conversation transcripts.
 * Writes benchmarks/metrics-languages-mcp.json.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAIN_DIR = "/Users/alex/.gemini/antigravity-cli/brain";
const OUT_PATH = path.join(ROOT, "benchmarks", "metrics-languages-mcp.json");

const RUNS = [
  {
    lang: "typescript",
    label: "TypeScript",
    backend: "dedicated",
    repo: "colinhacks/zod",
    file: "src/types.ts",
    fileLoc: 5477,
    noMcpId: "40138940-9985-4167-88be-6e81b29ef6a9",
    mcpId: "ea6e2071-b03b-4560-b641-8902f535c6e2",
    existingJson: "metrics-ts-oss-zod.json",
  },
  {
    lang: "go",
    label: "Go",
    backend: "dedicated",
    repo: "valyala/fasthttp",
    file: "header.go",
    fileLoc: 5507,
    noMcpId: "7dcba2dc-c2fd-40f5-b5a4-ab5aa2bf0d37",
    mcpId: "74ccf528-14bc-436f-b46d-25bdc7ecd7db",
  },
  {
    lang: "python",
    label: "Python",
    backend: "dedicated",
    repo: "pallets/flask",
    file: "src/flask/app.py",
    fileLoc: 1687,
    noMcpId: "8ff15e70-3d76-4968-83ea-beaf8c846f2d",
    mcpId: "387ed98a-e9fd-4592-a098-765a59e862ca",
  },
  {
    lang: "rust",
    label: "Rust",
    backend: "tree-sitter",
    repo: "BurntSushi/ripgrep",
    file: "crates/core/flags/defs.rs",
    fileLoc: 8154,
    noMcpId: "f56c6df5-9bc2-485e-ab09-dc37bde08502",
    mcpId: "e339d29e-3bf6-427b-96d7-3ea602cf9d34",
  },
  {
    lang: "javascript",
    label: "JavaScript",
    backend: "tree-sitter",
    repo: "expressjs/express",
    file: "lib/application.js",
    fileLoc: 640,
    noMcpId: "141c58ca-c135-439b-9bc0-1e88eb88151a",
    mcpId: "ede8f3e4-238b-4b54-8ac9-471a512d3dda",
  },
  {
    lang: "c",
    label: "C",
    backend: "tree-sitter",
    repo: "libuv/libuv",
    file: "src/unix/core.c",
    fileLoc: 2210,
    noMcpId: "1857707f-a061-4edf-8d26-1017838f1c2b",
    mcpId: "6d457232-daf4-4279-90e3-a43722713ac3",
  },
  {
    lang: "cpp",
    label: "C++",
    backend: "tree-sitter",
    repo: "nlohmann/json",
    file: "include/nlohmann/json.hpp",
    fileLoc: 8839,
    noMcpId: "5de8ef0a-dc40-4f35-9180-4bdf0e08c6c3",
    mcpId: "3a04464a-8020-414f-923a-bb0d1c6330e5",
  },
  {
    lang: "java",
    label: "Java",
    backend: "tree-sitter",
    repo: "google/gson",
    file: "Gson.java",
    fileLoc: 1289,
    noMcpId: "ac2ecf49-0250-47d0-a19e-ea945596a4a4",
    mcpId: "4fae65e1-dff9-475d-8215-a9b47998efb8",
  },
  {
    lang: "csharp",
    label: "C#",
    backend: "tree-sitter",
    repo: "JamesNK/Newtonsoft.Json",
    file: "JToken.cs",
    fileLoc: 2863,
    noMcpId: "b30d59b5-0e74-4549-b98f-75365f2da448",
    mcpId: "bcc316bd-0855-412f-b4f4-67cc60e2e780",
  },
  {
    lang: "ruby",
    label: "Ruby",
    backend: "tree-sitter",
    repo: "sinatra/sinatra",
    file: "lib/sinatra/base.rb",
    fileLoc: 2171,
    noMcpId: "5566ddbc-d882-47d5-900a-02099b6d68d0",
    mcpId: "3f2823dd-2394-493a-98bf-c6fc371199a3",
  },
  {
    lang: "php",
    label: "PHP",
    backend: "tree-sitter",
    repo: "Seldaek/monolog",
    file: "src/Monolog/Logger.php",
    fileLoc: 827,
    noMcpId: "0369b6c4-85b1-425e-bca7-69d7d972fa41",
    mcpId: "3abf522f-890e-480a-aa7f-bab27d9c5254",
  },
  {
    lang: "swift",
    label: "Swift",
    backend: "tree-sitter",
    repo: "Alamofire/Alamofire",
    file: "Source/Core/Session.swift",
    fileLoc: 1441,
    noMcpId: "d35524ae-b614-41d9-beec-2ecffa5615c4",
    mcpId: "ceebe25e-3865-4b1e-b8e0-ac64e6ac14b4",
  },
  {
    lang: "kotlin",
    label: "Kotlin",
    backend: "tree-sitter",
    repo: "square/okhttp",
    file: "HttpUrl.kt",
    fileLoc: 1816,
    noMcpId: "f63c8be2-885f-4ad9-84af-58481bda687e",
    mcpId: "7c6a7b26-e756-43f5-b905-e7b31bd7457d",
  },
  {
    lang: "zig",
    label: "Zig",
    backend: "tree-sitter",
    repo: "zigtools/zls",
    file: "src/analysis.zig",
    fileLoc: 7052,
    noMcpId: "70928518-5b44-4c1a-9058-f814c279fede",
    mcpId: "0014e2fd-6171-47d7-862f-b11205296f8b",
  },
  {
    lang: "lua",
    label: "Lua",
    backend: "tree-sitter",
    repo: "lunarmodules/Penlight",
    file: "lua/pl/xml.lua",
    fileLoc: 1185,
    noMcpId: "ffda52a5-4307-408e-b53e-a77336beea7c",
    mcpId: "cb00cc43-9c8b-485b-ba5e-82d6b24102de",
  },
  {
    lang: "bash",
    label: "Bash",
    backend: "tree-sitter",
    repo: "nvm-sh/nvm",
    file: "nvm.sh",
    fileLoc: 8240,
    noMcpId: "480eee0b-4dd5-4272-bda3-37c6dc5b42ce",
    mcpId: "20754bff-b39e-4d56-9828-87de6fb769f6",
  },
];

function parseTranscript(id) {
  const compactPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript.jsonl");
  const fullPath = path.join(BRAIN_DIR, id, ".system_generated", "logs", "transcript_full.jsonl");
  const logPath = fs.existsSync(compactPath) ? compactPath : fullPath;
  if (!fs.existsSync(logPath)) return null;

  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  let turns = 0;
  let toolCalls = 0;
  let layersMcpCalls = 0;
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
        for (const tc of obj.tool_calls) {
          const name = tc?.name || tc?.tool_name || "";
          const raw = JSON.stringify(tc);
          if (name.includes("layers") || raw.includes('"layers"') || raw.includes("layers_")) {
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
    uncachedInputTokens: inputTokens,
    cacheReadTokens,
    totalInputTokens: inputTokens + cacheReadTokens,
    outputTokens,
    durationSec: firstTs && lastTs ? Number(((lastTs - firstTs) / 1000).toFixed(1)) : 0,
  };
}

function getDiffStat(lang, arm) {
  const dir = path.join(ROOT, "benchmarks", "worktrees-langs", lang, arm);
  if (!fs.existsSync(dir)) return null;
  try {
    return execFileSync("git", ["diff", "--shortstat"], { cwd: dir, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function pctDelta(base, cur) {
  if (!base) return 0;
  return Number((((cur - base) / base) * 100).toFixed(1));
}

const results = [];
for (const r of RUNS) {
  let noMcp = parseTranscript(r.noMcpId);
  let mcp = parseTranscript(r.mcpId);

  if ((!noMcp || !mcp) && r.existingJson) {
    const arr = JSON.parse(fs.readFileSync(path.join(ROOT, "benchmarks", r.existingJson), "utf8"));
    const a = arr.find((x) => x.arm === "armA-raw");
    const b = arr.find((x) => x.arm === "armC-layers");
    if (!noMcp && a) {
      noMcp = {
        id: a.id,
        turns: a.turns,
        toolCalls: a.toolCalls,
        layersMcpCalls: 0,
        uncachedInputTokens: a.uncachedInputTokens,
        cacheReadTokens: a.cacheReadTokens,
        totalInputTokens: a.totalInputTokens,
        outputTokens: a.outputTokens,
        durationSec: a.durationSec,
      };
    }
    if (!mcp && b) {
      mcp = {
        id: b.id,
        turns: b.turns,
        toolCalls: b.toolCalls,
        layersMcpCalls: -1,
        uncachedInputTokens: b.uncachedInputTokens,
        cacheReadTokens: b.cacheReadTokens,
        totalInputTokens: b.totalInputTokens,
        outputTokens: b.outputTokens,
        durationSec: b.durationSec,
      };
    }
  }

  results.push({
    lang: r.lang,
    label: r.label,
    backend: r.backend,
    repo: r.repo,
    file: r.file,
    fileLoc: r.fileLoc,
    noMcp: { ...noMcp, diffStat: getDiffStat(r.lang, "no-mcp") },
    mcp: { ...mcp, diffStat: getDiffStat(r.lang, "mcp") },
    delta: {
      totalInputPct: pctDelta(noMcp.totalInputTokens, mcp.totalInputTokens),
      uncachedInputPct: pctDelta(noMcp.uncachedInputTokens, mcp.uncachedInputTokens),
      turnsPct: pctDelta(noMcp.turns, mcp.turns),
      toolCallsPct: pctDelta(noMcp.toolCalls, mcp.toolCalls),
      durationPct: pctDelta(noMcp.durationSec, mcp.durationSec),
    },
  });
}

fs.writeFileSync(
  OUT_PATH,
  JSON.stringify(
    {
      generated_at: new Date().toISOString(),
      model: "Gemini Hydrogen (Medium)",
      protocol: "Isolated side-by-side No-MCP vs layers MCP (neutral prompt, zero pre-prompting)",
      results,
    },
    null,
    2
  )
);

console.log(
  "\nLanguage".padEnd(13) +
    "Repo".padEnd(24) +
    "MCPUsed".padStart(8) +
    "Turns".padStart(9) +
    "Tools".padStart(9) +
    "TotalIn (NoMCP->MCP)".padStart(23) +
    "TotΔ%".padStart(8) +
    "UncΔ%".padStart(8) +
    "Time(s)".padStart(12)
);
console.log("-".repeat(114));
let sumNoTot = 0, sumMcpTot = 0, sumNoUnc = 0, sumMcpUnc = 0, wins = 0;
for (const x of results) {
  sumNoTot += x.noMcp.totalInputTokens;
  sumMcpTot += x.mcp.totalInputTokens;
  sumNoUnc += x.noMcp.uncachedInputTokens;
  sumMcpUnc += x.mcp.uncachedInputTokens;
  if (x.delta.totalInputPct < 0) wins++;
  const totStr = `${(x.noMcp.totalInputTokens / 1000).toFixed(0)}k->${(x.mcp.totalInputTokens / 1000).toFixed(0)}k`;
  console.log(
    x.label.padEnd(12) +
      x.repo.padEnd(24) +
      String(x.mcp.layersMcpCalls).padStart(8) +
      `${x.noMcp.turns}->${x.mcp.turns}`.padStart(9) +
      `${x.noMcp.toolCalls}->${x.mcp.toolCalls}`.padStart(9) +
      totStr.padStart(23) +
      `${x.delta.totalInputPct >= 0 ? "+" : ""}${x.delta.totalInputPct}%`.padStart(8) +
      `${x.delta.uncachedInputPct >= 0 ? "+" : ""}${x.delta.uncachedInputPct}%`.padStart(8) +
      `${x.noMcp.durationSec}->${x.mcp.durationSec}`.padStart(12)
  );
}
console.log("-".repeat(114));
console.log(
  `TOTAL (${wins}/${results.length} wins): TotalIn ${(sumNoTot / 1000).toFixed(0)}k -> ${(sumMcpTot / 1000).toFixed(0)}k (${pctDelta(sumNoTot, sumMcpTot)}%) | Uncached ${(sumNoUnc / 1000).toFixed(0)}k -> ${(sumMcpUnc / 1000).toFixed(0)}k (${pctDelta(sumNoUnc, sumMcpUnc)}%)`
);
console.log(`Saved to ${OUT_PATH}`);
