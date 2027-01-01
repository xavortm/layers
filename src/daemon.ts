import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatCompactApply,
  formatCompactExpand,
  formatCompactRefactor,
  formatCompactSlice,
  formatCompactUndo,
  formatCompactVerify,
} from "./client.js";
import { Editor } from "./editor.js";
import { GitCouplingIndex } from "./git-coupling.js";
import { SymbolIndex } from "./indexer.js";
import { WorkspaceRouter } from "./router.js";
import { Slicer } from "./slicer.js";
import {
  ApplyEditsRequest,
  ExpandRequest,
  PROTOCOL_VERSION,
  RefactorRequest,
  SliceRequest,
  UndoRequest,
  VerifyRequest,
} from "./types.js";
import { AsyncMutex, canonicalRoot, fullSha, getBuildStamp, WORKSPACE_IGNORED_DIRS } from "./util.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface DaemonPaths {
  stateDir: string;
  socketPath: string;
  pidPath: string;
}

export function getDaemonStateDir(): string {
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg) {
    return path.join(xdg, "layersd");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return path.join(os.tmpdir(), `layersd-${uid}`);
}

export function ensureSecureStateDir(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // Best-effort on platforms without POSIX chmod
  }
}

export function getDaemonPaths(rootDir: string): DaemonPaths {
  const root = canonicalRoot(rootDir);
  const hash = fullSha(root).slice(0, 16);
  const stateDir = getDaemonStateDir();
  return {
    stateDir,
    socketPath: path.join(stateDir, `${hash}.sock`),
    pidPath: path.join(stateDir, `${hash}.pid`),
  };
}

export class LayersDaemon {
  readonly rootDir: string;
  readonly host: WorkspaceRouter;
  readonly index: SymbolIndex;
  readonly gitCoupling: GitCouplingIndex;
  readonly slicer: Slicer;
  readonly editor: Editor;
  private mutex = new AsyncMutex();
  private server?: http.Server;
  private watchers: fs.FSWatcher[] = [];
  private watchDebounceTimer?: NodeJS.Timeout;
  private stopped = false;
  private idleTimer?: NodeJS.Timeout;
  private idleMs: number;
  private startedAt = Date.now();
  private buildStamp = getBuildStamp(__dirname);
  private readyPromise: Promise<void>;

  constructor(rootDir: string, idleMs = Number(process.env.LAYERS_IDLE_MS ?? 30 * 60 * 1000)) {
    this.rootDir = canonicalRoot(rootDir);
    this.idleMs = idleMs;
    this.host = new WorkspaceRouter(this.rootDir);
    this.index = new SymbolIndex(this.host);
    this.gitCoupling = new GitCouplingIndex();
    this.slicer = new Slicer(this.host, this.index, this.gitCoupling);
    this.editor = new Editor(this.host, this.index, this.slicer);
    this.readyPromise = this.mutex.run(() => this.index.rebuildAll());
    // Build git co-change graph asynchronously in the background (non-blocking)
    void this.gitCoupling.build(this.rootDir);
  }

  /**
   * Resolves once initial symbol + graph indexing has completed.
   */
  async ready(): Promise<void> {
    await this.readyPromise;
  }

