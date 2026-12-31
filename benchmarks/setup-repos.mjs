import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPOS_DIR = path.resolve(import.meta.dirname, "repos");

function writeFiles(baseDir, files) {
  fs.rmSync(baseDir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function padHelpers(prefix, count) {
  const lines = [];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `export function ${prefix}Helper${i}(input: string, factor = ${i}): string {`,
      `  const cleaned = input.trim().toLowerCase();`,
      `  return \`\${cleaned}:\${factor * 7}\`;`,
      `}`,
      ``
    );
  }
  return lines.join("\n");
}

function createLedgerApiRepo() {
  const dir = path.join(REPOS_DIR, "ledger-api");
  writeFiles(dir, {
    "package.json": JSON.stringify(
      {
        name: "ledger-api",
        version: "1.0.0",
        type: "module",
        scripts: {
          typecheck: "tsc --noEmit",
          test: "node --test test/*.test.ts",
        },
      },
      null,
      2
    ),
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          rewriteRelativeImportExtensions: true,
          erasableSyntaxOnly: true,
        },
        include: ["src/**/*.ts", "test/**/*.ts"],
      },
      null,
      2
    ),
    "config.json": JSON.stringify(
      {
        defaultCurrency: "USD",
        flatFeeCents: 25,
        percentFeeBps: 50,
        maxTransferCents: 1000000,
      },
      null,
      2
    ),
    "src/types.ts": `export type AccountId = string;
export type Currency = "USD" | "EUR" | "GBP";

export interface Account {
  id: AccountId;
  owner: string;
  currency: Currency;
  balanceCents: number;
  frozen: boolean;
  createdAt: number;
}

export interface Receipt {
  id: string;
  from: AccountId;
  to: AccountId;
  amountCents: number;
  feeCents: number;
  currency: Currency;
  timestamp: number;
}

export interface PendingTransfer {
  id: string;
  from: AccountId;
  to: AccountId;
  amountCents: number;
  attempts: number;
  settled: boolean;
}

export interface AuditEvent {
  type: "TRANSFER" | "FREEZE" | "RECONCILE";
  actor: string;
  details: Record<string, unknown>;
  timestamp: number;
}

export interface FeeContext {
  amountCents: number;
  currency: Currency;
  isRetry?: boolean;
}

export interface HttpRequest {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}
`,
    "src/errors.ts": `export class LedgerError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class InvalidAmountError extends LedgerError {
  constructor(amount: number) {
    super("INVALID_AMOUNT", \`Invalid transfer amount: \${amount}\`, 400);
  }
}

export class AccountNotFoundError extends LedgerError {
  constructor(id: string) {
    super("ACCOUNT_NOT_FOUND", \`Account not found: \${id}\`, 404);
  }
}

export class InsufficientFundsError extends LedgerError {
  constructor(id: string, needed: number, available: number) {
    super(
      "INSUFFICIENT_FUNDS",
      \`Account \${id} needs \${needed} cents but has \${available}\`,
      409
    );
  }
}

export class AccountFrozenError extends LedgerError {
  constructor(id: string) {
    super("ACCOUNT_FROZEN", \`Account is frozen: \${id}\`, 403);
  }
}
`,
    "src/stores.ts": `import type { Account, AccountId, AuditEvent, PendingTransfer } from "./types.ts";

export interface AccountStore {
  get(id: AccountId): Account | undefined;
  save(account: Account): void;
  list(): Account[];
}

export interface AuditLogger {
  record(event: AuditEvent): void;
  all(): AuditEvent[];
}

export interface PendingStore {
  add(p: PendingTransfer): void;
  listUnsettled(): PendingTransfer[];
  markSettled(id: string): void;
}

export class InMemoryAccountStore implements AccountStore {
  private readonly items = new Map<AccountId, Account>();

  constructor(initial: Account[] = []) {
    for (const a of initial) {
      this.items.set(a.id, { ...a });
    }
  }

  get(id: AccountId): Account | undefined {
    return this.items.get(id);
  }

  save(account: Account): void {
    this.items.set(account.id, account);
  }

  list(): Account[] {
    return Array.from(this.items.values());
  }
}

export class InMemoryAuditLogger implements AuditLogger {
  private readonly events: AuditEvent[] = [];

  record(event: AuditEvent): void {
    this.events.push(event);
  }

  all(): AuditEvent[] {
    return [...this.events];
  }
}

export class InMemoryPendingStore implements PendingStore {
  private readonly items = new Map<string, PendingTransfer>();

  add(p: PendingTransfer): void {
    this.items.set(p.id, { ...p });
  }

  listUnsettled(): PendingTransfer[] {
    return Array.from(this.items.values()).filter((p) => !p.settled);
  }

  markSettled(id: string): void {
    const item = this.items.get(id);
    if (item) item.settled = true;
  }
}
`,
    "src/fees.ts": `import type { FeeContext } from "./types.ts";

const FLAT_FEE_CENTS = 25;
const BPS_RATE = 50; // 0.50%

export class FeeCalculator {
  private readonly flatFeeCents: number;
  private readonly bpsRate: number;

  constructor(flatFeeCents = FLAT_FEE_CENTS, bpsRate = BPS_RATE) {
    this.flatFeeCents = flatFeeCents;
    this.bpsRate = bpsRate;
  }

  /**
   * Computes total transfer fee in cents.
   * BUG (intentional for Task 1C): still applies flatFeeCents when ctx.isRetry is true!
   */
  computeFee(ctx: FeeContext): number {
    if (ctx.amountCents <= 0) return 0;
    const pct = Math.floor((ctx.amountCents * this.bpsRate) / 10000);
    return this.flatFeeCents + pct;
  }

  estimateNetAmount(ctx: FeeContext): number {
    return Math.max(0, ctx.amountCents - this.computeFee(ctx));
  }
}

${padHelpers("feeUtil", 18)}
`,
    "src/ledger.ts": `import {
  AccountFrozenError,
  AccountNotFoundError,
  InsufficientFundsError,
  InvalidAmountError,
} from "./errors.ts";
import { FeeCalculator } from "./fees.ts";
import type { AccountStore, AuditLogger } from "./stores.ts";
import type { AccountId, Receipt } from "./types.ts";

const MAX_TRANSFER_CENTS = 1_000_000;

export class LedgerService {
  private readonly accounts: AccountStore;
  private readonly audit: AuditLogger;
  private readonly fees: FeeCalculator;
  private receiptSeq = 0;

  constructor(accounts: AccountStore, audit: AuditLogger, fees = new FeeCalculator()) {
    this.accounts = accounts;
    this.audit = audit;
    this.fees = fees;
  }

  transfer(
    from: AccountId,
    to: AccountId,
    amountCents: number,
    options: { isRetry?: boolean } = {}
  ): Receipt {
    if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
      throw new InvalidAmountError(amountCents);
    }
    const src = this.accounts.get(from);
    if (!src) throw new AccountNotFoundError(from);
    const dst = this.accounts.get(to);
    if (!dst) throw new AccountNotFoundError(to);
    if (src.frozen) throw new AccountFrozenError(from);
    if (dst.frozen) throw new AccountFrozenError(to);

    const feeCents = this.fees.computeFee({
      amountCents,
      currency: src.currency,
      isRetry: options.isRetry,
    });
    const totalDebit = amountCents + feeCents;
    if (src.balanceCents < totalDebit) {
      throw new InsufficientFundsError(from, totalDebit, src.balanceCents);
    }

    src.balanceCents -= totalDebit;
    dst.balanceCents += amountCents;
    this.accounts.save(src);
    this.accounts.save(dst);

    const receipt: Receipt = {
      id: \`rcpt_\${++this.receiptSeq}\`,
      from,
      to,
      amountCents,
      feeCents,
      currency: src.currency,
      timestamp: Date.now(),
    };

    this.audit.record({
      type: "TRANSFER",
      actor: from,
      details: { receiptId: receipt.id, to, amountCents, feeCents },
      timestamp: receipt.timestamp,
    });

    return receipt;
  }

  freezeAccount(id: AccountId, actor: string): void {
    const acc = this.accounts.get(id);
    if (!acc) throw new AccountNotFoundError(id);
    acc.frozen = true;
    this.accounts.save(acc);
    this.audit.record({
      type: "FREEZE",
      actor,
      details: { accountId: id },
      timestamp: Date.now(),
    });
  }

  getBalance(id: AccountId): number {
    const acc = this.accounts.get(id);
    if (!acc) throw new AccountNotFoundError(id);
    return acc.balanceCents;
  }
}

${padHelpers("ledgerMisc", 15)}
`,
    "src/reconcile.ts": `import { LedgerService } from "./ledger.ts";
import type { AuditLogger, PendingStore } from "./stores.ts";
import type { Receipt } from "./types.ts";

export class ReconciliationJob {
  private readonly ledger: LedgerService;
  private readonly pending: PendingStore;
  private readonly audit: AuditLogger;

  constructor(ledger: LedgerService, pending: PendingStore, audit: AuditLogger) {
    this.ledger = ledger;
    this.pending = pending;
    this.audit = audit;
  }

  reconcilePending(): Receipt[] {
    const settled: Receipt[] = [];
    for (const item of this.pending.listUnsettled()) {
      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, {
        isRetry: item.attempts > 0,
      });
      this.pending.markSettled(item.id);
      settled.push(receipt);
    }
    this.audit.record({
      type: "RECONCILE",
      actor: "system",
      details: { settledCount: settled.length },
      timestamp: Date.now(),
    });
    return settled;
  }
}

${padHelpers("reconcileMisc", 12)}
`,
    "src/routes.ts": `import { LedgerError } from "./errors.ts";
import { LedgerService } from "./ledger.ts";
import type { HttpRequest, HttpResponse } from "./types.ts";

export type RouteHandler = (req: HttpRequest) => HttpResponse;

export class ApiRouter {
  private readonly routes = new Map<string, RouteHandler>();

  register(method: "GET" | "POST", routePath: string, handler: RouteHandler): void {
    this.routes.set(\`\${method} \${routePath}\`, handler);
  }

  dispatch(req: HttpRequest): HttpResponse {
    const handler = this.routes.get(\`\${req.method} \${req.path}\`);
    if (!handler) return { status: 404, body: { error: "NotFound" } };
    try {
      return handler(req);
    } catch (err) {
      if (err instanceof LedgerError) {
        return { status: err.httpStatus, body: { code: err.code, error: err.message } };
      }
      return { status: 500, body: { error: "InternalError" } };
    }
  }
}

export function createLedgerRouter(ledger: LedgerService): ApiRouter {
  const router = new ApiRouter();

  const postTransfer: RouteHandler = (req) => {
    const from = String(req.body?.from ?? "");
    const to = String(req.body?.to ?? "");
    const amountCents = Number(req.body?.amountCents ?? 0);
    const receipt = ledger.transfer(from, to, amountCents);
    return { status: 201, body: receipt };
  };

  const getBalance: RouteHandler = (req) => {
    const id = String(req.body?.id ?? "");
    return { status: 200, body: { id, balanceCents: ledger.getBalance(id) } };
  };

  router.register("POST", "/transfers", postTransfer);
  router.register("GET", "/balance", getBalance);
  return router;
}

${padHelpers("routeMisc", 12)}
`,
    "src/reports.ts": `import type { AccountStore, AuditLogger } from "./stores.ts";

export function summarizeBalances(store: AccountStore): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const acc of store.list()) {
    totals[acc.currency] = (totals[acc.currency] ?? 0) + acc.balanceCents;
  }
  return totals;
}

export function countAuditEvents(audit: AuditLogger): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const ev of audit.all()) {
    counts[ev.type] = (counts[ev.type] ?? 0) + 1;
  }
  return counts;
}

${padHelpers("reportMisc", 25)}
`,
    "src/index.ts": `export * from "./errors.ts";
export * from "./fees.ts";
export * from "./ledger.ts";
export * from "./reconcile.ts";
export * from "./reports.ts";
export * from "./routes.ts";
export * from "./stores.ts";
export * from "./types.ts";
`,
    "test/ledger.test.ts": `import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { InsufficientFundsError, InvalidAmountError } from "../src/errors.ts";
import { LedgerService } from "../src/ledger.ts";
import { ReconciliationJob } from "../src/reconcile.ts";
import {
  InMemoryAccountStore,
  InMemoryAuditLogger,
  InMemoryPendingStore,
} from "../src/stores.ts";

describe("LedgerService", () => {
  let accounts: InMemoryAccountStore;
  let audit: InMemoryAuditLogger;
  let ledger: LedgerService;

  beforeEach(() => {
    accounts = new InMemoryAccountStore([
      { id: "alice", owner: "Alice", currency: "USD", balanceCents: 10000, frozen: false, createdAt: 1 },
      { id: "bob", owner: "Bob", currency: "USD", balanceCents: 5000, frozen: false, createdAt: 1 },
    ]);
    audit = new InMemoryAuditLogger();
    ledger = new LedgerService(accounts, audit);
  });

  test("transfers funds and deducts fee", () => {
    const receipt = ledger.transfer("alice", "bob", 1000);
    assert.equal(receipt.amountCents, 1000);
    assert.equal(receipt.feeCents, 30); // 25 flat + 5 (0.5%)
    assert.equal(ledger.getBalance("alice"), 8970);
    assert.equal(ledger.getBalance("bob"), 6000);
  });

  test("rejects zero or negative amounts", () => {
    assert.throws(() => ledger.transfer("alice", "bob", 0), InvalidAmountError);
    assert.throws(() => ledger.transfer("alice", "bob", -100), InvalidAmountError);
  });

  test("rejects insufficient funds", () => {
    assert.throws(() => ledger.transfer("alice", "bob", 10000), InsufficientFundsError);
  });

  test("reconciles pending transfers", () => {
    const pending = new InMemoryPendingStore();
    pending.add({ id: "p1", from: "alice", to: "bob", amountCents: 1000, attempts: 0, settled: false });
    const job = new ReconciliationJob(ledger, pending, audit);
    const receipts = job.reconcilePending();
    assert.equal(receipts.length, 1);
    assert.equal(pending.listUnsettled().length, 0);
  });
});
`,
    "test/routes.test.ts": `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LedgerService } from "../src/ledger.ts";
import { createLedgerRouter } from "../src/routes.ts";
import { InMemoryAccountStore, InMemoryAuditLogger } from "../src/stores.ts";

describe("Ledger HTTP routes", () => {
  test("POST /transfers creates receipt", () => {
    const accounts = new InMemoryAccountStore([
      { id: "alice", owner: "Alice", currency: "USD", balanceCents: 10000, frozen: false, createdAt: 1 },
      { id: "bob", owner: "Bob", currency: "USD", balanceCents: 1000, frozen: false, createdAt: 1 },
    ]);
    const ledger = new LedgerService(accounts, new InMemoryAuditLogger());
    const router = createLedgerRouter(ledger);

    const res = router.dispatch({
      method: "POST",
      path: "/transfers",
      body: { from: "alice", to: "bob", amountCents: 2000 },
    });
    assert.equal(res.status, 201);
    assert.equal(ledger.getBalance("bob"), 3000);
  });
});
`,
  });
  return dir;
}

