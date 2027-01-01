#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import {
  ensureDaemon,
  formatCompactApply,
  formatCompactExpand,
  formatCompactRefactor,
  formatCompactSlice,
  formatCompactUndo,
  requestDaemonWithAutoStart,
} from "./client.js";
import {
  ApplyEditsResponse,
  RefactorResponse,
  SliceResponse,
  UndoResponse,
} from "./types.js";
import { canonicalRoot } from "./util.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "layers_slice",
    description:
      "Token-budgeted working slice of connected symbols across 16 languages (TS/Go/Python + Rust/JS/C/C++/Java/C#/Ruby/PHP/Swift/Kotlin/Zig/Lua/Bash): bodies, scope, types, callees, tests, callers. Best for >=500 LOC files or multi-file refactors; skip for small single-file edits (<400 LOC).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query or symbol names" },
        seeds: { type: "array", items: { type: "string" }, description: "Symbol IDs (file::Symbol)" },
        file: { type: "string", description: "Optional file path or glob filter" },
        exclude_ids: { type: "array", items: { type: "string" }, description: "Symbol IDs to omit" },
        budget: { type: "number", description: "Max tokens (default 2200)" },
        include_callers: { type: "boolean", description: "Include up to 6 caller bodies" },
        format: { type: "string", enum: ["compact", "json"] },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_expand",
    description:
      "Expand symbol bodies, AST outline (file/symbol/repo), full types, callers, call path, raw line range, or symbol-annotated grep.",
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: { type: "string", enum: ["body", "contract", "types", "callers", "raw", "grep", "path", "outline"] },
        ids: { type: "array", items: { type: "string" } },
        file: { type: "string" },
        range: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        query: { type: "string" },
        glob: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        max_depth: { type: "number" },
        limit: { type: "number" },
        offset: { type: "number" },
        format: { type: "string", enum: ["compact", "json"] },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_apply",
    description:
      "Batched AST-addressed edits (prefer op='patch') with syntax check, auto-imports (TS/Go/Py), incremental typecheck (incl. cargo check for Rust), optional tests, and broken-caller expansion. Best for >=500 LOC files or multi-file edits.",
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        edits: {
          type: "array",
          items: {
            type: "object",
            description:
              "{op:'patch',id,sha,target,replacement}|{op:'patch',id,sha,edits:[{target,replacement}]}|{op:'replace',id,sha,code}|{op:'import',file,statement}|{op:'create',file,position:'top'|'bottom'|'after:<id>'|'inside:<id>',code}|{op:'delete',id,sha}",
          },
        },
        auto_imports: { type: "boolean" },
        verify: { type: "string", enum: ["types", "tests", "tests_all", "none"] },
        format: { type: "string", enum: ["compact", "json"] },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_refactor",
    description: "Compiler-grade multi-file rename on CPU.",
    inputSchema: {
      type: "object",
      required: ["op", "id", "new_name"],
      properties: {
        op: { type: "string", enum: ["rename"] },
        id: { type: "string" },
        new_name: { type: "string" },
        format: { type: "string", enum: ["compact", "json"] },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_undo",
    description: "Restore pre-edit snapshot (guards external edits unless force=true).",
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string" },
        force: { type: "boolean" },
        format: { type: "string", enum: ["compact", "json"] },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_index_tests",
    description: "Build dynamic symbol -> test map via V8 coverage (TS), go test -coverprofile (Go), or sys.settrace (Python).",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string" },
      },
    },
  },
];

