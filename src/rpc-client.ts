import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/**
 * Reusable async newline-delimited JSON-RPC client over stdio pipes.
 * - Never blocks the Node.js event loop
 * - Always drains stderr to prevent OS pipe buffer deadlocks
 * - Validates response IDs and auto-restarts child on unexpected exit or timeout
 */
export class StdioJsonRpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private rl?: readline.Interface;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private disposed = false;
  private lastStderr = "";

  constructor(
    private readonly binaryPath: string,
    private readonly args: string[],
    private readonly label: string
  ) {}

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error(`${this.label} RPC client has been disposed`);
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    this.lastStderr = "";
    const proc = spawn(this.binaryPath, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = proc;

    // Drain stdin errors (e.g. async EPIPE if child dies mid-write) so daemon never crashes
    proc.stdin.on("error", () => {});

    // Continuously drain stderr (bounded ring buffer) so the child can never deadlock on >64KB stderr
    proc.stderr.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      this.lastStderr = (this.lastStderr + s).slice(-4096);
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      if (!line) return;
      let parsed: { id?: number; result?: unknown; error?: string };
      try {
        parsed = JSON.parse(line) as { id?: number; result?: unknown; error?: string };
      } catch {
        return;
      }
      if (typeof parsed.id !== "number") return;
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.error) {
        entry.reject(new Error(`${this.label} error (${entry.method}): ${parsed.error}`));
      } else {
        entry.resolve(parsed.result);
      }
    });

    proc.on("exit", (code, signal) => {
      if (this.child !== proc) return;
      this.child = undefined;
      try {
        this.rl?.close();
      } catch {
        // ignore
      }
      this.rl = undefined;
      const detail = this.lastStderr.trim()
        ? `: ${this.lastStderr.trim().slice(-300)}`
        : "";
      const err = new Error(
        `${this.label} process exited unexpectedly (code=${code}, signal=${signal})${detail}`
      );
      this.failAllPending(err);
    });

    proc.on("error", (err) => {
      if (this.child !== proc) return;
      this.child = undefined;
      this.failAllPending(err);
    });

    return proc;
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private restartChild(reason?: Error): void {
    const oldChild = this.child;
    this.child = undefined;
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    this.rl = undefined;
    if (oldChild && !oldChild.killed) {
      try {
        oldChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    if (reason) {
      this.failAllPending(reason);
    }
  }

  call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error(`${this.label} RPC client has been disposed`));
    }

    const proc = this.ensureStarted();
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params }) + "\n";

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const timeoutErr = new Error(`${this.label} RPC timed out after ${timeoutMs}ms (${method})`);
        // Restart child on timeout and fail any other calls still queued on the wedged child
        this.restartChild(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });

      try {
        proc.stdin.write(payload);
      } catch (err: unknown) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAllPending(new Error(`${this.label} RPC client disposed`));
    this.restartChild();
  }
}