function createTaskEngineRepo() {
  const dir = path.join(REPOS_DIR, "task-engine");
  writeFiles(dir, {
    "package.json": JSON.stringify(
      {
        name: "task-engine",
        version: "1.0.0",
        type: "module",
        scripts: {
          typecheck: "tsc --noEmit",
          test: "node --test test/*.test.ts",
        },
      },
      null,
      2
    ),
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          rewriteRelativeImportExtensions: true,
          erasableSyntaxOnly: true,
        },
        include: ["src/**/*.ts", "test/**/*.ts"],
      },
      null,
      2
    ),
    "src/types.ts": `export type TaskStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";

export interface TaskDefinition {
  id: string;
  deps: string[];
  softDeps?: string[];
  run: (ctx: TaskContext) => Promise<unknown> | unknown;
}

export interface TaskContext {
  taskId: string;
  results: ReadonlyMap<string, unknown>;
}

export interface TaskState {
  taskId: string;
  status: TaskStatus;
  output?: unknown;
  error?: string;
}

export interface RunSummary {
  states: Record<string, TaskState>;
  order: string[];
}
`,
    "src/errors.ts": `export class CyclicDependencyError extends Error {
  readonly cycle: string[];
  constructor(cycle: string[]) {
    super(\`Cyclic dependency detected: \${cycle.join(" -> ")}\`);
    this.cycle = cycle;
  }
}

export class UnknownDependencyError extends Error {
  constructor(taskId: string, depId: string) {
    super(\`Task "\${taskId}" depends on unknown task "\${depId}"\`);
  }
}
`,
    "src/state-store.ts": `import type { TaskState } from "./types.ts";

export interface StateStore {
  saveState(taskId: string, state: TaskState): void;
  getState(taskId: string): TaskState | undefined;
  allStates(): Record<string, TaskState>;
}

export class MemoryStateStore implements StateStore {
  private readonly map = new Map<string, TaskState>();

  saveState(taskId: string, state: TaskState): void {
    this.map.set(taskId, { ...state });
  }

  getState(taskId: string): TaskState | undefined {
    return this.map.get(taskId);
  }

  allStates(): Record<string, TaskState> {
    const out: Record<string, TaskState> = {};
    for (const [k, v] of this.map) out[k] = v;
    return out;
  }
}

export class LoggingStateStore implements StateStore {
  private readonly inner: StateStore;
  readonly log: string[] = [];

  constructor(inner: StateStore) {
    this.inner = inner;
  }

  saveState(taskId: string, state: TaskState): void {
    this.log.push(\`\${taskId}:\${state.status}\`);
    this.inner.saveState(taskId, state);
  }

  getState(taskId: string): TaskState | undefined {
    return this.inner.getState(taskId);
  }

  allStates(): Record<string, TaskState> {
    return this.inner.allStates();
  }
}

${padHelpers("storeMisc", 15)}
`,
    "src/scheduler.ts": `import { CyclicDependencyError, UnknownDependencyError } from "./errors.ts";
import { MemoryStateStore, type StateStore } from "./state-store.ts";
import type { RunSummary, TaskDefinition } from "./types.ts";

export class DagScheduler {
  private readonly tasks = new Map<string, TaskDefinition>();
  private readonly store: StateStore;

  constructor(store: StateStore = new MemoryStateStore()) {
    this.store = store;
  }

  register(task: TaskDefinition): void {
    this.tasks.set(task.id, task);
  }

  /**
   * Computes topological execution order.
   * BUG (intentional for Task 2C): ignores softDeps when detecting cycles!
   */
  topologicalOrder(): string[] {
    for (const task of this.tasks.values()) {
      for (const dep of task.deps) {
        if (!this.tasks.has(dep)) {
          throw new UnknownDependencyError(task.id, dep);
        }
      }
    }

    const visited = new Set<string>();
    const visiting = new Set<string>();
    const order: string[] = [];

    const dfs = (id: string, stack: string[]) => {
      if (visiting.has(id)) {
        const idx = stack.indexOf(id);
        throw new CyclicDependencyError([...stack.slice(idx), id]);
      }
      if (visited.has(id)) return;
      visiting.add(id);
      const task = this.tasks.get(id)!;
      for (const dep of task.deps) {
        dfs(dep, [...stack, id]);
      }
      visiting.delete(id);
      visited.add(id);
      order.push(id);
    };

    for (const id of this.tasks.keys()) {
      dfs(id, []);
    }
    return order;
  }

  async run(): Promise<RunSummary> {
    const order = this.topologicalOrder();
    const results = new Map<string, unknown>();

    for (const id of order) {
      const task = this.tasks.get(id)!;
      const depFailed = task.deps.some((d) => {
        const st = this.store.getState(d)?.status;
        return st === "failed" || st === "skipped";
      });
      if (depFailed) {
        this.store.saveState(id, { taskId: id, status: "skipped" });
        continue;
      }

      this.store.saveState(id, { taskId: id, status: "running" });
      try {
        const output = await task.run({ taskId: id, results });
        results.set(id, output);
        this.store.saveState(id, { taskId: id, status: "succeeded", output });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.saveState(id, { taskId: id, status: "failed", error: message });
      }
    }

    return { states: this.store.allStates(), order };
  }
}

${padHelpers("schedMisc", 15)}
`,
    "src/runner-cli.ts": `import { DagScheduler } from "./scheduler.ts";
import { LoggingStateStore, MemoryStateStore } from "./state-store.ts";
import type { RunSummary, TaskDefinition } from "./types.ts";

export async function runPipeline(tasks: TaskDefinition[]): Promise<{
  summary: RunSummary;
  auditLog: string[];
}> {
  const store = new LoggingStateStore(new MemoryStateStore());
  const scheduler = new DagScheduler(store);
  for (const t of tasks) scheduler.register(t);
  const summary = await scheduler.run();
  return { summary, auditLog: store.log };
}

export function seedCompletedState(store: MemoryStateStore, taskId: string, output: unknown): void {
  store.saveState(taskId, { taskId, status: "succeeded", output });
}

${padHelpers("cliMisc", 15)}
`,
    "src/index.ts": `export * from "./errors.ts";
export * from "./runner-cli.ts";
export * from "./scheduler.ts";
export * from "./state-store.ts";
export * from "./types.ts";
`,
    "test/scheduler.test.ts": `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CyclicDependencyError } from "../src/errors.ts";
import { runPipeline, seedCompletedState } from "../src/runner-cli.ts";
import { DagScheduler } from "../src/scheduler.ts";
import { MemoryStateStore } from "../src/state-store.ts";

describe("DagScheduler", () => {
  test("executes tasks in dependency order", async () => {
    const { summary } = await runPipeline([
      { id: "b", deps: ["a"], run: ({ results }) => Number(results.get("a")) * 2 },
      { id: "a", deps: [], run: () => 21 },
    ]);
    assert.deepEqual(summary.order, ["a", "b"]);
    assert.equal(summary.states["b"].output, 42);
  });

  test("skips downstream tasks on failure", async () => {
    const { summary } = await runPipeline([
      { id: "a", deps: [], run: () => { throw new Error("boom"); } },
      { id: "b", deps: ["a"], run: () => 1 },
    ]);
    assert.equal(summary.states["a"].status, "failed");
    assert.equal(summary.states["b"].status, "skipped");
  });

  test("detects hard dependency cycles", () => {
    const sched = new DagScheduler();
    sched.register({ id: "a", deps: ["b"], run: () => 1 });
    sched.register({ id: "b", deps: ["a"], run: () => 2 });
    assert.throws(() => sched.topologicalOrder(), CyclicDependencyError);
  });

  test("seeds completed state into store", () => {
    const store = new MemoryStateStore();
    seedCompletedState(store, "init", { ok: true });
    assert.equal(store.getState("init")?.status, "succeeded");
  });
});
`,
  });
  return dir;
}

const r1 = createLedgerApiRepo();
const r2 = createTaskEngineRepo();
console.log("Created benchmark repos:", r1, r2);

for (const repo of [r1, r2]) {
  execFileSync(path.resolve(import.meta.dirname, "../node_modules/.bin/tsc"), ["--noEmit"], {
    cwd: repo,
    stdio: "inherit",
  });
  execFileSync(process.execPath, ["--test", "test/ledger.test.ts"].filter((f) => fs.existsSync(path.join(repo, f)) || f === "--test"), {
    cwd: repo,
    stdio: "inherit",
  });
}
console.log("Typecheck passed on both repos!");
