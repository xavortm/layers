import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSecureStateDir, getDaemonPaths } from "./daemon.js";
import {
  ApplyEditsResponse,
  EditableSliceItem,
  PROTOCOL_VERSION,
  RefactorResponse,
  SliceResponse,
  UndoResponse,
  VerifyResponse,
} from "./types.js";
import { canonicalRoot, deduplicateScopeBlocks, getBuildStamp } from "./util.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const inFlightEnsure = new Map<string, Promise<string>>();
const verifiedDaemons = new Map<
  string,
  { socketPath: string; lastTouchedAt: number; buildStamp: string }
>();
const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16 });
const REGISTRY_TOUCH_INTERVAL_MS = 30_000;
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
  ensureSecureStateDir(stateDir);
  const target = registryPath(stateDir);
  const uniq = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${target}.${uniq}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
}

async function withRegistryLock(stateDir: string, fn: () => Promise<void>): Promise<void> {
  ensureSecureStateDir(stateDir);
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
        agent: keepAliveAgent,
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

/**
 * Fast-path RPC helper for long-lived clients (e.g. layers-mcp):
 * Reuses a cached verified Unix socket + keep-alive connection with zero per-call
 * /health or registry.lock overhead, transparently falling back to ensureDaemon()
 * if the daemon restarted or exited.
 */
export async function requestDaemonWithAutoStart(
  rootDir: string,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
  timeoutMs = 90_000
): Promise<{ status: number; data: unknown }> {
  const key = canonicalRoot(rootDir);
  const currentStamp = getBuildStamp(__dirname);
  const cached = verifiedDaemons.get(key);
  if (cached && cached.buildStamp !== currentStamp) {
    verifiedDaemons.delete(key);
  }
  const activeCached = verifiedDaemons.get(key);
  if (activeCached) {
    const now = Date.now();
    if (now - activeCached.lastTouchedAt >= REGISTRY_TOUCH_INTERVAL_MS) {
      activeCached.lastTouchedAt = now;
      const paths = getDaemonPaths(key);
      void touchAndEnforceLruCap(paths.stateDir, activeCached.socketPath, key).catch(() => {});
    }
    try {
      return await requestDaemon(activeCached.socketPath, method, urlPath, body, timeoutMs);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        code === "ENOENT" ||
        code === "ECONNREFUSED" ||
        code === "ECONNRESET" ||
        code === "EPIPE"
      ) {
        verifiedDaemons.delete(key);
      } else {
        throw err;
      }
    }
  }

  const socketPath = await ensureDaemon(key);
  return requestDaemon(socketPath, method, urlPath, body, timeoutMs);
}

