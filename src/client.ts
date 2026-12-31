import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDaemonPaths } from "./daemon.js";
import { PROTOCOL_VERSION, SliceResponse } from "./types.js";
import { canonicalRoot, deduplicateScopeBlocks } from "./util.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inFlightEnsure = new Map<string, Promise<string>>();
const parsedMaxDaemons = Number(process.env.LAYERS_MAX_DAEMONS ?? 3);
const MAX_CONCURRENT_DAEMONS =
  Number.isFinite(parsedMaxDaemons) && parsedMaxDaemons >= 1 ? Math.floor(parsedMaxDaemons) : 3;

interface DaemonRegistryEntry {
  socketPath: string;
  rootDir: string;
  lastUsedAt: number;
}

function registryPath(stateDir: string): string {
  return path.join(stateDir, "registry.json");
}

function readRegistry(stateDir: string): Record<string, DaemonRegistryEntry> {
  const p = registryPath(stateDir);
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, DaemonRegistryEntry>;
  } catch {
    return {};
  }
}

function writeRegistry(stateDir: string, reg: Record<string, DaemonRegistryEntry>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const target = registryPath(stateDir);
  const uniq = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${target}.${uniq}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

async function withRegistryLock(stateDir: string, fn: () => Promise<void>): Promise<void> {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "registry.lock");
  let acquired = false;
  const deadline = Date.now() + 4000;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch {
      // Clear stale lock older than 5s
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 5000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was just released
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // Never mutate registry.json unlocked if lock acquisition timed out
  if (!acquired) return;

  try {
    await fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

async function touchAndEnforceLruCap(stateDir: string, currentSocket: string, rootDir: string): Promise<void> {
  await withRegistryLock(stateDir, async () => {
    const reg = readRegistry(stateDir);
    // Prune entries whose sockets no longer exist
    for (const key of Object.keys(reg)) {
      if (!fs.existsSync(reg[key].socketPath) && key !== currentSocket) {
        delete reg[key];
      }
    }
    reg[currentSocket] = { socketPath: currentSocket, rootDir, lastUsedAt: Date.now() };

    // Evict least-recently-used daemons beyond MAX_CONCURRENT_DAEMONS
    const others = Object.values(reg)
      .filter((e) => e.socketPath !== currentSocket)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (others.length + 1 > MAX_CONCURRENT_DAEMONS) {
      const victim = others.shift()!;
      await requestDaemon(victim.socketPath, "POST", "/shutdown", undefined, 1500).catch(() => {});
      delete reg[victim.socketPath];
    }
    writeRegistry(stateDir, reg);
  });
}

export function requestDaemon(
  socketPath: string,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
  timeoutMs = 90_000
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath,
        path: urlPath,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 200, data: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 200, data: { raw: text } });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms (${method} ${urlPath})`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function waitForDaemonGone(socketPath: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(socketPath)) return;
    try {
      await requestDaemon(socketPath, "GET", "/health");
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      return;
    }
  }
}

export function ensureDaemon(rootDir: string): Promise<string> {
  const key = canonicalRoot(rootDir);
  const existing = inFlightEnsure.get(key);
  if (existing) return existing;

  const promise = ensureDaemonInner(key).finally(() => {
    inFlightEnsure.delete(key);
  });
  inFlightEnsure.set(key, promise);
  return promise;
}

async function ensureDaemonInner(rootDir: string): Promise<string> {
  const paths = getDaemonPaths(rootDir);
  if (fs.existsSync(paths.socketPath)) {
    try {
      const health = await requestDaemon(paths.socketPath, "GET", "/health", undefined, 2000);
      const data = health.data as { ok?: boolean; protocolVersion?: number };
      if (data.ok && data.protocolVersion === PROTOCOL_VERSION) {
        await touchAndEnforceLruCap(paths.stateDir, paths.socketPath, rootDir);
        return paths.socketPath;
      }
      await requestDaemon(paths.socketPath, "POST", "/shutdown", undefined, 2000).catch(() => {});
      await waitForDaemonGone(paths.socketPath);
    } catch {
      // Stale socket
    }
  }

  const entry = path.join(__dirname, "daemon-entry.js");
  let spawnFailed: Error | undefined;
  const child = spawn(process.execPath, [entry, rootDir], {
    detached: true,
    stdio: "ignore",
  });
  child.once("error", (e) => {
    spawnFailed = e;
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (spawnFailed) throw spawnFailed;
    if (fs.existsSync(paths.socketPath)) {
      try {
        const health = await requestDaemon(paths.socketPath, "GET", "/health", undefined, 2000);
        const data = health.data as { ok?: boolean; protocolVersion?: number };
        if (data.ok && data.protocolVersion === PROTOCOL_VERSION) {
          await touchAndEnforceLruCap(paths.stateDir, paths.socketPath, rootDir);
          return paths.socketPath;
        }
      } catch {
        // still booting
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for layersd to start for ${rootDir}`);
}

