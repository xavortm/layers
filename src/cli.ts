#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  ensureDaemon,
  formatCompactApply,
  formatCompactExpand,
  formatCompactRefactor,
  formatCompactSlice,
  formatCompactUndo,
  requestDaemon,
  waitForDaemonGone,
} from "./client.js";
import { getDaemonPaths } from "./daemon.js";
import {
  ApplyEditsResponse,
  RefactorResponse,
  SliceResponse,
  UndoResponse,
} from "./types.js";

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseFlags(args: string[]): Record<string, string | boolean | string[]> {
  const out: Record<string, string | boolean | string[]> = {};
  const multiKeys = new Set(["seed", "id", "ids", "exclude-id"]);
  const boolFlags = new Set(["force", "help", "h", "include-callers", "json-out"]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 2) {
      const key = a.slice(2, eq);
      const val = a.slice(eq + 1);
      if (multiKeys.has(key)) {
        const arr = (out[key] as string[] | undefined) ?? [];
        arr.push(val);
        out[key] = arr;
      } else {
        out[key] = val;
      }
      continue;
    }
    const key = a.slice(2);
    if (boolFlags.has(key)) {
      out[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined) {
      out[key] = true;
    } else {
      i++;
      if (multiKeys.has(key)) {
        const arr = (out[key] as string[] | undefined) ?? [];
        arr.push(next);
        out[key] = arr;
      } else {
        out[key] = next;
      }
    }
  }
  return out;
}

function outputAndExit(res: { status: number; data: unknown }): void {
  console.log(JSON.stringify(res.data));
  if (res.status >= 400) {
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flags = parseFlags(argv.slice(1));
  const rootDir = path.resolve(String(flags.root ?? process.cwd()));

  if (!cmd || cmd === "--help" || cmd === "-h" || flags.help || flags.h) {
    console.log(
      [
        "Usage: layers <command> --root <DIR> [flags | --json JSON | stdin]",
        "  slice    --query Q [--seed ID]... [--exclude-id ID]... [--budget N] [--include-callers] [--format compact|json]",
        "  expand   --mode body|outline|types|callers|contract|raw|grep|path [--id ID]... [--file F] [--range START:END] [--query Q] [--glob G] [--from ID --to ID] [--limit N]",
        "  apply    --json '{\"edits\":[...],\"verify\":\"types|tests|tests_all|none\"}' (or JSON on stdin)",
        "  refactor --id ID --new-name NAME [--op rename]",
        "  undo     [--snapshot ID] [--force]",
        "  status | stop | index-tests",
      ].join("\n")
    );
    return;
  }

  const paths = getDaemonPaths(rootDir);
  if (cmd === "stop") {
    if (!fs.existsSync(paths.socketPath)) {
      console.log(JSON.stringify({ ok: true, message: "not running" }));
      return;
    }
    const res = await requestDaemon(paths.socketPath, "POST", "/shutdown").catch(() => ({
      status: 200,
      data: { ok: true },
    }));
    await waitForDaemonGone(paths.socketPath);
    outputAndExit(res);
    return;
  }

  const socketPath = await ensureDaemon(rootDir);

  if (cmd === "status") {
    const res = await requestDaemon(socketPath, "GET", "/health");
    outputAndExit(res);
    return;
  }

  // Only read stdin when --json isn't given AND the command needs stdin (prevents hangs on open non-TTY pipes)
  const hasCommandFlags = Object.keys(flags).some((k) => k !== "root" && k !== "json");
  const needsStdin =
    flags.json === undefined &&
    (cmd === "apply" || (!hasCommandFlags && cmd !== "undo" && cmd !== "index-tests"));
  const stdinText = needsStdin ? await readStdin() : "";
  const jsonInput =
    typeof flags.json === "string"
      ? JSON.parse(flags.json)
      : stdinText
        ? JSON.parse(stdinText)
        : undefined;

  const useCompact = (typeof flags.format === "string" ? flags.format : flags["json-out"] ? "json" : "compact") === "compact";

  if (cmd === "slice") {
    const body = jsonInput ?? {
      query: typeof flags.query === "string" ? flags.query : undefined,
      seeds: Array.isArray(flags.seed) ? flags.seed : undefined,
      exclude_ids: Array.isArray(flags["exclude-id"]) ? flags["exclude-id"] : undefined,
      budget: typeof flags.budget === "string" ? Number(flags.budget) : undefined,
      include_callers: flags["include-callers"] === true,
    };
    const res = await requestDaemon(socketPath, "POST", "/slice", body);
    if (res.status < 400 && useCompact) {
      console.log(formatCompactSlice(res.data as SliceResponse));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "expand") {
    const range =
      typeof flags.range === "string"
        ? (flags.range
            .replace(/^\[|\]$/g, "")
            .split(/[:,-]/)
            .map((x) => Number(x.trim())) as [number, number])
        : undefined;
    const rawIds: string[] = [];
    for (const src of [flags.id, flags.ids]) {
      if (Array.isArray(src)) {
        for (const item of src) {
          for (const part of item.split(",")) {
            if (part.trim()) rawIds.push(part.trim());
          }
        }
      }
    }
    const body = jsonInput ?? {
      mode: typeof flags.mode === "string" ? flags.mode : "body",
      ids: rawIds.length > 0 ? rawIds : undefined,
      file: typeof flags.file === "string" ? flags.file : undefined,
      range,
      query: typeof flags.query === "string" ? flags.query : undefined,
      glob: typeof flags.glob === "string" ? flags.glob : undefined,
      from: typeof flags.from === "string" ? flags.from : undefined,
      to: typeof flags.to === "string" ? flags.to : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
      offset: typeof flags.offset === "string" ? Number(flags.offset) : undefined,
    };
    const res = await requestDaemon(socketPath, "POST", "/expand", body);
    if (res.status < 400 && useCompact) {
      console.log(formatCompactExpand(String(body.mode ?? "body"), res.data));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "read-symbol") {
    const body = jsonInput ?? {
      ids: Array.isArray(flags.id) ? flags.id : undefined,
      query: typeof flags.query === "string" ? flags.query : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
    };
    outputAndExit(await requestDaemon(socketPath, "POST", "/read-symbol", body));
    return;
  }

  if (cmd === "apply") {
    if (!jsonInput) {
      throw new Error("layers apply requires JSON payload via --json or stdin");
    }
    const res = await requestDaemon(socketPath, "POST", "/apply", jsonInput);
    if (res.status < 400 && useCompact) {
      console.log(formatCompactApply(res.data as ApplyEditsResponse));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "refactor") {
    const body = jsonInput ?? {
      op: typeof flags.op === "string" ? flags.op : "rename",
      id: Array.isArray(flags.id) ? flags.id[0] : String(flags.id ?? ""),
      new_name: String(flags["new-name"] ?? flags.new_name ?? ""),
    };
    const res = await requestDaemon(socketPath, "POST", "/refactor", body);
    if (res.status < 400 && useCompact) {
      console.log(formatCompactRefactor(res.data as RefactorResponse));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "undo") {
    const body = jsonInput ?? {
      snapshot_id: typeof flags.snapshot === "string" ? flags.snapshot : undefined,
      force: flags.force === true,
    };
    const res = await requestDaemon(socketPath, "POST", "/undo", body);
    if (res.status < 400 && useCompact) {
      console.log(formatCompactUndo(res.data as UndoResponse));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "index-tests") {
    outputAndExit(await requestDaemon(socketPath, "POST", "/index-tests", {}));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