function parseServerConfig(): { rootDir: string; allowedRoots: string[] } {
  const args = process.argv.slice(2);
  let rootDir = process.env.LAYERS_ROOT ?? process.cwd();
  const extraRoots: string[] = [];

  if (process.env.LAYERS_ALLOW_ROOTS) {
    for (const r of process.env.LAYERS_ALLOW_ROOTS.split(",")) {
      if (r.trim()) extraRoots.push(r.trim());
    }
  }

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) {
      rootDir = args[++i];
    } else if (args[i].startsWith("--root=")) {
      rootDir = args[i].slice("--root=".length);
    } else if (args[i] === "--allow-roots" && args[i + 1]) {
      for (const r of args[++i].split(",")) if (r.trim()) extraRoots.push(r.trim());
    } else if (args[i].startsWith("--allow-roots=")) {
      for (const r of args[i].slice("--allow-roots=".length).split(",")) {
        if (r.trim()) extraRoots.push(r.trim());
      }
    }
  }

  const canonicalMain = canonicalRoot(rootDir);
  const allowed = Array.from(new Set([canonicalMain, ...extraRoots.map((r) => canonicalRoot(r))]));
  return { rootDir: canonicalMain, allowedRoots: allowed };
}

function isRootAllowed(candidate: string, allowedRoots: string[]): boolean {
  const c = canonicalRoot(candidate);
  return allowedRoots.some((a) => c === a || c.startsWith(a + path.sep));
}

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(
  rootDir: string,
  allowedRoots: string[],
  req: JsonRpcRequest
): Promise<void> {
  // Notifications have no id -> no response
  if (req.id === undefined) return;

  try {
    if (req.method === "initialize") {
      // Speculatively pre-warm default workspace daemon in the background while
      // the LLM reads the user prompt, hiding cold-start indexing latency.
      void ensureDaemon(rootDir).catch(() => {});
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "layers-mcp", version: "0.2.0" },
        },
      });
    }

    if (req.method === "ping") {
      return send({ jsonrpc: "2.0", id: req.id, result: {} });
    }

    if (req.method === "tools/list") {
      return send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const targetRoot =
        typeof args.root === "string" && args.root.trim().length > 0
          ? canonicalRoot(args.root)
          : rootDir;
      if (!isRootAllowed(targetRoot, allowedRoots)) {
        return send({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32602,
            message: `Workspace root not allowed: ${targetRoot}. Start layers-mcp with --allow-roots to permit additional workspaces.`,
          },
        });
      }
      let endpoint: string;
      const payload: unknown = args;
      const useCompact = args.format !== "json";

      if (name === "layers_slice") {
        endpoint = "/slice";
      } else if (name === "layers_expand") {
        endpoint = "/expand";
      } else if (name === "layers_apply") {
        endpoint = "/apply";
      } else if (name === "layers_refactor") {
        endpoint = "/refactor";
      } else if (name === "layers_undo") {
        endpoint = "/undo";
      } else if (name === "layers_index_tests") {
        endpoint = "/index-tests";
      } else {
        return send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
      }

      const res = await requestDaemonWithAutoStart(targetRoot, "POST", endpoint, payload);
      const dataObj =
        res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
      const isError =
        res.status >= 400 ||
        typeof dataObj.error === "string" ||
        dataObj.status === "aborted" ||
        dataObj.status === "error";

      let text: string;
      if (!useCompact) {
        text = JSON.stringify(res.data);
      } else if (name === "layers_slice" && !isError) {
        text = formatCompactSlice(res.data as SliceResponse);
      } else if (name === "layers_expand") {
        text = formatCompactExpand(String(args.mode ?? ""), res.data);
      } else if (name === "layers_apply") {
        text = formatCompactApply(res.data as ApplyEditsResponse);
      } else if (name === "layers_refactor") {
        text = formatCompactRefactor(res.data as RefactorResponse);
      } else if (name === "layers_undo") {
        text = formatCompactUndo(res.data as UndoResponse);
      } else {
        text = JSON.stringify(res.data);
      }

      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text }],
          isError,
        },
      });
    }

    return send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32603, message: msg },
    });
  }
}

const { rootDir, allowedRoots } = parseServerConfig();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  void handleRequest(rootDir, allowedRoots, parsed as JsonRpcRequest);
});
