import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { LayersDaemon } from "../dist/daemon.js";

const CLI_PATH = path.resolve(import.meta.dirname, "../dist/cli.js");

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });

  // Root tsconfig deliberately excludes test/ to test tsconfig.test.json / *.test.ts merging
  fs.writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
        exclude: ["test/**/*.ts"],
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ maxTransferAmount: 10000, currency: "USD" }, null, 2)
  );

  fs.writeFileSync(
    path.join(dir, "src/types.ts"),
    `export type AccountId = string;

export interface Account {
  id: AccountId;
  balance: number;
}

export interface Receipt {
  from: AccountId;
  to: AccountId;
  amount: number;
}
`
  );

  fs.writeFileSync(
    path.join(dir, "src/helper.ts"),
    `export function formatCents(amount: number): string {
  return \`$\${(amount / 100).toFixed(2)}\`;
}
`
  );

  fs.writeFileSync(
    path.join(dir, "src/ledger.ts"),
    `import { Account, AccountId, Receipt } from "./types.js";

const DEFAULT_FEE = 5;

// === Overload Section Banner ===

/**
 * Formats an account amount.
 */
export function parseAmount(v: string): number;
export function parseAmount(v: number): number;
export function parseAmount(v: string | number): number {
  return typeof v === "string" ? Number(v) : v;
}

function Log(_target: unknown, _key: string, desc: PropertyDescriptor) {
  return desc;
}

export class LedgerService {
  private readonly accounts = new Map<AccountId, Account>();

  constructor(initial: Account[]) {
    for (const a of initial) this.accounts.set(a.id, a);
  }

  /**
   * Transfers funds between two accounts.
   */
  @Log
  transfer(from: AccountId, to: AccountId, amount: number): Receipt {
    if (amount <= 0) throw new Error("InvalidAmount");
    const src = this.accounts.get(from);
    const dst = this.accounts.get(to);
    if (!src || !dst) throw new Error("AccountNotFound");
    if (src.balance < amount + DEFAULT_FEE) throw new Error("InsufficientFunds");
    src.balance -= amount + DEFAULT_FEE;
    dst.balance += amount;
    return { from, to, amount };
  }
}
`
  );

  // Create 7 external callers to test auto-expand cap (max 5 + remaining_broken_callers = 2)
  const callerLines = [
    `import { LedgerService } from "./ledger.js";`,
    ``,
  ];
  for (let i = 1; i <= 7; i++) {
    callerLines.push(
      `export function caller${i}(svc: LedgerService) {`,
      `  return svc.transfer("a", "b", ${i * 10});`,
      `}`,
      ``
    );
  }
  fs.writeFileSync(path.join(dir, "src/callers.ts"), callerLines.join("\n"));

  // Test file excluded by root tsconfig.json
  fs.writeFileSync(
    path.join(dir, "test/ledger.test.ts"),
    `import { LedgerService } from "../src/ledger.js";

declare function describe(name: string, fn: () => void): void;
declare function beforeEach(fn: () => void): void;
declare function test(name: string, fn: () => void): void;

describe("LedgerService", () => {
  let svc: LedgerService;

  beforeEach(() => {
    svc = new LedgerService([
      { id: "a", balance: 500 },
      { id: "b", balance: 100 },
    ]);
  });

  test("transfers money", () => {
    const r = svc.transfer("a", "b", 50);
    if (r.amount !== 50) throw new Error("bad");
  });

  test("transfers money", () => {
    const r = svc.transfer("a", "b", 25);
    if (r.amount !== 25) throw new Error("bad");
  });
});
`
  );

  return dir;
}

