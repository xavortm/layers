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
  requestDaemon,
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
      "Retrieve a compact, token-budgeted working slice of connected TypeScript or Go symbols (editable bodies with enclosing scope, referenced types, 1-hop callee contracts, linked tests, and callers summary). Use ONLY when effective: large TypeScript/Go files (>=500 LOC, especially 800+ LOC) or multi-file refactors/navigation. Skip for small single-file edits (<400 LOC) or unsupported languages—use standard read_file/edit_file instead.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language or symbol search query" },
        seeds: {
          type: "array",
          items: { type: "string" },
          description: "Explicit symbol IDs (e.g. src/orders/order-service.ts::OrderService.placeOrder or pkg/orders/service.go::OrderService.PlaceOrder)",
        },
        exclude_ids: {
          type: "array",
          items: { type: "string" },
          description: "Symbol IDs already in context to omit from this slice (prevents redundant re-sending)",
        },
        budget: { type: "number", description: "Max token budget (default 2200)" },
        include_callers: {
          type: "boolean",
          description: "Include up to 6 direct caller bodies as editable items (ideal for signature refactors)",
        },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)" },
        root: { type: "string", description: "Optional workspace root directory (overrides server default)" },
      },
    },
  },
  {
    name: "layers_expand",
    description:
      "Expand symbol bodies, AST outlines/skeletons (file, class/struct, or workspace RepoMap), full types, paginated callers, call paths, raw file line ranges, or symbol-annotated workspace grep.",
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
        from: { type: "string", description: "Source symbol ID for mode='path'" },
        to: { type: "string", description: "Target symbol ID for mode='path'" },
        max_depth: { type: "number", description: "Max hops for mode='path' (default 6)" },
        limit: { type: "number" },
        offset: { type: "number" },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)" },
        root: { type: "string", description: "Optional workspace root directory" },
      },
    },
  },
  {
    name: "layers_apply",
    description:
      "Apply batched AST-addressed symbol edits (prefer op='patch' for minimal output tokens!), with shadow-splice syntax validation, automatic direct imports, incremental typecheck, optional test verification, and capped auto-expansion of broken external callers. Best for >=500 LOC TypeScript or Go files or multi-file edits; skip for small single-file edits (<400 LOC) where standard edit_file is faster and cheaper.",
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        edits: {
          type: "array",
          items: {
            type: "object",
            description:
              "One of: {op:'patch', id, sha, target, replacement} | {op:'patch', id, sha, edits:[{target, replacement}]} | {op:'replace', id, sha, code} | {op:'import', file, statement} | {op:'create', file, position:'top'|'bottom'|'after:<id>'|'inside:<id>', code} | {op:'delete', id, sha}",
          },
        },
        auto_imports: { type: "boolean", description: "Auto-insert unambiguous imports (default true)" },
        verify: {
          type: "string",
          enum: ["types", "tests", "tests_all", "none"],
          description: "Verification level after applying edits (default 'types')",
        },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)" },
        root: { type: "string", description: "Optional workspace root directory" },
      },
    },
  },
  {
    name: "layers_refactor",
    description: "Execute a deterministic compiler-grade multi-file rename on CPU in <100ms.",
    inputSchema: {
      type: "object",
      required: ["op", "id", "new_name"],
      properties: {
        op: { type: "string", enum: ["rename"] },
        id: { type: "string", description: "Symbol ID to rename" },
        new_name: { type: "string", description: "New valid identifier" },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)" },
        root: { type: "string", description: "Optional workspace root directory" },
      },
    },
  },
  {
    name: "layers_undo",
    description: "Restore files from an in-memory pre-edit snapshot (guards against clobbering external edits).",
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string" },
        force: { type: "boolean" },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)" },
        root: { type: "string", description: "Optional workspace root directory" },
      },
    },
  },
  {
    name: "layers_index_tests",
    description:
      "Run workspace test files once in parallel with V8 coverage (TS) or go test -coverprofile (Go) to build an exact dynamic symbol -> test file map (catches indirect DI & integration tests).",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Optional workspace root directory" },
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
      const socketPath = await ensureDaemon(targetRoot);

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

      const res = await requestDaemon(socketPath, "POST", endpoint, payload);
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
