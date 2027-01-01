#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  formatCompactApply,
  formatCompactExpand,
  formatCompactRefactor,
  formatCompactSlice,
  formatCompactUndo,
  formatCompactVerify,
  requestDaemonWithAutoStart,
} from "./client.js";
import {
  ApplyEditsResponse,
  RefactorResponse,
  SliceResponse,
  UndoResponse,
  VerifyResponse,
} from "./types.js";
import { canonicalRoot, shouldEnableLayersForRoots } from "./util.js";

const SERVER_VERSION = "0.2.0";

const TOOLS = [
  {
    name: "layers_slice",
    description:
      "Token-budgeted working slice of connected symbols (TS/Go/Rust): editable bodies, scope, types, callee contracts, linked tests, and callers. Best for >=500 LOC or multi-file tasks.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (identifiers or text)" },
        seeds: {
          type: "array",
          items: { type: "string" },
          description: "Exact symbol IDs ('rel/path.ts::Symbol')",
        },
        file: { type: "string", description: "Relative path or glob filter" },
        exclude_ids: {
          type: "array",
          items: { type: "string" },
          description: "Symbol IDs to omit",
        },
        budget: { type: "number", description: "Max tokens (default 2350)" },
        include_callers: { type: "boolean", description: "Include up to 8 direct caller bodies" },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_expand",
    description:
      "Drill-down: symbol body, contracts, types, paginated callers, call path, raw lines, AST outline, or symbol-annotated grep.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: ["body", "contract", "types", "callers", "raw", "grep", "path", "outline", "batch"],
          description: "body=source, contract=sigs, types=defs, callers=refs, raw=lines, grep=search, path=call chain, outline=AST, batch=up to 6 sub-expands in 1 call",
        },
        requests: {
          type: "array",
          maxItems: 6,
          description: "Sub-expand requests for mode='batch' (each with mode + its params, max 6)",
          items: { type: "object", required: ["mode"] },
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Symbol IDs (body/contract/types/callers/outline)",
        },
        file: { type: "string", description: "Relative path (raw/outline) or glob (grep)" },
        range: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "1-indexed inclusive [start, end] for raw (negative from EOF)",
        },
        query: { type: "string", description: "Substring/regex pattern (grep)" },
        glob: { type: "string", description: "File glob filter (grep)" },
        context: { type: "number", description: "Context lines for grep (0-5, default auto)" },
        from: { type: "string", description: "Start symbol ID (path)" },
        to: { type: "string", description: "Target symbol ID (path)" },
        max_depth: { type: "number", description: "Max hops for path (default 6)" },
        limit: { type: "number", description: "Max results (callers/outline/grep)" },
        offset: { type: "number", description: "0-indexed offset (callers/outline)" },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_verify",
    description:
      "Post-edit check: refresh files in daemon, incremental typecheck (TS/Go/Rust), expand up to 5 broken callers, optional tests.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Edited file paths (omit for all)",
        },
        verify: {
          type: "string",
          enum: ["types", "tests", "tests_all"],
          description: "types (default), tests (targeted), or tests_all",
        },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_apply",
    description:
      "Batched AST edits (prefer op='patch') with syntax check, auto-imports (TS/Go), typecheck, optional tests, and broken-caller expansion.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        edits: {
          type: "array",
          description: "Atomic edit operations",
          items: {
            type: "object",
            required: ["op"],
            properties: {
              op: {
                type: "string",
                enum: ["patch", "replace", "create", "delete", "import"],
                description: "Edit kind",
              },
              id: { type: "string", description: "Target symbol ID (patch/replace/delete)" },
              sha: { type: "string", description: "8-char symbol SHA (patch/replace/delete)" },
              target: { type: "string", description: "Exact substring to replace (single-hunk patch)" },
              replacement: { type: "string", description: "Replacement text (single-hunk patch)" },
              edits: {
                type: "array",
                description: "Multiple {target, replacement} hunks (patch)",
                items: {
                  type: "object",
                  required: ["target", "replacement"],
                  properties: {
                    target: { type: "string", description: "Exact substring" },
                    replacement: { type: "string", description: "Replacement text" },
                  },
                },
              },
              code: { type: "string", description: "Full symbol source (replace/create)" },
              file: { type: "string", description: "Relative file path (create/import)" },
              position: {
                type: "string",
                description: "'top'|'bottom'|'after:<id>'|'inside:<id>' (create)",
              },
              statement: { type: "string", description: "Import statement or package (import)" },
            },
          },
        },
        auto_imports: { type: "boolean", description: "Auto-add missing TS/Go imports (default true)" },
        verify: {
          type: "string",
          enum: ["types", "tests", "tests_all", "none"],
          description: "Post-edit check (default 'types')",
        },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_refactor",
    description: "Multi-file symbol rename (TS/Go; disabled for Rust).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["op", "id", "new_name"],
      properties: {
        op: { type: "string", enum: ["rename"], description: "Operation" },
        id: { type: "string", description: "Symbol ID" },
        new_name: { type: "string", description: "New identifier" },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_undo",
    description: "Restore pre-edit snapshot from layers_apply/layers_refactor.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string", description: "Snapshot ID (default latest)" },
        force: { type: "boolean", description: "Overwrite external edits" },
        format: { type: "string", enum: ["compact", "json"], description: "Default 'compact'" },
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
  {
    name: "layers_index_tests",
    description: "Build symbol->test map via coverage (TS/Go) for targeted verify='tests'.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Workspace root path" },
      },
    },
  },
];

