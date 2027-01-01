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
import { canonicalRoot } from "./util.js";

const SERVER_VERSION = "0.2.0";

const TOOLS = [
  {
    name: "layers_slice",
    description:
      "Token-budgeted working slice of connected symbols (TypeScript, Go, Rust): returns editable bodies, enclosing scope, types, callee contracts, linked tests (with line counts & tails), and caller summaries in one shot. Best for >=500 LOC files or multi-file tasks; skip for small single-file edits (<400 LOC).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language or identifier search query (e.g. 'ZodString StringValidation' or 'Stats add_matched_lines')",
        },
        seeds: {
          type: "array",
          items: { type: "string" },
          description: "Exact symbol IDs to seed the slice (format: 'rel/path.ts::SymbolName')",
        },
        file: {
          type: "string",
          description: "Optional relative file path or glob filter (e.g. 'src/types.ts' or 'crates/printer/**')",
        },
        exclude_ids: {
          type: "array",
          items: { type: "string" },
          description: "Symbol IDs already seen that should be omitted from this slice",
        },
        budget: {
          type: "number",
          description: "Max token budget for the slice (default 2350, stays inline without spilling)",
        },
        include_callers: {
          type: "boolean",
          description: "When true, include up to 8 direct caller bodies in the editable section",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: {
          type: "string",
          description: "Absolute path to the workspace root directory",
        },
      },
    },
  },
  {
    name: "layers_expand",
    description:
      "Targeted drill-down escape hatch: expand symbol bodies, AST outline (file/symbol/workspace), full type definitions, paginated callers, shortest call path, raw file line range, or symbol-annotated workspace grep.",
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
          enum: ["body", "contract", "types", "callers", "raw", "grep", "path", "outline"],
          description: "Expansion mode: 'body' (full symbol source), 'contract' (signatures), 'types' (full type defs), 'callers' (paginated callers), 'raw' (line range), 'grep' (symbol-annotated search), 'path' (call chain), 'outline' (AST outline)",
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Symbol IDs for modes 'body', 'contract', 'types', 'callers', or symbol-scoped 'outline'",
        },
        file: {
          type: "string",
          description: "Relative file path for modes 'raw', file-scoped 'outline', or as a glob filter for 'grep'",
        },
        range: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "1-indexed inclusive [startLine, endLine] range for mode='raw' (negative values count from EOF, e.g. [-50, -1] for last 50 lines)",
        },
        query: {
          type: "string",
          description: "Case-insensitive substring or regex search pattern for mode='grep'",
        },
        glob: {
          type: "string",
          description: "Optional file glob filter for mode='grep' (e.g. 'src/**/*.ts' or 'crates/printer/**')",
        },
        context: {
          type: "number",
          description: "Surrounding verbatim context lines for mode='grep' (default: auto 2 when <=10 matches, 0 otherwise; max 5)",
        },
        from: {
          type: "string",
          description: "Starting symbol ID for mode='path'",
        },
        to: {
          type: "string",
          description: "Target symbol ID for mode='path'",
        },
        max_depth: {
          type: "number",
          description: "Maximum hop depth for mode='path' (default 6)",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return for 'callers', 'outline', or 'grep'",
        },
        offset: {
          type: "number",
          description: "0-indexed pagination offset for 'callers' or 'outline'",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: {
          type: "string",
          description: "Absolute path to the workspace root directory",
        },
      },
    },
  },
  {
    name: "layers_verify",
    description:
      "Fast post-edit verification after native file edits: refreshes touched files in the hot daemon, runs incremental typecheck (TS/Go/cargo check), auto-expands up to 5 broken external callers, and optionally runs targeted or full tests in one call.",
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
          description: "Workspace-relative or absolute paths of edited files to refresh and verify (omit to check all project files)",
        },
        verify: {
          type: "string",
          enum: ["types", "tests", "tests_all"],
          description: "Verification level: 'types' (default, fast incremental typecheck + broken callers), 'tests' (targeted tests), or 'tests_all' (full test suite)",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: {
          type: "string",
          description: "Absolute path to the workspace root directory",
        },
      },
    },
  },
  {
    name: "layers_apply",
    description:
      "Optional batched AST-addressed edit engine (prefer op='patch') with syntax validation, auto-imports (TS/Go), incremental typecheck, optional tests, and broken-caller expansion. Native edit_file + layers_verify is also supported.",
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
          description: "List of atomic edit operations applied in one transaction",
          items: {
            type: "object",
            required: ["op"],
            properties: {
              op: {
                type: "string",
                enum: ["patch", "replace", "create", "delete", "import"],
                description: "Operation kind",
              },
              id: {
                type: "string",
                description: "Target symbol ID (required for 'patch', 'replace', 'delete')",
              },
              sha: {
                type: "string",
                description: "8-char symbol SHA from layers_slice/layers_expand (required for 'patch', 'replace', 'delete')",
              },
              target: {
                type: "string",
                description: "Exact substring inside the symbol to replace (single-hunk shorthand for op='patch')",
              },
              replacement: {
                type: "string",
                description: "Replacement text for single-hunk op='patch'",
              },
              edits: {
                type: "array",
                description: "Multiple {target, replacement} hunks within the same symbol for op='patch'",
                items: {
                  type: "object",
                  required: ["target", "replacement"],
                  properties: {
                    target: { type: "string", description: "Exact substring to replace" },
                    replacement: { type: "string", description: "Replacement text" },
                  },
                },
              },
              code: {
                type: "string",
                description: "Full symbol source code (required for op='replace' and op='create')",
              },
              file: {
                type: "string",
                description: "Workspace-relative file path (required for op='create' and op='import')",
              },
              position: {
                type: "string",
                description: "Insertion position for op='create': 'top', 'bottom', 'after:<symbolId>', or 'inside:<symbolId>'",
              },
              statement: {
                type: "string",
                description: "Import statement or package path for op='import'",
              },
            },
          },
        },
        auto_imports: {
          type: "boolean",
          description: "Automatically add missing imports for TS/Go (default true)",
        },
        verify: {
          type: "string",
          enum: ["types", "tests", "tests_all", "none"],
          description: "Post-edit verification level (default 'types')",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: {
          type: "string",
          description: "Absolute path to the workspace root directory",
        },
      },
    },
  },
  {
    name: "layers_refactor",
    description:
      "Compiler-grade multi-file symbol rename on CPU (TypeScript and Go; disabled for Rust to prevent unsafe text-based corruption).",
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
        op: { type: "string", enum: ["rename"], description: "Refactor operation ('rename')" },
        id: { type: "string", description: "Symbol ID to rename" },
        new_name: { type: "string", description: "New valid identifier name" },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: { type: "string", description: "Absolute path to the workspace root directory" },
      },
    },
  },
  {
    name: "layers_undo",
    description: "Restore pre-edit snapshot from layers_apply or layers_refactor (guards external edits unless force=true).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string", description: "Snapshot ID to restore (defaults to most recent)" },
        force: { type: "boolean", description: "Overwrite files even if modified externally since snapshot" },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format (default 'compact')",
        },
        root: { type: "string", description: "Absolute path to the workspace root directory" },
      },
    },
  },
  {
    name: "layers_index_tests",
    description:
      "Build dynamic symbol -> test map via V8 coverage (TS) or go test -coverprofile (Go) so targeted verify='tests' catches indirect integration tests.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Absolute path to the workspace root directory" },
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

const config = parseServerConfig();
const allowedRoots = new Set<string>(config.allowedRoots);
let defaultRootDir = config.rootDir;

const server = new Server(
  {
    name: "layers-mcp",
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      tools: {},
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
  return { tools: TOOLS };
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
