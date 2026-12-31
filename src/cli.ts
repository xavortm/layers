#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  ensureDaemon,
  formatCompactSlice,
  requestDaemon,
  waitForDaemonGone,
} from "./client.js";
import { getDaemonPaths } from "./daemon.js";
import { SliceResponse } from "./types.js";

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
  const multiKeys = new Set(["seed", "id"]);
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

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      JSON.stringify({
        usage:
          "layers <slice|expand|apply|refactor|undo|read-symbol|status|stop> [--root DIR] [--json JSON | stdin]",
      })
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

  if (cmd === "slice") {
    const body = jsonInput ?? {
      query: typeof flags.query === "string" ? flags.query : undefined,
      seeds: Array.isArray(flags.seed) ? flags.seed : undefined,
      budget: typeof flags.budget === "string" ? Number(flags.budget) : undefined,
      include_callers: flags["include-callers"] === true,
    };
    const res = await requestDaemon(socketPath, "POST", "/slice", body);
    const format = typeof flags.format === "string" ? flags.format : flags["json-out"] ? "json" : "compact";
    if (res.status < 400 && format === "compact") {
      console.log(formatCompactSlice(res.data as SliceResponse));
      return;
    }
    outputAndExit(res);
    return;
  }

  if (cmd === "expand") {
    const range =
      typeof flags.range === "string"
        ? (flags.range.split(":").map(Number) as [number, number])
        : undefined;
    const body = jsonInput ?? {
      mode: typeof flags.mode === "string" ? flags.mode : "body",
      ids: Array.isArray(flags.id) ? flags.id : undefined,
      file: typeof flags.file === "string" ? flags.file : undefined,
      range,
      query: typeof flags.query === "string" ? flags.query : undefined,
      glob: typeof flags.glob === "string" ? flags.glob : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
      offset: typeof flags.offset === "string" ? Number(flags.offset) : undefined,
    };
    outputAndExit(await requestDaemon(socketPath, "POST", "/expand", body));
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
    outputAndExit(await requestDaemon(socketPath, "POST", "/apply", jsonInput));
    return;
  }

  if (cmd === "refactor") {
    const body = jsonInput ?? {
      op: typeof flags.op === "string" ? flags.op : "rename",
      id: Array.isArray(flags.id) ? flags.id[0] : String(flags.id ?? ""),
      new_name: String(flags["new-name"] ?? flags.new_name ?? ""),
    };
    outputAndExit(await requestDaemon(socketPath, "POST", "/refactor", body));
    return;
  }

  if (cmd === "undo") {
    const body = jsonInput ?? {
      snapshot_id: typeof flags.snapshot === "string" ? flags.snapshot : undefined,
      force: flags.force === true,
    };
    outputAndExit(await requestDaemon(socketPath, "POST", "/undo", body));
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