const WEDGE_TOOLS = [
  {
    name: "layers_slice",
    description:
      "Token-budgeted symbol slice (bodies, scope, types, contracts, tests, callers). Use for >=500 LOC or unfamiliar multi-file TS/Go/Rust tasks; skip for <400 LOC or known file paths.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        seeds: { type: "array", items: { type: "string" }, description: "Symbol IDs ('path::Sym')" },
        file: { type: "string", description: "Path/glob filter" },
        exclude_ids: { type: "array", items: { type: "string" } },
        budget: { type: "number", description: "Max tokens (2350)" },
        include_callers: { type: "boolean" },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_expand",
    description: "Drill-down: body, contract, types, callers, raw lines, grep, path, outline, or batch (<=6).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: ["body", "contract", "types", "callers", "raw", "grep", "path", "outline", "batch"],
        },
        requests: {
          type: "array",
          maxItems: 6,
          items: { type: "object", required: ["mode"] },
          description: "Sub-requests (batch)",
        },
        ids: { type: "array", items: { type: "string" } },
        file: { type: "string" },
        range: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "[start,end] 1-indexed (raw)",
        },
        query: { type: "string", description: "Pattern (grep)" },
        glob: { type: "string" },
        context: { type: "number" },
        from: { type: "string" },
        to: { type: "string" },
        max_depth: { type: "number" },
        limit: { type: "number" },
        offset: { type: "number" },
        root: { type: "string" },
      },
    },
  },
  {
    name: "layers_verify",
    description: "Post-edit check: refresh daemon, typecheck, expand broken callers, optional tests.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" }, description: "Edited paths (omit=all)" },
        verify: { type: "string", enum: ["types", "tests", "tests_all"] },
        root: { type: "string" },
      },
    },
  },
];

function parseServerConfig(): {
  rootDir: string;
  allowedRoots: string[];
  wedge: boolean;
  autoGate: boolean;
  minLoc: number;
} {
  const args = process.argv.slice(2);
  let rootDir = process.env.LAYERS_ROOT ?? process.cwd();
  let wedge = process.env.LAYERS_WEDGE === "1" || process.env.LAYERS_WEDGE === "true";
  let autoGate = process.env.LAYERS_AUTO_GATE === "1" || process.env.LAYERS_AUTO_GATE === "true";
  let minLoc = Number(process.env.LAYERS_MIN_LOC ?? 400);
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
    } else if (args[i] === "--wedge") {
      wedge = true;
    } else if (args[i] === "--auto-gate") {
      autoGate = true;
    } else if (args[i] === "--min-loc" && args[i + 1]) {
      minLoc = Number(args[++i]);
    } else if (args[i].startsWith("--min-loc=")) {
      minLoc = Number(args[i].slice("--min-loc=".length));
    }
  }

  if (!Number.isFinite(minLoc) || minLoc < 1) minLoc = 400;
  const canonicalMain = canonicalRoot(rootDir);
  const allowed = Array.from(new Set([canonicalMain, ...extraRoots.map((r) => canonicalRoot(r))]));
  return { rootDir: canonicalMain, allowedRoots: allowed, wedge, autoGate, minLoc: Math.floor(minLoc) };
}