export function formatCompactSlice(s: SliceResponse): string {
  const out: string[] = [];
  out.push(`=== SLICE (~${s.estimated_tokens}/${s.budget} tok) ===`);

  if (s.editable.length > 0) {
    out.push("\n## EDITABLE");
    const shownScopeStateByFile = new Map<
      string,
      { blocks: Set<string>; imports: Set<string> }
    >();
    for (const item of s.editable) {
      out.push(`--- ${item.id} | sha=${item.sha} | L${item.lines[0]}-${item.lines[1]} ---`);
      if (item.enclosing_scope) {
        let state = shownScopeStateByFile.get(item.file);
        if (!state) {
          state = { blocks: new Set<string>(), imports: new Set<string>() };
          shownScopeStateByFile.set(item.file, state);
        }
        const novel = deduplicateScopeBlocks(
          item.enclosing_scope,
          state.blocks,
          state.imports
        );
        if (novel.length > 0) {
          out.push(`/* scope (${item.file}) */\n${novel}`);
        }
      }
      out.push(item.code);
    }
  }

  if (s.types.length > 0) {
    out.push("\n## TYPES");
    for (const t of s.types) {
      out.push(`--- ${t.id} ---\n${t.code}`);
    }
  }

  if (s.callees.length > 0) {
    out.push("\n## CALLEES (contracts)");
    for (const c of s.callees) {
      out.push(`${c.id}: ${c.signature}`);
    }
  }

  if (s.tests.length > 0) {
    out.push("\n## TESTS");
    const shownTestScopeByFile = new Map<
      string,
      { blocks: Set<string>; imports: Set<string> }
    >();
    for (const t of s.tests) {
      out.push(`--- ${t.id} | sha=${t.sha} | L${t.lines[0]}-${t.lines[1]} ---`);
      if (t.enclosing_scope) {
        let state = shownTestScopeByFile.get(t.file);
        if (!state) {
          state = { blocks: new Set<string>(), imports: new Set<string>() };
          shownTestScopeByFile.set(t.file, state);
        }
        const novel = deduplicateScopeBlocks(
          t.enclosing_scope,
          state.blocks,
          state.imports
        );
        if (novel.length > 0) {
          out.push(`/* test scope */\n${novel}`);
        }
      }
      out.push(t.code);
    }
  }

  if (s.callers.length > 0) {
    out.push("\n## CALLERS");
    for (const c of s.callers) {
      const sample = c.sample.map((x) => `${x.id}@L${x.line}`).join(", ");
      out.push(`${c.id} (${c.callers_count}): ${sample}${c.truncated ? " ..." : ""}`);
    }
  }

  if (s.co_changed && s.co_changed.length > 0) {
    out.push("\n## CO-CHANGED (git)");
    for (const cc of s.co_changed) {
      const rel = cc.related.map((r) => `${r.file} (${Math.round(r.confidence * 100)}%)`).join(", ");
      out.push(`${cc.source_file} -> ${rel}`);
    }
  }

  return out.join("\n");
}