async function ensureDaemonInner(rootDir: string): Promise<string> {
  const paths = getDaemonPaths(rootDir);
  const currentStamp = getBuildStamp(__dirname);
  if (fs.existsSync(paths.socketPath)) {
    try {
      const health = await requestDaemon(paths.socketPath, "GET", "/health", undefined, 2000);
      const data = health.data as {
        ok?: boolean;
        protocolVersion?: number;
        buildStamp?: string;
      };
      if (
        data.ok &&
        data.protocolVersion === PROTOCOL_VERSION &&
        data.buildStamp === currentStamp
      ) {
        verifiedDaemons.set(rootDir, {
          socketPath: paths.socketPath,
          lastTouchedAt: Date.now(),
          buildStamp: currentStamp,
        });
        void touchAndEnforceLruCap(paths.stateDir, paths.socketPath, rootDir).catch(() => {});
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
  let pollMs = 10;
  while (Date.now() < deadline) {
    if (spawnFailed) throw spawnFailed;
    if (fs.existsSync(paths.socketPath)) {
      try {
        const health = await requestDaemon(paths.socketPath, "GET", "/health", undefined, 2000);
        const data = health.data as {
          ok?: boolean;
          protocolVersion?: number;
          buildStamp?: string;
        };
        if (
          data.ok &&
          data.protocolVersion === PROTOCOL_VERSION &&
          data.buildStamp === currentStamp
        ) {
          verifiedDaemons.set(rootDir, {
            socketPath: paths.socketPath,
            lastTouchedAt: Date.now(),
            buildStamp: currentStamp,
          });
          void touchAndEnforceLruCap(paths.stateDir, paths.socketPath, rootDir).catch(() => {});
          return paths.socketPath;
        }
      } catch {
        // still booting
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
    if (pollMs < 25) pollMs = Math.min(25, pollMs + 5);
  }
  throw new Error(`Timed out waiting for layersd to start for ${rootDir}`);
}

export function formatCompactSlice(s: SliceResponse): string {
  const out: string[] = [];
  out.push(`=== SLICE (~${s.estimated_tokens}/${s.budget} tok) ===`);

  const verbatimFileSet = new Set<string>();
  if (s.verbatim_files && s.verbatim_files.length > 0) {
    out.push("\n## FILES (small — full verbatim, no expand/read needed)");
    for (const vf of s.verbatim_files) {
      verbatimFileSet.add(vf.file);
      const symList = vf.symbols.length > 0 ? ` | symbols: ${vf.symbols.join(", ")}` : "";
      out.push(`--- ${vf.file} (1-${vf.total_lines}L)${symList} ---`);
      out.push(vf.content);
    }
  } else if (s.editable.length > 0) {
    out.push("\n## EDITABLE");
    appendEditableItems(out, s.editable);
  }

  if (s.skeletons && s.skeletons.length > 0) {
    out.push("\n## SKELETONS (expand members via mode='body')");
    for (const sk of s.skeletons) {
      out.push(`--- ${sk.id} | L${sk.lines[0]}-${sk.lines[1]} ---`);
      out.push(compactTypeCode(sk.skeleton));
    }
  }

  const externalTypes =
    verbatimFileSet.size > 0
      ? s.types.filter((t) => !verbatimFileSet.has(splitSymId(t.id)[0]))
      : s.types;
  if (externalTypes.length > 0) {
    out.push("\n## TYPES");
    for (const t of externalTypes) {
      out.push(`--- ${t.id} ---\n${compactTypeCode(t.code)}`);
    }
  }

  const externalCallees =
    verbatimFileSet.size > 0
      ? s.callees.filter((c) => !verbatimFileSet.has(splitSymId(c.id)[0]))
      : s.callees;
  if (externalCallees.length > 0) {
    out.push("\n## CALLEES");
    const byFile = new Map<string, Array<{ sym: string; sig: string }>>();
    for (const c of externalCallees) {
      const [file, sym] = splitSymId(c.id);
      const key = file || "";
      let arr = byFile.get(key);
      if (!arr) {
        arr = [];
        byFile.set(key, arr);
      }
      arr.push({ sym: sym || c.id, sig: compactCalleeSignature(c.signature) });
    }
    for (const [file, entries] of byFile) {
      if (file) out.push(`@ ${file}`);
      for (const e of entries) {
        out.push(`${e.sym}: ${e.sig}`);
      }
    }
  }

  if (s.tests.length > 0 || (s.test_files && s.test_files.length > 0)) {
    out.push("\n## TESTS");
    if (s.test_files && s.test_files.length > 0) {
      for (const tf of s.test_files) {
        out.push(`test_file: ${tf.file} (${tf.total_lines}L; ${tf.hint})`);
        if (tf.tail_snippet) {
          out.push(`/* tail (${tf.file}) */\n${tf.tail_snippet}`);
        }
      }
    }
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

  if (s.edit_footprint && s.edit_footprint.length > 0) {
    out.push("\n## EDIT FOOTPRINT (cross-file sites)");
    for (const fp of s.edit_footprint) {
      out.push(`like ${fp.exemplar}:`);
      for (const st of fp.sites) {
        const shortSym =
          st.symbol && st.symbol.startsWith(`${st.file}::`)
            ? st.symbol.slice(st.file.length + 2)
            : st.symbol;
        out.push(`${st.file}:${st.line}${shortSym ? ` [${shortSym}]` : ""}`);
        out.push(st.snippet);
      }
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

function splitSymId(id: string): [string, string] {
  const idx = id.indexOf("::");
  return idx >= 0 ? [id.slice(0, idx), id.slice(idx + 2)] : ["", id];
}

function compactTypeCode(code: string): string {
  const lines = code.split("\n");
  const out: string[] = [];
  let inBlockComment = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") && !trimmed.includes("expand([")) {
      continue;
    }
    out.push(raw.trimEnd());
  }
  return out.length > 0 ? out.join("\n") : code;
}

function compactCalleeSignature(sig: string): string {
  // Strip leading JSDoc / block comments and standalone line comments, keep trailing /* L...; expand ... */ hint
  const lines = sig.split("\n");
  const kept: string[] = [];
  let inBlockComment = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (inBlockComment) {
      if (trimmed.includes("*/")) {
        inBlockComment = false;
        const after = trimmed.slice(trimmed.indexOf("*/") + 2).trim();
        if (after) kept.push(after);
      }
      continue;
    }
    if (trimmed.startsWith("/**") || (trimmed.startsWith("/*") && !trimmed.includes("expand "))) {
      if (!trimmed.includes("*/")) {
        inBlockComment = true;
      } else {
        const after = trimmed.slice(trimmed.indexOf("*/") + 2).trim();
        if (after) kept.push(after);
      }
      continue;
    }
    if (trimmed.startsWith("//")) continue;
    kept.push(trimmed);
  }
  return (kept.length > 0 ? kept.join(" ") : sig).replace(/\s+/g, " ").trim();
}

function appendEditableItems(out: string[], items: EditableSliceItem[]): void {
  const shownScopeStateByFile = new Map<
    string,
    { blocks: Set<string>; imports: Set<string> }
  >();
  for (const item of items) {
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
        out.push(`/* scope */\n${novel}`);
      }
    }
    out.push(item.code);
  }
}

export function formatCompactExpand(mode: string, data: unknown): string {
  const obj = (data ?? {}) as Record<string, unknown>;
  if (typeof obj.error === "string") return `ERROR: ${obj.error}`;

  if (mode === "batch") {
    const results =
      (obj.results as
        | Array<{
            index: number;
            mode: string;
            label?: string;
            data: unknown;
            truncated?: boolean;
          }>
        | undefined) ?? [];
    if (results.length === 0) return "(empty batch)";
    const sections: string[] = [];
    for (const r of results) {
      const rObj = (r.data ?? {}) as Record<string, unknown>;
      if (rObj.omitted) {
        sections.push(`=== [${r.index + 1}] ${r.mode}${r.label ? ` (${r.label})` : ""} ===\n(omitted: 8.8KB cap)`);
        continue;
      }
      if (rObj.deduped) {
        sections.push(`=== [${r.index + 1}] ${r.mode}${r.label ? ` (${r.label})` : ""} ===\n(deduped)`);
        continue;
      }
      const body = formatCompactExpand(r.mode, r.data);
      sections.push(`=== [${r.index + 1}] ${r.mode} ===\n${body}`);
    }
    let combined = sections.join("\n\n");
    const MAX_INLINE_BYTES = 8750;
    if (Buffer.byteLength(combined, "utf8") > MAX_INLINE_BYTES) {
      const notice = "\n... (truncated at 8.8KB inline cap)";
      const targetBytes = MAX_INLINE_BYTES - Buffer.byteLength(notice, "utf8");
      const lines = combined.split("\n");
      const kept: string[] = [];
      let bytes = 0;
      for (const l of lines) {
        const lb = Buffer.byteLength(l, "utf8") + 1;
        if (bytes + lb > targetBytes && kept.length > 0) break;
        kept.push(l);
        bytes += lb;
      }
      combined = kept.join("\n") + notice;
    }
    return combined;
  }

  if (mode === "body") {
    const items = (obj.items as EditableSliceItem[] | undefined) ?? [];
    if (items.length === 0) return "(no symbols found)";
    const out: string[] = [];
    appendEditableItems(out, items);
    return out.join("\n");
  }

  if (mode === "types") {
    const items = (obj.items as Array<{ id: string; code: string; sha: string }> | undefined) ?? [];
    if (items.length === 0) return "(no types found)";
    return items.map((t) => `--- ${t.id} | sha=${t.sha} ---\n${t.code}`).join("\n");
  }

  if (mode === "contract") {
    const items =
      (obj.items as Array<{ id: string; kind: string; signature: string }> | undefined) ?? [];
    if (items.length === 0) return "(no contracts found)";
    return items.map((c) => `${c.id}: ${c.signature}`).join("\n");
  }

  if (mode === "raw") {
    const range = (obj.range as [number, number] | undefined) ?? [1, 1];
    return `=== ${obj.file} L${range[0]}-${range[1]}/${obj.total_lines} ===\n${obj.content ?? ""}`;
  }

  if (mode === "grep") {
    const matches =
      (obj.matches as Array<{
        file: string;
        line: number;
        symbol?: string;
        text: string;
        before?: string[];
        after?: string[];
      }> | undefined) ?? [];
    if (matches.length === 0) return `GREP "${obj.query}": 0 matches`;
    const hasCtx = matches.some(
      (m) => (m.before && m.before.length > 0) || (m.after && m.after.length > 0)
    );
    const lines: string[] = [];
    for (let idx = 0; idx < matches.length; idx++) {
      const m = matches[idx];
      if (hasCtx) {
        if (idx > 0) lines.push("---");
        lines.push(`${m.file}:${m.line}${m.symbol ? ` [${m.symbol}]` : ""}`);
        if (m.before) {
          const startL = m.line - m.before.length;
          for (let i = 0; i < m.before.length; i++) {
            lines.push(`  ${startL + i}| ${m.before[i]}`);
          }
        }
        lines.push(`> ${m.line}| ${m.text}`);
        if (m.after) {
          for (let i = 0; i < m.after.length; i++) {
            lines.push(`  ${m.line + 1 + i}| ${m.after[i]}`);
          }
        }
      } else {
        lines.push(`${m.file}:${m.line}${m.symbol ? ` [${m.symbol}]` : ""}: ${m.text}`);
      }
    }
    if (obj.truncated) lines.push("... (truncated; narrow glob or increase limit)");
    return lines.join("\n");
  }

  if (mode === "callers") {
    const results =
      (obj.results as
        | Array<{
            id: string;
            total: number;
            offset: number;
            items: Array<{ id?: string; file: string; line: number }>;
          }>
        | undefined) ?? [];
    const out: string[] = [];
    for (const r of results) {
      const list = r.items.map((c) => (c.id ? `${c.id}@L${c.line}` : `${c.file}:${c.line}`)).join(", ");
      out.push(`${r.id} (${r.items.length}/${r.total}): ${list || "(none)"}`);
    }
    return out.join("\n") || "(no callers)";
  }

  if (mode === "path") {
    if (!obj.found) return "PATH: not found";
    const nodes =
      (obj.nodes as Array<{ id: string; signature?: string }> | undefined) ?? [];
    const dirLabel = obj.directed ? "directed" : "undirected";
    const out = [`PATH (${dirLabel}, ${Math.max(0, nodes.length - 1)} hops):`];
    for (const n of nodes) {
      out.push(n.signature ? `  ${n.id}: ${n.signature}` : `  ${n.id}`);
    }
    return out.join("\n");
  }

  if (mode === "outline") {
    if (obj.scope === "symbols") {
      const items =
        (obj.items as Array<{
          id: string;
          lines: [number, number];
          signature: string;
          total_members: number;
          members: Array<{ id: string; lines: [number, number]; signature: string }>;
        }>) ?? [];
      const out: string[] = [];
      for (const it of items) {
        out.push(`--- ${it.id} | L${it.lines[0]}-${it.lines[1]} (${it.total_members} members) ---`);
        out.push(`${it.signature} {`);
        for (const m of it.members) {
          out.push(`  ${m.signature}  // ${m.id} (L${m.lines[0]}-${m.lines[1]})`);
        }
        if (it.members.length < it.total_members) {
          out.push(`  // +${it.total_members - it.members.length} more (use offset/limit)`);
        }
        out.push("}");
      }
      return out.join("\n") || "(empty outline)";
    }
    const syms =
      (obj.symbols as Array<{
        id: string;
        kind: string;
        file?: string;
        parentId?: string;
        lines: [number, number];
        signature: string;
      }>) ?? [];
    const header =
      obj.scope === "file"
        ? `=== OUTLINE ${obj.file} (${syms.length}/${obj.total_symbols} symbols) ===`
        : `=== REPO OUTLINE (top ${syms.length}/${obj.total_symbols} symbols by PageRank) ===`;
    const out = [header];
    for (const s of syms) {
      const indent = s.parentId ? "  " : "";
      out.push(`${indent}${s.id} [L${s.lines[0]}-${s.lines[1]}]: ${s.signature}`);
    }
    return out.join("\n");
  }

  return JSON.stringify(data);
}

export function formatCompactApply(res: ApplyEditsResponse): string {
  const out: string[] = [
    `STATUS: ${res.status}${res.snapshot_id ? ` | snap=${res.snapshot_id}` : ""}`,
  ];
  if (res.error) out.push(`ERROR: ${res.error}`);
  if (res.updated.length > 0) {
    out.push(
      "UPDATED: " +
        res.updated
          .map((u) => (u.id ? `${u.id} (sha=${u.sha})` : u.file))
          .join(", ")
    );
  }
  if (res.auto_imports_applied.length > 0) {
    out.push(`AUTO_IMPORTS: ${res.auto_imports_applied.join("; ")}`);
  }
  if (res.ambiguous_imports.length > 0) {
    out.push(
      "AMBIGUOUS_IMPORTS: " +
        res.ambiguous_imports
          .map((a) => `${a.identifier}@${a.file} [${a.candidates.join(" | ")}]`)
          .join("; ")
    );
  }
  if (res.diagnostics.length > 0) {
    out.push(`## DIAGNOSTICS (${res.diagnostics.length}${res.diagnostics_truncated ? "+" : ""})`);
    for (const d of res.diagnostics) {
      out.push(`${d.file}:${d.line}${d.symbol ? ` [${d.symbol}]` : ""} ${d.code}: ${d.message}`);
    }
  }
  if (res.tests) {
    out.push(
      `## TESTS (${res.tests.passed ? "PASS" : "FAIL"} | ${res.tests.test_scope}): ${res.tests.summary}`
    );
    for (const f of res.tests.failures) out.push(f);
  }
  if (res.auto_expanded_callers.length > 0) {
    out.push(
      `## BROKEN CALLERS (${res.auto_expanded_callers.length}${res.remaining_broken_callers > 0 ? ` +${res.remaining_broken_callers} more` : ""})`
    );
    appendEditableItems(out, res.auto_expanded_callers);
  }
  return out.join("\n");
}

export function formatCompactRefactor(res: RefactorResponse): string {
  const out: string[] = [
    `STATUS: ${res.status}${res.snapshot_id ? ` | snap=${res.snapshot_id}` : ""} | renamed=${res.locations_renamed} across ${res.files_changed.length} file(s)`,
  ];
  if (res.error) out.push(`ERROR: ${res.error}`);
  if (res.files_changed.length > 0) out.push(`FILES: ${res.files_changed.join(", ")}`);
  if (res.diagnostics.length > 0) {
    out.push(`## DIAGNOSTICS (${res.diagnostics.length}${res.diagnostics_truncated ? "+" : ""})`);
    for (const d of res.diagnostics) {
      out.push(`${d.file}:${d.line}${d.symbol ? ` [${d.symbol}]` : ""} ${d.code}: ${d.message}`);
    }
  }
  return out.join("\n");
}

export function formatCompactUndo(res: UndoResponse): string {
  const out: string[] = [`STATUS: ${res.status}`];
  if (res.error) out.push(`ERROR: ${res.error}`);
  if (res.restored_files.length > 0) out.push(`RESTORED: ${res.restored_files.join(", ")}`);
  if (res.conflicts && res.conflicts.length > 0) {
    out.push(`CONFLICTS: ${res.conflicts.join(", ")}`);
  }
  return out.join("\n");
}

export function formatCompactVerify(res: VerifyResponse): string {
  const out: string[] = [
    `STATUS: ${res.status} | checked=${res.files_checked.length} file(s)`,
  ];
  if (res.error) out.push(`ERROR: ${res.error}`);
  if (res.diagnostics.length > 0) {
    out.push(`## DIAGNOSTICS (${res.diagnostics.length}${res.diagnostics_truncated ? "+" : ""})`);
    for (const d of res.diagnostics) {
      out.push(`${d.file}:${d.line}${d.symbol ? ` [${d.symbol}]` : ""} ${d.code}: ${d.message}`);
    }
  }
  if (res.tests) {
    const label = res.tests.unverified ? "UNVERIFIED" : res.tests.passed ? "PASS" : "FAIL";
    out.push(`## TESTS (${label} | ${res.tests.test_scope}): ${res.tests.summary}`);
    for (const f of res.tests.failures) out.push(f);
  }
  if (res.auto_expanded_callers.length > 0) {
    out.push(
      `## BROKEN CALLERS (${res.auto_expanded_callers.length}${res.remaining_broken_callers > 0 ? ` +${res.remaining_broken_callers} more` : ""})`
    );
    appendEditableItems(out, res.auto_expanded_callers);
  }
  return out.join("\n");
}