  async start(): Promise<void> {
    await this.ready();
    const paths = getDaemonPaths(this.rootDir);
    ensureSecureStateDir(paths.stateDir);

    if (fs.existsSync(paths.socketPath)) {
      const alive = await isSocketAlive(paths.socketPath);
      if (alive) {
        throw new Error(`layersd is already running on ${paths.socketPath}`);
      }
      try {
        fs.unlinkSync(paths.socketPath);
      } catch {
        // ignore
      }
    }

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(paths.socketPath, () => {
        try {
          fs.chmodSync(paths.socketPath, 0o600);
        } catch {
          // best-effort
        }
        fs.writeFileSync(paths.pidPath, String(process.pid), { encoding: "utf8", mode: 0o600 });
        resolve();
      });
    });

    this.startWatchers();
    this.bumpIdleTimer();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = undefined;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];

    const paths = getDaemonPaths(this.rootDir);
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    await this.mutex.run(async () => {
      this.host.dispose();
    });
    const pidMatches =
      !fs.existsSync(paths.pidPath) ||
      fs.readFileSync(paths.pidPath, "utf8").trim() === String(process.pid);
    if (pidMatches) {
      for (const p of [paths.socketPath, paths.pidPath]) {
        if (fs.existsSync(p)) {
          try {
            fs.unlinkSync(p);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private bumpIdleTimer(): void {
    if (this.idleMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.stop().then(() => process.exit(0));
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private startWatchers(): void {
    const pending = new Set<string>();

    const flush = () => {
      const files = Array.from(pending);
      pending.clear();
      this.watchDebounceTimer = undefined;
      if (this.stopped) return;
      void this.mutex
        .run(async () => {
          if (this.stopped) return;
          const changedAbs: string[] = [];
          let fullRebuild = false;
          let reloadConfig = false;
          for (const rel of files) {
            const firstSeg = rel.split("/")[0];
            if (WORKSPACE_IGNORED_DIRS.has(firstSeg) && rel !== ".git/HEAD") continue;
            if (this.host.isConfigFile(rel) || rel === ".git/HEAD") {
              // Single reloadConfig() avoids O(N^2) per-file notifyFileChanged on branch switches
              reloadConfig = true;
              fullRebuild = true;
            } else if (this.host.isSourceFile(rel)) {
              const abs = path.join(this.rootDir, rel);
              await this.host.notifyFileChanged(abs);
              if (!fs.existsSync(abs) || this.host.isTestFile(rel)) {
                this.editor.coverage.invalidateFile(rel);
              }
              changedAbs.push(abs);
            }
          }
          if (reloadConfig) {
            await this.host.reloadConfig();
          }
          if (fullRebuild) {
            this.editor.coverage.clear();
            await this.index.rebuildAll();
          } else if (changedAbs.length > 0) {
            await this.index.refreshAfterEdit(changedAbs);
          }
        })
        .catch(() => {
          // Never crash the daemon on transient watcher/filesystem errors
        });
    };

    try {
      const watcher = fs.watch(this.rootDir, { recursive: true }, (_event, filename) => {
        if (this.stopped || !filename) return;
        const norm = filename.toString().split(path.sep).join("/");
        const firstSeg = norm.split("/")[0];
        if (WORKSPACE_IGNORED_DIRS.has(firstSeg) && norm !== ".git/HEAD") return;
        if (
          norm === ".git/HEAD" ||
          this.host.isConfigFile(norm) ||
          this.host.isSourceFile(norm)
        ) {
          pending.add(norm);
          if (this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
          this.watchDebounceTimer = setTimeout(flush, 150);
          this.watchDebounceTimer.unref();
        }
      });
      this.watchers.push(watcher);
    } catch {
      // Recursive watch may not be supported on some platforms
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.bumpIdleTimer();
    const url = req.url ?? "/";

    const sendJson = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    try {
      if (req.method === "GET" && url === "/health") {
        const files = await this.host.getProjectFiles();
        return sendJson(200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          buildStamp: this.buildStamp,
          language: this.host.language,
          languages: this.host.languages,
          pid: process.pid,
          rootDir: this.rootDir,
          files: files.length,
          symbols: this.index.getAllSymbols().length,
          uptimeMs: Date.now() - this.startedAt,
        });
      }

      if (req.method === "POST" && url === "/shutdown") {
        sendJson(200, { ok: true });
        setTimeout(() => void this.stop().then(() => process.exit(0)), 20);
        return;
      }

      const rawBody = await readBody(req);
      let payload: unknown = {};
      if (rawBody) {
        try {
          payload = JSON.parse(rawBody);
        } catch {
          return sendJson(400, { error: "Invalid JSON request body" });
        }
      }

      const wantCompact =
        !!payload &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).include_compact === true;

      if (req.method === "POST" && url === "/slice") {
        const result = await this.mutex.run(async () =>
          this.slicer.buildSlice(payload as SliceRequest)
        );
        return sendJson(
          200,
          wantCompact ? { ...result, compact: formatCompactSlice(result) } : result
        );
      }

      if (req.method === "POST" && url === "/expand") {
        const expandReq = payload as ExpandRequest;
        const result = await this.mutex.run(async () => this.slicer.expand(expandReq));
        return sendJson(
          200,
          wantCompact && result && typeof result === "object"
            ? { ...(result as Record<string, unknown>), compact: formatCompactExpand(String(expandReq.mode ?? ""), result) }
            : result
        );
      }

      if (req.method === "POST" && url === "/apply") {
        const { response, pendingTests } = await this.mutex.run(async () =>
          this.editor.applyEditsSyncPhase(payload as ApplyEditsRequest)
        );
        const finalResult = pendingTests
          ? await this.editor.finalizeTests(response, pendingTests)
          : response;
        return sendJson(
          200,
          wantCompact ? { ...finalResult, compact: formatCompactApply(finalResult) } : finalResult
        );
      }

      if (req.method === "POST" && url === "/verify") {
        const { response, pendingTests } = await this.mutex.run(async () =>
          this.editor.verifyFilesSyncPhase(payload as VerifyRequest)
        );
        const finalResult = pendingTests
          ? await this.editor.finalizeVerifyTests(response, pendingTests)
          : response;
        return sendJson(
          200,
          wantCompact ? { ...finalResult, compact: formatCompactVerify(finalResult) } : finalResult
        );
      }

      if (req.method === "POST" && url === "/refactor") {
        const result = await this.mutex.run(async () =>
          this.editor.refactor(payload as RefactorRequest)
        );
        return sendJson(
          200,
          wantCompact ? { ...result, compact: formatCompactRefactor(result) } : result
        );
      }

      if (req.method === "POST" && url === "/undo") {
        const result = await this.mutex.run(async () =>
          this.editor.undo(payload as UndoRequest)
        );
        return sendJson(
          200,
          wantCompact ? { ...result, compact: formatCompactUndo(result) } : result
        );
      }

      if (req.method === "POST" && url === "/index-tests") {
        const result = await this.editor.indexTestCoverage();
        return sendJson(200, result);
      }

      return sendJson(404, { error: `Unknown endpoint: ${req.method} ${url}` });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return sendJson(500, { error: msg });
    }
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy(new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path: "/health", method: "GET", timeout: 400 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}
