import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { LayersDaemon } from "../dist/daemon.js";

const CLI_PATH = path.resolve(import.meta.dirname, "../dist/cli.js");

function makePyFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-py-test-"));
  fs.mkdirSync(path.join(dir, "app/models"), { recursive: true });
  fs.mkdirSync(path.join(dir, "app/ledger"), { recursive: true });
  fs.mkdirSync(path.join(dir, "app/api"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "pyproject.toml"),
    `[project]
name = "finapp"
version = "0.1.0"
`
  );

  fs.writeFileSync(path.join(dir, "app/__init__.py"), "");
  fs.writeFileSync(path.join(dir, "app/models/__init__.py"), "");
  fs.writeFileSync(path.join(dir, "app/ledger/__init__.py"), "");
  fs.writeFileSync(path.join(dir, "app/api/__init__.py"), "");

  fs.writeFileSync(
    path.join(dir, "app/models/types.py"),
    `from dataclasses import dataclass
from enum import Enum
from typing import Optional, Protocol


class Status(Enum):
    PENDING = "pending"
    COMPLETED = "completed"
    FAILED = "failed"


@dataclass
class Account:
    id: str
    balance: int


@dataclass
class Receipt:
    from_id: str
    to_id: str
    amount: int
    status: Status


class Store(Protocol):
    def get_account(self, account_id: str) -> Optional[Account]:
        ...

    def save_account(self, account: Account) -> None:
        ...
`
  );

  fs.writeFileSync(
    path.join(dir, "app/ledger/store.py"),
    `from typing import Dict, List, Optional
from app.models.types import Account


class MemoryStore:
    def __init__(self, initial: List[Account]) -> None:
        self._accounts: Dict[str, Account] = {
            a.id: Account(id=a.id, balance=a.balance) for a in initial
        }

    def get_account(self, account_id: str) -> Optional[Account]:
        return self._accounts.get(account_id)

    def save_account(self, account: Account) -> None:
        self._accounts[account.id] = Account(id=account.id, balance=account.balance)
`
  );

  fs.writeFileSync(
    path.join(dir, "app/ledger/service.py"),
    `from app.models.types import Account, Receipt, Status, Store

DEFAULT_FEE = 5


class LedgerService:
    def __init__(self, store: Store) -> None:
        self.store: Store = store

    # Transfer moves funds from one account to another, charging DEFAULT_FEE.
    def transfer(self, from_id: str, to_id: str, amount: int) -> Receipt:
        if amount <= 0:
            raise ValueError("invalid amount")
        src = self.store.get_account(from_id)
        if src is None:
            raise KeyError("source account not found")
        dst = self.store.get_account(to_id)
        if dst is None:
            raise KeyError("destination account not found")
        if src.balance < amount + DEFAULT_FEE:
            raise ValueError("insufficient funds")
        src.balance -= amount + DEFAULT_FEE
        dst.balance += amount
        self.store.save_account(src)
        self.store.save_account(dst)
        return Receipt(
            from_id=from_id,
            to_id=to_id,
            amount=amount,
            status=Status.COMPLETED,
        )
`
  );

  fs.writeFileSync(
    path.join(dir, "app/api/handlers.py"),
    `from app.ledger.service import LedgerService
from app.models.types import Receipt


class Handler:
    def __init__(self, ledger: LedgerService) -> None:
        self.ledger: LedgerService = ledger

    def handle_transfer(self, from_id: str, to_id: str, amount: int) -> Receipt:
        return self.ledger.transfer(from_id, to_id, amount)

    def handle_batch_transfer(self, from_id: str, to_id: str, amount: int) -> Receipt:
        return self.ledger.transfer(from_id, to_id, amount)
`
  );

  fs.writeFileSync(
    path.join(dir, "tests/test_service.py"),
    `import unittest
from app.ledger.service import LedgerService
from app.ledger.store import MemoryStore
from app.models.types import Account


class TestLedgerService(unittest.TestCase):
    def test_transfer_success(self) -> None:
        store = MemoryStore([Account("a1", 1000), Account("a2", 100)])
        svc = LedgerService(store)
        rec = svc.transfer("a1", "a2", 200)
        self.assertEqual(rec.amount, 200)
        src = store.get_account("a1")
        assert src is not None
        self.assertEqual(src.balance, 795)
`
  );

  fs.writeFileSync(
    path.join(dir, "tests/test_handlers.py"),
    `import unittest
from app.api.handlers import Handler
from app.ledger.service import LedgerService
from app.ledger.store import MemoryStore
from app.models.types import Account


class TestHandlers(unittest.TestCase):
    def test_handle_transfer(self) -> None:
        store = MemoryStore([Account("u1", 500), Account("u2", 50)])
        h = Handler(LedgerService(store))
        rec = h.handle_transfer("u1", "u2", 100)
        self.assertEqual(rec.amount, 100)
`
  );

  return dir;
}

function makeLargePyFileRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-py-large-"));
  fs.mkdirSync(path.join(dir, "engine"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pyproject.toml"), `[project]\nname = "largeengine"\n`);
  fs.writeFileSync(path.join(dir, "engine/__init__.py"), "");

  const lines = [
    `from dataclasses import dataclass`,
    ``,
    `@dataclass`,
    `class Record:`,
    `    id: str`,
    `    value: int`,
    `    tag: str = ""`,
    ``,
    `class BigEngine:`,
    `    def __init__(self) -> None:`,
    `        self.records: dict[str, Record] = {}`,
    ``,
  ];

  // Generate 100 methods (~1,500+ LOC)
  for (let i = 0; i < 100; i++) {
    lines.push(`    def compute_metric_${i}(self, x: int, y: int) -> int:`);
    lines.push(`        acc = x + y + ${i}`);
    for (let k = 0; k < 10; k++) {
      lines.push(`        if acc % ${k + 2} == 0:`);
      lines.push(`            acc += ${k + 1}`);
    }
    lines.push(`        return acc`);
    lines.push(``);
  }

  // Add a giant >100-line method to exercise intra-symbol folding
  lines.push(`    def giant_dispatch(self, op: str, val: int) -> int:`);
  lines.push(`        result = val`);
  for (let i = 0; i < 55; i++) {
    const branchTag = i === 27 ? "special_reconcile" : `branch_${i}`;
    lines.push(`        if op == "${branchTag}":`);
    lines.push(`            result = result + ${i + 10}`);
  }
  lines.push(`        return result`);
  lines.push(``);

  fs.writeFileSync(path.join(dir, "engine/big.py"), lines.join("\n"));
  fs.writeFileSync(
    path.join(dir, "engine/test_big.py"),
    `import unittest
from engine.big import BigEngine


class TestBigEngine(unittest.TestCase):
    def test_metric_42(self) -> None:
        eng = BigEngine()
        self.assertGreater(eng.compute_metric_42(10, 20), 0)

    def test_giant_dispatch(self) -> None:
        eng = BigEngine()
        self.assertEqual(eng.giant_dispatch("special_reconcile", 5), 42)
`
  );

  return dir;
}

describe("layers Python codebase support", () => {
  const tempDirs = [];
  const daemons = [];

  afterEach(async () => {
    for (const d of daemons.splice(0)) {
      try {
        d.host.dispose();
      } catch {
        // ignore
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-detects Python repos, indexes symbols & cross-module graph, and builds scoped slices", async () => {
    const dir = makePyFixtureRepo();
    tempDirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "python");
    assert.deepEqual(daemon.host.languages, ["python"]);

    const transferSym = daemon.index.getSymbol("app/ledger/service.py::LedgerService.transfer");
    assert.ok(transferSym, "should index LedgerService.transfer");
    assert.equal(transferSym.kind, "method");
    assert.equal(transferSym.parentId, "app/ledger/service.py::LedgerService");
    assert.ok(transferSym.code.includes("# Transfer moves funds"), "should preserve contiguous # doc-comment");

    const storeSym = daemon.index.getSymbol("app/models/types.py::Store");
    assert.ok(storeSym);
    assert.equal(storeSym.kind, "interface", "Protocol should be indexed as interface");

    const statusSym = daemon.index.getSymbol("app/models/types.py::Status");
    assert.ok(statusSym);
    assert.equal(statusSym.kind, "enum", "Enum should be indexed as enum");

    // Structural Protocol implementation discovery
    const impls = await daemon.host.findImplementations(storeSym, daemon.index, 5);
    assert.ok(
      impls.includes("app/ledger/store.py::MemoryStore"),
      `Expected MemoryStore to structurally satisfy Store Protocol, got: ${JSON.stringify(impls)}`
    );

    // Cross-module callers & callees
    const slice = await daemon.slicer.buildSlice({
      seeds: ["app/ledger/service.py::LedgerService.transfer"],
      budget: 2400,
    });
    assert.equal(slice.editable.length, 1);
    assert.equal(slice.editable[0].id, "app/ledger/service.py::LedgerService.transfer");
    assert.ok(slice.editable[0].enclosing_scope?.includes("class LedgerService"));

    const callerIds = slice.callers.flatMap((c) => c.sample.map((s) => s.id));
    assert.ok(
      callerIds.includes("app/api/handlers.py::Handler.handle_transfer"),
      `Expected handle_transfer caller, got: ${JSON.stringify(callerIds)}`
    );

    const typeIds = slice.types.map((t) => t.id);
    assert.ok(
      typeIds.includes("app/models/types.py::Receipt"),
      `Expected Receipt in referenced types, got: ${JSON.stringify(typeIds)}`
    );
  });

  it("validates Python syntax, applies patches + auto-imports, detects cross-module arity errors, creates inside class, and supports undo", async () => {
    const dir = makePyFixtureRepo();
    tempDirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    const transferId = "app/ledger/service.py::LedgerService.transfer";
    const transferSym = daemon.index.getSymbol(transferId);
    assert.ok(transferSym);

    // 1. Reject syntax error before touching disk
    const badRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferId,
          sha: transferSym.sha,
          target: "if amount <= 0:",
          replacement: "if amount <= 0",
        },
      ],
    });
    assert.equal(badRes.status, "aborted");
    assert.match(badRes.error ?? "", /Syntax/i);

    // 2. Patch + auto-import a workspace symbol (MemoryStore) & stdlib (math)
    const handlerId = "app/api/handlers.py::Handler.handle_transfer";
    const handlerSym = daemon.index.getSymbol(handlerId);
    assert.ok(handlerSym);
    const autoImpRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: handlerId,
          sha: handlerSym.sha,
          target: "return self.ledger.transfer(from_id, to_id, amount)",
          replacement: "assert math.isfinite(amount)\n        return self.ledger.transfer(from_id, to_id, amount)",
        },
      ],
      auto_imports: true,
      verify: "tests",
    });
    assert.equal(autoImpRes.status, "ok", `Unexpected failure: ${JSON.stringify(autoImpRes)}`);
    assert.ok(
      autoImpRes.auto_imports_applied.some((s) => s.includes("import math")),
      `Expected math auto-import, got: ${JSON.stringify(autoImpRes.auto_imports_applied)}`
    );
    assert.equal(autoImpRes.tests?.passed, true);

    // Undo restores clean state
    const undoRes = await daemon.editor.undo({ snapshot_id: autoImpRes.snapshot_id });
    assert.equal(undoRes.status, "ok");
    const restoredText = fs.readFileSync(path.join(dir, "app/api/handlers.py"), "utf8");
    assert.ok(!restoredText.includes("import math"));

    // 3. Change signature arity -> cross-module diagnostics + auto_expanded_callers
    const freshTransfer = daemon.index.getSymbol(transferId);
    const breakRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferId,
          sha: freshTransfer.sha,
          target: "def transfer(self, from_id: str, to_id: str, amount: int) -> Receipt:",
          replacement: "def transfer(self, from_id: str, to_id: str, amount: int, memo: str) -> Receipt:",
        },
      ],
      verify: "types",
    });
    assert.equal(breakRes.status, "type_errors");
    assert.ok(
      breakRes.diagnostics.some((d) => d.file === "app/api/handlers.py" && d.code === "PY0004"),
      `Expected PY0004 arity diagnostic in handlers.py, got: ${JSON.stringify(breakRes.diagnostics)}`
    );
    assert.ok(
      breakRes.auto_expanded_callers.some((c) => c.id === "app/api/handlers.py::Handler.handle_transfer"),
      `Expected auto_expanded_callers to include handle_transfer, got: ${JSON.stringify(breakRes.auto_expanded_callers.map((c) => c.id))}`
    );

    await daemon.editor.undo({ snapshot_id: breakRes.snapshot_id });

    // 4. Create new method inside class + explicit import
    const createRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "app/ledger/service.py",
          position: "inside:app/ledger/service.py::LedgerService",
          code: `def fee(self) -> int:\n    return DEFAULT_FEE`,
        },
      ],
      verify: "tests",
    });
    assert.equal(createRes.status, "ok", `Create failed: ${JSON.stringify(createRes)}`);
    const feeSym = daemon.index.getSymbol("app/ledger/service.py::LedgerService.fee");
    assert.ok(feeSym, "newly created method should be indexed");
    assert.equal(feeSym.column, 4);
  });

  it("performs compiler-grade multi-file Python rename and dynamic sys.settrace coverage indexing", async () => {
    const dir = makePyFixtureRepo();
    tempDirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // 1. Dynamic coverage indexing
    const covRes = await daemon.editor.indexTestCoverage();
    assert.equal(covRes.indexed, true, `Coverage indexing failed: ${JSON.stringify(covRes)}`);
    assert.equal(covRes.test_files_indexed, 2);
    assert.ok(covRes.symbols_covered >= 3, `Expected >=3 covered symbols, got ${covRes.symbols_covered}`);

    const covTests = daemon.editor.coverage.getTestFilesForSymbol(
      "app/ledger/service.py::LedgerService.transfer"
    );
    assert.ok(
      covTests.includes("tests/test_handlers.py"),
      `Expected indirect test_handlers.py in coverage map, got: ${JSON.stringify(covTests)}`
    );

    // 2. Multi-file method rename: LedgerService.transfer -> execute_transfer
    const renRes = await daemon.editor.refactor({
      op: "rename",
      id: "app/ledger/service.py::LedgerService.transfer",
      new_name: "execute_transfer",
    });
    assert.equal(renRes.status, "ok", `Rename failed: ${JSON.stringify(renRes)}`);
    assert.ok(renRes.locations_renamed >= 4, `Expected >=4 renamed locations, got ${renRes.locations_renamed}`);
    assert.ok(renRes.files_changed.includes("app/ledger/service.py"));
    assert.ok(renRes.files_changed.includes("app/api/handlers.py"));
    assert.ok(renRes.files_changed.includes("tests/test_service.py"));

    // Verify full test suite still passes after rename!
    const execSym = daemon.index.getSymbol("app/ledger/service.py::LedgerService.execute_transfer");
    assert.ok(execSym, "renamed symbol should be indexed");
    const testRun = await daemon.host.runTests(
      "tests_all",
      [],
      new Set([execSym.id]),
      daemon.index,
      daemon.editor.coverage
    );
    assert.equal(testRun.passed, true, `Tests failed after rename: ${JSON.stringify(testRun)}`);

    // 3. Top-level class rename: Receipt -> TransferReceipt
    const clsRen = await daemon.editor.refactor({
      op: "rename",
      id: "app/models/types.py::Receipt",
      new_name: "TransferReceipt",
    });
    assert.equal(clsRen.status, "ok", `Class rename failed: ${JSON.stringify(clsRen)}`);
    assert.ok(clsRen.files_changed.includes("app/models/types.py"));
    assert.ok(clsRen.files_changed.includes("app/ledger/service.py"));
    assert.ok(clsRen.files_changed.includes("app/api/handlers.py"));
  });

  it("handles large Python files (1,500+ LOC) with container skeletons, folding, fast patching, and CLI daemon", async () => {
    const dir = makeLargePyFileRepo();
    tempDirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // Container skeletonization on oversized BigEngine class
    const skelSlice = await daemon.slicer.buildSlice({
      seeds: ["engine/big.py::BigEngine", "engine/big.py::Record"],
      budget: 1800,
    });
    assert.ok(
      skelSlice.skeletons && skelSlice.skeletons.some((s) => s.id === "engine/big.py::BigEngine"),
      "Expected BigEngine to be skeletonized"
    );
    const bigSkel = skelSlice.skeletons.find((s) => s.id === "engine/big.py::BigEngine");
    assert.ok(bigSkel.skeleton.startsWith("class BigEngine:"), "Python skeleton should use colon syntax");
    assert.ok(bigSkel.skeleton.includes("# engine/big.py::BigEngine."), "Python skeleton should use # comments");

    // Intra-symbol folding on >100-line giant_dispatch when queried with another seed
    const foldSlice = await daemon.slicer.buildSlice({
      query: "special_reconcile giant_dispatch",
      seeds: ["engine/big.py::BigEngine.giant_dispatch", "engine/big.py::BigEngine.compute_metric_42"],
      budget: 1200,
    });
    const giantItem = foldSlice.editable.find((e) => e.id === "engine/big.py::BigEngine.giant_dispatch");
    assert.ok(giantItem, "giant_dispatch should be in editable slice");
    assert.ok(giantItem.code.includes("special_reconcile"), "folded code should preserve query-matching branch");
    assert.ok(giantItem.code.includes("# ... L"), "giant_dispatch should be folded with # comments");

    // CLI daemon smoke test
    daemon.host.dispose();
    daemons.pop();

    const statusOut = execFileSync(process.execPath, [CLI_PATH, "status", "--root", dir], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(statusOut, /python/i);

    const sliceOut = execFileSync(
      process.execPath,
      [CLI_PATH, "slice", "--root", dir, "--query", "compute_metric_42"],
      { encoding: "utf8", timeout: 15_000 }
    );
    assert.match(sliceOut, /compute_metric_42/);

    execFileSync(process.execPath, [CLI_PATH, "stop", "--root", dir], {
      encoding: "utf8",
      timeout: 15_000,
    });
  });

  it("handles polyglot TS + Go + Python repo seamlessly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-polyglot3-test-"));
    tempDirs.push(dir);

    // TypeScript
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } })
    );
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "web/calc.ts"),
      `export function tsDouble(n: number): number {\n  return n * 2;\n}\n`
    );

    // Go
    fs.mkdirSync(path.join(dir, "svc"), { recursive: true });
    fs.writeFileSync(path.join(dir, "go.mod"), `module example.com/poly\n\ngo 1.22\n`);
    fs.writeFileSync(
      path.join(dir, "svc/math.go"),
      `package svc\n\nfunc GoTriple(n int) int {\n\treturn n * 3\n}\n`
    );

    // Python
    fs.mkdirSync(path.join(dir, "ml"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "ml/score.py"),
      `def py_quadruple(n: int) -> int:\n    return n * 4\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "polyglot");
    assert.deepEqual(daemon.host.languages.sort(), ["go", "python", "typescript"]);

    assert.ok(daemon.index.getSymbol("web/calc.ts::tsDouble"));
    assert.ok(daemon.index.getSymbol("svc/math.go::GoTriple"));
    assert.ok(daemon.index.getSymbol("ml/score.py::py_quadruple"));

    // Edit Python symbol inside polyglot repo
    const pySym = daemon.index.getSymbol("ml/score.py::py_quadruple");
    const editRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: pySym.id,
          sha: pySym.sha,
          target: "return n * 4",
          replacement: "return n * 5",
        },
      ],
      verify: "types",
    });
    assert.equal(editRes.status, "ok");
  });
});