function isRootAllowed(candidate: string, allowedRoots: string[]): boolean {
  const c = canonicalRoot(candidate);
  return allowedRoots.some((a) => c === a || c.startsWith(a + path.sep));
}

const config = parseServerConfig();
const allowedRoots = new Set<string>(config.allowedRoots);
let defaultRootDir = config.rootDir;
let lastToolsEnabled: boolean | null = null;

function areToolsEnabled(): boolean {
  if (!config.autoGate) return true;
  return shouldEnableLayersForRoots(allowedRoots, { minFileLines: config.minLoc });
}

const server = new Server(
  {
    name: "layers-mcp",
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      tools: { listChanged: true },
    },
  }
);

async function syncClientRoots(): Promise<void> {
  try {
    const caps = server.getClientCapabilities();
    if (!caps?.roots) return;
    const res = await server.listRoots();
    const clientRoots: string[] = [];
    for (const r of res.roots ?? []) {
      if (typeof r.uri === "string" && r.uri.startsWith("file://")) {
        try {
          const fsPath = canonicalRoot(fileURLToPath(r.uri));
          allowedRoots.add(fsPath);
          clientRoots.push(fsPath);
        } catch {
          // ignore malformed URI
        }
      }
    }
    if (clientRoots.length > 0 && !process.env.LAYERS_ROOT && !process.argv.some((a) => a.startsWith("--root"))) {
      defaultRootDir = clientRoots[0];
    }
    if (config.autoGate) {
      const enabled = areToolsEnabled();
      if (lastToolsEnabled !== null && enabled !== lastToolsEnabled) {
        lastToolsEnabled = enabled;
        await server.sendToolListChanged().catch(() => {});
      }
    }
  } catch {
    // Client may not support roots/list
  }
}

server.oninitialized = () => {
  // Do NOT auto-index process.cwd() on initialize (could be '/' or '$HOME' in GUI MCP clients).
  // Instead, discover allowed client roots via roots/list and start daemons lazily on first tool call.
  void syncClientRoots();
};

server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
  await syncClientRoots();
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const enabled = areToolsEnabled();
  lastToolsEnabled = enabled;
  if (!enabled) {
    return { tools: [] };
  }
  return { tools: config.wedge ? WEDGE_TOOLS : TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  const targetRoot =
    typeof args.root === "string" && args.root.trim().length > 0
      ? canonicalRoot(args.root)
      : defaultRootDir;

  if (!isRootAllowed(targetRoot, Array.from(allowedRoots))) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Workspace root not allowed: ${targetRoot}. Start layers-mcp with --allow-roots to permit additional workspaces.`
    );
  }

  if (config.wedge && name !== "layers_slice" && name !== "layers_expand" && name !== "layers_verify") {
    throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
  }

  let endpoint: string;
  const useCompact = args.format !== "json";

  if (name === "layers_slice") {
    endpoint = "/slice";
  } else if (name === "layers_expand") {
    endpoint = "/expand";
  } else if (name === "layers_verify") {
    endpoint = "/verify";
  } else if (name === "layers_apply") {
    endpoint = "/apply";
  } else if (name === "layers_refactor") {
    endpoint = "/refactor";
  } else if (name === "layers_undo") {
    endpoint = "/undo";
  } else if (name === "layers_index_tests") {
    endpoint = "/index-tests";
  } else {
    throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
  }

  const daemonArgs = useCompact ? { ...args, include_compact: true } : args;
  const res = await requestDaemonWithAutoStart(targetRoot, "POST", endpoint, daemonArgs);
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
  } else if (typeof dataObj.compact === "string" && !isError) {
    text = dataObj.compact;
  } else if (name === "layers_slice" && !isError) {
    text = formatCompactSlice(res.data as SliceResponse);
  } else if (name === "layers_expand") {
    text = formatCompactExpand(String(args.mode ?? ""), res.data);
  } else if (name === "layers_verify") {
    text = formatCompactVerify(res.data as VerifyResponse);
  } else if (name === "layers_apply") {
    text = formatCompactApply(res.data as ApplyEditsResponse);
  } else if (name === "layers_refactor") {
    text = formatCompactRefactor(res.data as RefactorResponse);
  } else if (name === "layers_undo") {
    text = formatCompactUndo(res.data as UndoResponse);
  } else {
    text = JSON.stringify(res.data);
  }

  return {
    content: [{ type: "text", text }],
    isError,
  };
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