describe("layers Phase 1 core", () => {
  const dirsToClean = [];

  afterEach(() => {
    while (dirsToClean.length > 0) {
      const d = dirsToClean.pop();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("indexes overloads as one unit, preserves JSDoc & decorators, merges excluded tests, and builds scoped slices", async () => {
    const dir = makeFixtureRepo();
    dirsToClean.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      // Overloads grouped as 1 symbol with contiguous JSDoc (excluding section banner)
      const parseSym = daemon.index.getSymbol("src/ledger.ts::parseAmount");
      assert.ok(parseSym, "parseAmount indexed");
      assert.ok(parseSym.code.startsWith("/**\n * Formats an account amount."), "includes JSDoc");
      assert.ok(!parseSym.code.includes("Overload Section Banner"), "excludes section banner");
      assert.ok(parseSym.code.includes("parseAmount(v: string): number;"), "includes overload 1");
      assert.ok(parseSym.code.includes("return typeof v === \"string\""), "includes impl");

      // Excluded test file is still indexed + duplicate test names disambiguated
      const t1 = daemon.index.getSymbol("test/ledger.test.ts::LedgerService > transfers money");
      const t2 = daemon.index.getSymbol("test/ledger.test.ts::LedgerService > transfers money#2");
      assert.ok(t1, "first test indexed");
      assert.ok(t2, "duplicate test disambiguated with #2");

      // Slice for transfer includes enclosing class fields, module const DEFAULT_FEE, referenced types, and test setup
      const slice = await daemon.slicer.buildSlice({
        seeds: ["src/ledger.ts::LedgerService.transfer"],
        budget: 2500,
      });
      assert.equal(slice.editable.length, 1);
      const editItem = slice.editable[0];
      assert.ok(editItem.code.includes("@Log"), "preserves decorator");
      assert.ok(editItem.enclosing_scope?.includes("DEFAULT_FEE"), "includes referenced module const");
      assert.ok(editItem.enclosing_scope?.includes("private readonly accounts"), "includes class fields");
      assert.ok(slice.types.some((t) => t.id === "src/types.ts::Receipt"), "includes depth-1 type Receipt");
      assert.ok(slice.tests.length >= 1, "includes linked test");
      assert.ok(
        slice.tests[0].enclosing_scope?.includes("beforeEach"),
        "test includes enclosing beforeEach setup"
      );
      assert.ok(
        slice.callers[0]?.callers_count === 7 && slice.callers[0].truncated === true,
        "caps caller summary at 5 of 7"
      );

      // Escape hatch: grep finds non-TS config.json
      const grepRes = await daemon.slicer.expand({ mode: "grep", query: "maxTransferAmount" });
      assert.equal(grepRes.matches.length, 1);
      assert.equal(grepRes.matches[0].file, "config.json");
    } finally {
      daemon.host.dispose();
    }
  });

  it("shadow-splices class methods, rejects syntax errors before writing, auto-imports, caps auto-expand at 5, and guards undo", async () => {
    const dir = makeFixtureRepo();
    dirsToClean.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      const sym = daemon.index.getSymbol("src/ledger.ts::LedgerService.transfer");
      assert.ok(sym);

      // 1. Syntax error in class method aborts before touching disk
      const badRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "replace",
            id: sym.id,
            sha: sym.sha,
            code: `@Log\ntransfer(from: AccountId { broken syntax`,
          },
        ],
        verify: "types",
      });
      assert.equal(badRes.status, "aborted");
      assert.ok(badRes.error?.includes("Syntax error"));
      assert.ok(
        fs.readFileSync(path.join(dir, "src/ledger.ts"), "utf8").includes("InvalidAmount"),
        "disk untouched on syntax abort"
      );

      // 2. Valid class method edit with new required param + unresolved import (formatCents)
      //    -> keeps edits on disk, auto-imports formatCents, reports type errors, caps auto-expand at 5!
      const editRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "replace",
            id: sym.id,
            sha: sym.sha,
            code: `/**\n * Transfers funds between two accounts.\n */\n@Log\ntransfer(from: AccountId, to: AccountId, amount: number, memo: string): Receipt {\n  if (amount <= 0) throw new Error(\`InvalidAmount:\${formatCents(amount)}:\${memo}\`);\n  const src = this.accounts.get(from);\n  const dst = this.accounts.get(to);\n  if (!src || !dst) throw new Error("AccountNotFound");\n  if (src.balance < amount + DEFAULT_FEE) throw new Error("InsufficientFunds");\n  src.balance -= amount + DEFAULT_FEE;\n  dst.balance += amount;\n  return { from, to, amount };\n}`,
          },
        ],
        auto_imports: true,
        verify: "types",
      });

      assert.equal(editRes.status, "type_errors", "reports broken callers");
      assert.ok(editRes.snapshot_id, "recorded undo snapshot");
      assert.ok(
        editRes.auto_imports_applied.some((s) => s.includes("./helper.js")),
        `auto-imported helper: ${JSON.stringify(editRes.auto_imports_applied)}`
      );
      assert.equal(editRes.auto_expanded_callers.length, 5, "capped auto-expanded callers at 5");
      assert.ok(
        editRes.remaining_broken_callers >= 2,
        `expected >=2 remaining broken callers, got ${editRes.remaining_broken_callers}`
      );

      // Disk keeps the edit (no hard rollback!)
      const diskAfter = fs.readFileSync(path.join(dir, "src/ledger.ts"), "utf8");
      assert.ok(diskAfter.includes("memo: string"));
      assert.ok(diskAfter.includes("formatCents"));

      // 3. External edit triggers undo conflict unless force: true
      fs.writeFileSync(path.join(dir, "src/ledger.ts"), diskAfter + "\n// external vscode edit\n");
      const conflictUndo = await daemon.editor.undo({ snapshot_id: editRes.snapshot_id });
      assert.equal(conflictUndo.status, "conflict");
      assert.deepEqual(conflictUndo.conflicts, ["src/ledger.ts"]);

      // 4. Forced undo restores original
      const forcedUndo = await daemon.editor.undo({ snapshot_id: editRes.snapshot_id, force: true });
      assert.equal(forcedUndo.status, "ok");
      assert.ok(!fs.readFileSync(path.join(dir, "src/ledger.ts"), "utf8").includes("memo: string"));

      // 5. Deterministic CPU rename across files
      const renameRes = await daemon.editor.refactor({
        op: "rename",
        id: "src/ledger.ts::LedgerService.transfer",
        new_name: "moveFunds",
      });
      assert.equal(renameRes.status, "ok");
      assert.equal(renameRes.diagnostics.length, 0);
      assert.ok(renameRes.files_changed.includes("src/callers.ts"));
      assert.ok(renameRes.files_changed.includes("test/ledger.test.ts"));
      assert.ok(fs.readFileSync(path.join(dir, "src/callers.ts"), "utf8").includes("svc.moveFunds("));
    } finally {
      daemon.host.dispose();
    }
  });

  it("auto-starts layersd via CLI, serves slice/status/stop cleanly", () => {
    const dir = makeFixtureRepo();
    dirsToClean.push(dir);

    try {
      const stoppedRaw = execFileSync(process.execPath, [CLI_PATH, "status", "--root", dir], {
        encoding: "utf8",
      });
      assert.equal(JSON.parse(stoppedRaw).running, false, "status should not auto-start daemon");

      const sliceRaw = execFileSync(
        process.execPath,
        [CLI_PATH, "slice", "--root", dir, "--query", "InsufficientFunds", "--json-out"],
        { encoding: "utf8" }
      );
      const slice = JSON.parse(sliceRaw);
      assert.ok(
        slice.editable.some((e) => e.id === "src/ledger.ts::LedgerService.transfer"),
        "BM25 over full body found transfer via error string InsufficientFunds"
      );

      const statusRaw = execFileSync(process.execPath, [CLI_PATH, "status", "--root", dir], {
        encoding: "utf8",
      });
      const status = JSON.parse(statusRaw);
      assert.equal(status.ok, true);
      assert.equal(status.protocolVersion, 1);
      assert.ok(status.symbols >= 10);

      const compactSlice = execFileSync(
        process.execPath,
        [CLI_PATH, "slice", "--root", dir, "--query", "InsufficientFunds", "--include-callers"],
        { encoding: "utf8" }
      );
      assert.ok(compactSlice.includes("=== SLICE"), "compact format renders cleanly");
      assert.ok(compactSlice.includes("src/ledger.ts::LedgerService.transfer"), "contains target");
    } finally {
      execFileSync(process.execPath, [CLI_PATH, "stop", "--root", dir], { encoding: "utf8" });
    }
  });

  it("enforces path traversal guard, ** globs, disk-drift detection, create id/sha, and constructor indexing", async () => {
    const dir = makeFixtureRepo();
    dirsToClean.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      // 1. Path traversal blocked
      await assert.rejects(
        () => daemon.slicer.expand({ mode: "raw", file: "../../etc/passwd" }),
        /escapes workspace root/
      );

      // 2. **/*.ts glob works across nested directories
      const globRes = await daemon.slicer.expand({
        mode: "grep",
        query: "InsufficientFunds",
        glob: "**/*.ts",
      });
      assert.equal(globRes.matches.length, 1);
      assert.equal(globRes.matches[0].file, "src/ledger.ts");

      // 3. Constructor is indexed as a symbol
      const ctor = daemon.index.getSymbol("src/ledger.ts::LedgerService.constructor");
      assert.ok(ctor, "class constructor indexed");

      // 4. Create inside class returns refreshed id + sha
      const createRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "create",
            file: "src/ledger.ts",
            position: "inside:src/ledger.ts::LedgerService",
            code: `getBalance(id: AccountId): number {\n  return this.accounts.get(id)?.balance ?? 0;\n}`,
          },
        ],
        verify: "types",
      });
      assert.equal(createRes.status, "ok");
      assert.ok(
        createRes.updated.some(
          (u) => u.id === "src/ledger.ts::LedgerService.getBalance" && typeof u.sha === "string"
        ),
        `expected created symbol id/sha, got ${JSON.stringify(createRes.updated)}`
      );

      // 5. External disk drift aborts instead of corrupting file
      const balSym = daemon.index.getSymbol("src/ledger.ts::LedgerService.getBalance");
      assert.ok(balSym);
      const ledgerPath = path.join(dir, "src/ledger.ts");
      fs.writeFileSync(ledgerPath, "// shifted header\n" + fs.readFileSync(ledgerPath, "utf8"));
      const driftRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "replace",
            id: balSym.id,
            sha: balSym.sha,
            code: `getBalance(id: AccountId): number {\n  return 0;\n}`,
          },
        ],
        verify: "types",
      });
      assert.equal(driftRes.status, "aborted");
      assert.ok(driftRes.error?.includes("changed on disk"));
    } finally {
      daemon.host.dispose();
    }
  });

  it("supports within-symbol targeted patch ops and rejects missing/ambiguous targets", async () => {
    const dir = makeFixtureRepo();
    dirsToClean.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      const sym = daemon.index.getSymbol("src/ledger.ts::LedgerService.transfer");
      assert.ok(sym);

      // Missing target aborts cleanly
      const missRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: sym.id,
            sha: sym.sha,
            edits: [{ target: "nonExistentLine()", replacement: "foo()" }],
          },
        ],
        verify: "types",
      });
      assert.equal(missRes.status, "aborted");
      assert.ok(missRes.error?.includes("Patch target not found"));

      // Ambiguous target aborts cleanly
      const ambRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: sym.id,
            sha: sym.sha,
            edits: [{ target: "throw new Error(", replacement: "throw new RangeError(" }],
          },
        ],
        verify: "types",
      });
      assert.equal(ambRes.status, "aborted");
      assert.ok(ambRes.error?.includes("ambiguous"));

      // Valid surgical 1-line patch inside a class method succeeds with 0 type errors
      const okRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: sym.id,
            sha: sym.sha,
            edits: [
              {
                target: `if (amount <= 0) throw new Error("InvalidAmount");`,
                replacement: `if (amount <= 0 || !Number.isFinite(amount)) throw new Error("InvalidAmount");`,
              },
            ],
          },
        ],
        verify: "types",
      });
      assert.equal(okRes.status, "ok");
      assert.ok(
        fs.readFileSync(path.join(dir, "src/ledger.ts"), "utf8").includes("Number.isFinite(amount)")
      );
    } finally {
      daemon.host.dispose();
    }
  });
});
