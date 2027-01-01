import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { LayersDaemon } from "../dist/daemon.js";

const CLI_PATH = path.resolve(import.meta.dirname, "../dist/cli.js");

function makeGoFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-go-test-"));
  fs.mkdirSync(path.join(dir, "internal/models"), { recursive: true });
  fs.mkdirSync(path.join(dir, "internal/ledger"), { recursive: true });
  fs.mkdirSync(path.join(dir, "internal/api"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "go.mod"),
    `module example.com/finapp

go 1.22
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/models/types.go"),
    `package models

type AccountID string

type Status int

const (
\tStatusPending Status = iota
\tStatusCompleted
\tStatusFailed
)

type Account struct {
\tID      AccountID
\tBalance int64
}

type Receipt struct {
\tFrom   AccountID
\tTo     AccountID
\tAmount int64
\tStatus Status
}

type Store interface {
\tGetAccount(id AccountID) (*Account, bool)
\tSaveAccount(acc *Account)
}
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/ledger/store.go"),
    `package ledger

import "example.com/finapp/internal/models"

type MemoryStore struct {
\taccounts map[models.AccountID]*models.Account
}

func NewMemoryStore(initial []*models.Account) *MemoryStore {
\tm := make(map[models.AccountID]*models.Account, len(initial))
\tfor _, a := range initial {
\t\tcp := *a
\t\tm[a.ID] = &cp
\t}
\treturn &MemoryStore{accounts: m}
}

func (s *MemoryStore) GetAccount(id models.AccountID) (*models.Account, bool) {
\ta, ok := s.accounts[id]
\treturn a, ok
}

func (s *MemoryStore) SaveAccount(acc *models.Account) {
\tcp := *acc
\ts.accounts[acc.ID] = &cp
}
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/ledger/service.go"),
    `package ledger

import (
\t"errors"
\t"example.com/finapp/internal/models"
)

const DefaultFee int64 = 5

var (
\tErrInvalidAmount    = errors.New("invalid amount")
\tErrAccountNotFound  = errors.New("account not found")
\tErrInsufficientFund = errors.New("insufficient funds")
)

type LedgerService struct {
\tstore models.Store
}

func NewLedgerService(store models.Store) *LedgerService {
\treturn &LedgerService{store: store}
}

// Transfer moves funds from one account to another, charging DefaultFee.
func (l *LedgerService) Transfer(from, to models.AccountID, amount int64) (models.Receipt, error) {
\tif amount <= 0 {
\t\treturn models.Receipt{}, ErrInvalidAmount
\t}
\tsrc, ok := l.store.GetAccount(from)
\tif !ok {
\t\treturn models.Receipt{}, ErrAccountNotFound
\t}
\tdst, ok := l.store.GetAccount(to)
\tif !ok {
\t\treturn models.Receipt{}, ErrAccountNotFound
\t}
\tif src.Balance < amount+DefaultFee {
\t\treturn models.Receipt{}, ErrInsufficientFund
\t}
\tsrc.Balance -= amount + DefaultFee
\tdst.Balance += amount
\tl.store.SaveAccount(src)
\tl.store.SaveAccount(dst)
\treturn models.Receipt{
\t\tFrom:   from,
\t\tTo:     to,
\t\tAmount: amount,
\t\tStatus: models.StatusCompleted,
\t}, nil
}
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/ledger/service_test.go"),
    `package ledger

import (
\t"testing"
\t"example.com/finapp/internal/models"
)

func TestTransferSuccess(t *testing.T) {
\tstore := NewMemoryStore([]*models.Account{
\t\t{ID: "a1", Balance: 1000},
\t\t{ID: "a2", Balance: 100},
\t})
\tsvc := NewLedgerService(store)
\trec, err := svc.Transfer("a1", "a2", 200)
\tif err != nil {
\t\tt.Fatalf("unexpected error: %v", err)
\t}
\tif rec.Amount != 200 {
\t\tt.Fatalf("expected 200, got %d", rec.Amount)
\t}
\tsrc, _ := store.GetAccount("a1")
\tif src.Balance != 795 {
\t\tt.Fatalf("expected 795, got %d", src.Balance)
\t}
}
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/api/handlers.go"),
    `package api

import (
\t"example.com/finapp/internal/ledger"
\t"example.com/finapp/internal/models"
)

type Handler struct {
\tledger *ledger.LedgerService
}

func NewHandler(l *ledger.LedgerService) *Handler {
\treturn &Handler{ledger: l}
}

func (h *Handler) HandleTransfer(from, to string, amount int64) (models.Receipt, error) {
\treturn h.ledger.Transfer(models.AccountID(from), models.AccountID(to), amount)
}

func (h *Handler) HandleBatchTransfer(from, to string, amount int64) (models.Receipt, error) {
\treturn h.ledger.Transfer(models.AccountID(from), models.AccountID(to), amount)
}
`
  );

  fs.writeFileSync(
    path.join(dir, "internal/api/handlers_test.go"),
    `package api_test

import (
\t"testing"
\t"example.com/finapp/internal/api"
\t"example.com/finapp/internal/ledger"
\t"example.com/finapp/internal/models"
)

func TestHandleTransfer(t *testing.T) {
\tstore := ledger.NewMemoryStore([]*models.Account{
\t\t{ID: "u1", Balance: 500},
\t\t{ID: "u2", Balance: 50},
\t})
\th := api.NewHandler(ledger.NewLedgerService(store))
\trec, err := h.HandleTransfer("u1", "u2", 100)
\tif err != nil {
\t\tt.Fatalf("unexpected err: %v", err)
\t}
\tif rec.Amount != 100 {
\t\tt.Fatalf("expected 100, got %d", rec.Amount)
\t}
}
`
  );

  return dir;
}

function makeLargeGoFileRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-go-large-"));
  fs.mkdirSync(path.join(dir, "engine"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "go.mod"),
    `module example.com/largeengine

go 1.22
`
  );

  const lines = [
    `package engine`,
    ``,
    `import (`,
    `\t"errors"`,
    `\t"fmt"`,
    `)`,
    ``,
    `const BaseRateBps = 25`,
    ``,
    `type Order struct {`,
    `\tID          string`,
    `\tSubtotal    int64`,
    `\tDiscountBps int64`,
    `\tCouponCode  string`,
    `}`,
    ``,
    `type OrderEngine struct {`,
    `\ttaxRateBps int64`,
    `}`,
    ``,
    `func NewOrderEngine(taxRateBps int64) *OrderEngine {`,
    `\treturn &OrderEngine{taxRateBps: taxRateBps}`,
    `}`,
    ``,
  ];

  // Generate 75 realistic methods (~22 lines each => ~1,650+ LOC single file!)
  for (let i = 1; i <= 75; i++) {
    lines.push(
      `// ComputeStage${i} performs deterministic stage ${i} pricing adjustments.`,
      `func (e *OrderEngine) ComputeStage${i}(o *Order) (int64, error) {`,
      `\tif o == nil {`,
      `\t\treturn 0, errors.New("nil order")`,
      `\t}`,
      `\tval := o.Subtotal`,
      `\tif val < 0 {`,
      `\t\treturn 0, fmt.Errorf("negative subtotal in stage %d: %d", ${i}, val)`,
      `\t}`,
      `\tadj := (val * int64(${i % 7})) / 1000`,
      `\tval += adj`,
      `\tif o.DiscountBps > 0 {`,
      `\t\tval -= (val * o.DiscountBps) / 10000`,
      `\t}`,
      `\ttax := (val * e.taxRateBps) / 10000`,
      `\tval += tax`,
      `\tif val < 0 {`,
      `\t\tval = 0`,
      `\t}`,
      `\treturn val, nil`,
      `}`,
      ``
    );
  }

  // Add the target method near the bottom of the 1,650+ LOC file
  lines.push(
    `// CalculateFinalTotal computes the final order total with base rate and coupon discount.`,
    `func (e *OrderEngine) CalculateFinalTotal(o *Order) (int64, error) {`,
    `\tif o == nil || o.Subtotal <= 0 {`,
    `\t\treturn 0, errors.New("invalid order")`,
    `\t}`,
    `\ttotal := o.Subtotal`,
    `\tfee := (total * BaseRateBps) / 10000`,
    `\ttotal += fee`,
    `\tif o.DiscountBps > 0 {`,
    `\t\ttotal -= (total * o.DiscountBps) / 10000`,
    `\t}`,
    `\ttotal += (total * e.taxRateBps) / 10000`,
    `\treturn total, nil`,
    `}`
  );

  fs.writeFileSync(path.join(dir, "engine/engine.go"), lines.join("\n") + "\n");
  fs.writeFileSync(
    path.join(dir, "engine/engine_test.go"),
    `package engine

import "testing"

func TestCalculateFinalTotal(t *testing.T) {
\te := NewOrderEngine(500) // 5% tax
\tgot, err := e.CalculateFinalTotal(&Order{ID: "ord-1", Subtotal: 10000, DiscountBps: 1000})
\tif err != nil {
\t\tt.Fatalf("unexpected err: %v", err)
\t}
\tif got <= 0 {
\t\tt.Fatalf("expected positive total, got %d", got)
\t}
}
`
  );

  return dir;
}

describe("layers Go codebase support", () => {
  const dirs = [];
  const daemons = [];

  afterEach(() => {
    for (const d of daemons.splice(0)) {
      try {
        d.host.dispose();
      } catch {
        // ignore
      }
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-detects Go repos, indexes symbols & cross-package graph, and builds scoped slices", async () => {
    const dir = makeGoFixtureRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "go");

    // Verify symbols: structs, interfaces, enums, functions, methods, tests
    const transferSym = daemon.index.getSymbol("internal/ledger/service.go::LedgerService.Transfer");
    assert.ok(transferSym, "should index receiver method LedgerService.Transfer");
    assert.equal(transferSym.kind, "method");
    assert.equal(transferSym.parentId, "internal/ledger/service.go::LedgerService");
    assert.ok(transferSym.code.includes("// Transfer moves funds"), "should include leading Go doc comment");

    const storeIface = daemon.index.getSymbol("internal/models/types.go::Store");
    assert.ok(storeIface);
    assert.equal(storeIface.kind, "interface");

    const statusEnum = daemon.index.getSymbol("internal/models/types.go::StatusPending");
    assert.ok(statusEnum);
    assert.equal(statusEnum.kind, "enum");

    // Verify cross-package callers + white-box test links
    const callers = daemon.index.getReferencedBy(transferSym.id);
    const callerIds = callers.map((c) => c.targetId);
    assert.ok(callerIds.includes("internal/api/handlers.go::Handler.HandleTransfer"));
    assert.ok(callerIds.includes("internal/api/handlers.go::Handler.HandleBatchTransfer"));
    assert.ok(
      daemon.index.getTestedBy(transferSym.id).includes("internal/ledger/service_test.go::TestTransferSuccess"),
      "white-box test should be linked in testedBy"
    );

    // Verify structural interface -> struct implementation discovery
    const impls = await daemon.host.findImplementations(storeIface, daemon.index, 3);
    assert.ok(
      impls.includes("internal/ledger/store.go::MemoryStore"),
      `expected MemoryStore to implement models.Store, got ${JSON.stringify(impls)}`
    );

    // Build slice and verify enclosing_scope + types + tests + callers
    const slice = await daemon.slicer.buildSlice({
      query: "Transfer moves funds LedgerService",
      budget: 2400,
    });
    assert.ok(slice.editable.some((e) => e.id === transferSym.id));
    const transferItem = slice.editable.find((e) => e.id === transferSym.id);
    assert.ok(transferItem.enclosing_scope?.includes("package ledger"));
    assert.ok(transferItem.enclosing_scope?.includes("type LedgerService struct"));
    assert.ok(transferItem.enclosing_scope?.includes("const DefaultFee"));
    assert.ok(slice.types.length > 0, "should include referenced Go types");
    assert.ok(slice.tests.some((t) => t.id.includes("TestTransferSuccess")));

    // Verify shortest path across packages
    const pathRes = await daemon.slicer.expand({
      mode: "path",
      from: "internal/api/handlers_test.go::TestHandleTransfer",
      to: "internal/ledger/service.go::LedgerService.Transfer",
    });
    assert.equal(pathRes.found, true);
    assert.equal(pathRes.directed, true);
    assert.ok(pathRes.path.length >= 3);
  });

  it("validates Go syntax, applies patches + auto-imports, detects cross-package type errors, and supports undo", async () => {
    const dir = makeGoFixtureRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    const transferSym = daemon.index.getSymbol("internal/ledger/service.go::LedgerService.Transfer");
    assert.ok(transferSym);

    // 1. Reject invalid Go syntax before touching disk
    const badRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferSym.id,
          sha: transferSym.sha,
          edits: [{ target: "if amount <= 0 {", replacement: "if amount <= 0 {{{" }],
        },
      ],
      verify: "types",
    });
    assert.equal(badRes.status, "aborted");
    assert.match(badRes.error ?? "", /Syntax error/);

    // 2. Patch method using `fmt.Errorf` without importing `fmt` -> auto-imports `"fmt"`!
    const autoImpRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferSym.id,
          sha: transferSym.sha,
          edits: [
            {
              target: "return models.Receipt{}, ErrInvalidAmount",
              replacement: `return models.Receipt{}, fmt.Errorf("bad amount %d: %w", amount, ErrInvalidAmount)`,
            },
          ],
        },
      ],
      auto_imports: true,
      verify: "tests",
    });
    assert.equal(autoImpRes.status, "ok", JSON.stringify(autoImpRes));
    assert.ok(
      autoImpRes.auto_imports_applied.some((s) => s.includes('"fmt"')),
      `expected fmt auto-import, got ${JSON.stringify(autoImpRes.auto_imports_applied)}`
    );
    assert.equal(autoImpRes.tests?.passed, true);

    // 3. Break Transfer signature (add extra param) -> type_errors + auto-expanded callers in internal/api!
    const freshSym = daemon.index.getSymbol(transferSym.id);
    const breakRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: freshSym.id,
          sha: freshSym.sha,
          edits: [
            {
              target: "Transfer(from, to models.AccountID, amount int64)",
              replacement: "Transfer(from, to models.AccountID, amount int64, memo string)",
            },
          ],
        },
      ],
      verify: "types",
    });
    assert.equal(breakRes.status, "type_errors", JSON.stringify(breakRes));
    assert.ok(breakRes.diagnostics.length >= 2);
    assert.ok(
      breakRes.auto_expanded_callers.some((c) => c.id === "internal/api/handlers.go::Handler.HandleTransfer"),
      `expected HandleTransfer auto-expanded, got ${JSON.stringify(breakRes.auto_expanded_callers.map((c) => c.id))}`
    );

    // 4. Undo restores cleanly
    const undoRes = await daemon.editor.undo({ snapshot_id: breakRes.snapshot_id });
    assert.equal(undoRes.status, "ok");
    assert.deepEqual(undoRes.restored_files, ["internal/ledger/service.go"]);
  });

  it("performs compiler-grade multi-file Go rename and dynamic go test coverage indexing", async () => {
    const dir = makeGoFixtureRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // 1. Dynamic coverage indexing via `go test -coverprofile`
    const covRes = await daemon.editor.indexTestCoverage();
    assert.equal(covRes.indexed, true, JSON.stringify(covRes));
    assert.ok(covRes.symbols_covered >= 3);
    const coveredBy = daemon.editor.coverage.getTestFilesForSymbol(
      "internal/ledger/service.go::LedgerService.Transfer"
    );
    assert.ok(
      coveredBy.includes("internal/api/handlers_test.go"),
      `expected indirect black-box test internal/api/handlers_test.go in coverage, got ${JSON.stringify(coveredBy)}`
    );

    // 2. Multi-file semantic rename across packages & tests
    const renameRes = await daemon.editor.refactor({
      op: "rename",
      id: "internal/ledger/service.go::LedgerService.Transfer",
      new_name: "ExecuteTransfer",
    });
    assert.equal(renameRes.status, "ok", JSON.stringify(renameRes));
    assert.ok(renameRes.locations_renamed >= 4, `expected >=4 renamed locs, got ${renameRes.locations_renamed}`);
    assert.ok(renameRes.files_changed.includes("internal/ledger/service.go"));
    assert.ok(renameRes.files_changed.includes("internal/ledger/service_test.go"));
    assert.ok(renameRes.files_changed.includes("internal/api/handlers.go"));

    // Verify `go test ./...` passes after rename!
    const execSym = daemon.index.getSymbol("internal/ledger/service.go::LedgerService.ExecuteTransfer");
    assert.ok(execSym, "renamed symbol should be indexed immediately");
    const testRes = await daemon.host.runTests(
      "tests_all",
      [],
      new Set([execSym.id]),
      daemon.index,
      daemon.editor.coverage
    );
    assert.equal(testRes.passed, true, JSON.stringify(testRes));
  });

  it("handles large Go files (1,650+ LOC) with compact slices, fast patching, and CLI daemon", async () => {
    const dir = makeLargeGoFileRepo();
    dirs.push(dir);

    const fileLines = fs.readFileSync(path.join(dir, "engine/engine.go"), "utf8").split("\n").length;
    assert.ok(fileLines >= 1600, `expected >=1600 LOC Go file, got ${fileLines}`);

    const t0 = Date.now();
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();
    const indexMs = Date.now() - t0;

    assert.equal(daemon.host.language, "go");
    assert.ok(daemon.index.getAllSymbols().length >= 78);

    const tSlice = Date.now();
    const slice = await daemon.slicer.buildSlice({
      query: "CalculateFinalTotal coupon discount",
      budget: 1800,
    });
    const sliceMs = Date.now() - tSlice;

    assert.ok(
      slice.editable.some((e) => e.id === "engine/engine.go::OrderEngine.CalculateFinalTotal"),
      "should find CalculateFinalTotal at bottom of 1,650 LOC file"
    );
    assert.ok(slice.estimated_tokens < 1800, "slice stays compact within token budget");
    assert.ok(sliceMs < 500, `expected fast warm slice (<500ms), got ${sliceMs}ms (index: ${indexMs}ms)`);

    // Patch CalculateFinalTotal and verify with `go test`
    const target = daemon.index.getSymbol("engine/engine.go::OrderEngine.CalculateFinalTotal");
    const patchRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: target.id,
          sha: target.sha,
          edits: [
            {
              target: "if o.DiscountBps > 0 {",
              replacement: `if o.CouponCode == "SAVE10" {\n\t\ttotal -= total / 10\n\t}\n\tif o.DiscountBps > 0 {`,
            },
          ],
        },
      ],
      verify: "tests",
    });
    assert.equal(patchRes.status, "ok", JSON.stringify(patchRes));
    assert.equal(patchRes.tests?.passed, true);

    // Also test CLI auto-start (via slice) + status (does not auto-start) + stop on Go repo
    daemon.host.dispose();
    const stoppedStatusRaw = execFileSync(process.execPath, [CLI_PATH, "status", "--root", dir], {
      encoding: "utf8",
    });
    assert.equal(JSON.parse(stoppedStatusRaw).running, false);

    execFileSync(process.execPath, [CLI_PATH, "slice", "--root", dir, "--query", "CalculateFinalTotal"], {
      encoding: "utf8",
    });
    const statusRaw = execFileSync(process.execPath, [CLI_PATH, "status", "--root", dir], {
      encoding: "utf8",
    });
    const status = JSON.parse(statusRaw);
    assert.equal(status.ok, true);
    assert.equal(status.language, "go");
    assert.ok(status.symbols >= 78);

    execFileSync(process.execPath, [CLI_PATH, "stop", "--root", dir], { encoding: "utf8" });
  });

  it("prevents grouped const rename corruption, filters Go build tags, plans tab-indented Go create/import, and handles polyglot TS+Go repos", async () => {
    const dir = makeGoFixtureRepo();
    dirs.push(dir);

    // 1. Add a build-tag-excluded file with duplicate symbol declarations (must NOT break typecheck!)
    fs.writeFileSync(
      path.join(dir, "internal/models/types_windows.go"),
      `//go:build windows\n\npackage models\n\ntype AccountID string\n`
    );

    // 2. Add a TypeScript frontend inside the same repo to verify polyglot WorkspaceRouter!
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "web/client.ts"),
      `export function formatOrderTotal(cents: number): string {\n  return "$" + (cents / 100).toFixed(2);\n}\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "polyglot");
    assert.deepEqual(daemon.host.languages.sort(), ["go", "typescript"]);
    assert.ok(daemon.index.getSymbol("web/client.ts::formatOrderTotal"), "TS symbol indexed in polyglot repo");
    assert.ok(
      daemon.index.getSymbol("internal/ledger/service.go::LedgerService.Transfer"),
      "Go symbol indexed in polyglot repo"
    );

    // 3. Rename StatusPending in grouped `const (...)` block -> MUST NOT corrupt StatusCompleted or StatusFailed!
    const renameRes = await daemon.editor.refactor({
      op: "rename",
      id: "internal/models/types.go::StatusPending",
      new_name: "StatusQueued",
    });
    assert.equal(renameRes.status, "ok", JSON.stringify(renameRes));
    const typesAfter = fs.readFileSync(path.join(dir, "internal/models/types.go"), "utf8");
    assert.ok(typesAfter.includes("StatusQueued Status = iota"));
    assert.ok(typesAfter.includes("StatusCompleted"), "sibling const StatusCompleted preserved");
    assert.ok(typesAfter.includes("StatusFailed"), "sibling const StatusFailed preserved");
    assert.ok(
      fs.readFileSync(path.join(dir, "internal/ledger/service.go"), "utf8").includes("models.StatusCompleted"),
      "cross-package reference to StatusCompleted preserved"
    );

    // 4. Go `create` inside struct uses proper tabs + `op: "import"` merges into import (...) cleanly
    const createFieldRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "internal/models/types.go",
          position: "inside:internal/models/types.go::Account",
          code: "Currency string",
        },
        {
          op: "import",
          file: "internal/ledger/service.go",
          statement: '"strings"',
        },
      ],
      verify: "types",
    });
    // Unused import "strings" triggers GO_TYPE diagnostic -> verify it's cleanly inserted into import (...) and tab-indented
    const modelsText = fs.readFileSync(path.join(dir, "internal/models/types.go"), "utf8");
    assert.ok(modelsText.includes("\tCurrency string\n}"), `expected tab-indented struct field:\n${modelsText}`);
    const svcText = fs.readFileSync(path.join(dir, "internal/ledger/service.go"), "utf8");
    assert.ok(svcText.includes('\t"strings"\n)'), `expected import merged into import (...) block:\n${svcText}`);
    assert.equal(createFieldRes.status, "type_errors"); // unused import caught by go/types!

    // Undo restores cleanly across both files
    const undoRes = await daemon.editor.undo({ snapshot_id: createFieldRes.snapshot_id });
    assert.equal(undoRes.status, "ok");

    // 5. Patch TS file inside the polyglot repo and verify types
    const tsSym = daemon.index.getSymbol("web/client.ts::formatOrderTotal");
    const tsPatch = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: tsSym.id,
          sha: tsSym.sha,
          edits: [{ target: '"$"', replacement: '"USD "' }],
        },
      ],
      verify: "types",
    });
    assert.equal(tsPatch.status, "ok", JSON.stringify(tsPatch));

    // 6. External disk drift during Go rename aborts cleanly via expectedFileHashes
    const svcPath = path.join(dir, "internal/ledger/service.go");
    fs.writeFileSync(svcPath, "// external edit\n" + fs.readFileSync(svcPath, "utf8"));
    const driftRename = await daemon.editor.refactor({
      op: "rename",
      id: "internal/ledger/service.go::LedgerService.Transfer",
      new_name: "MoveFunds",
    });
    assert.equal(driftRename.status, "error");
    assert.match(driftRename.error ?? "", /changed on disk/);
  });

  it("runs go test & go coverage cleanly in nested go.mod polyglot monorepos without cross-contaminating TS tests", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-polyglot-nested-"));
    dirs.push(dir);

    // Nested Go module under services/billing/go.mod (NO root go.mod!)
    fs.mkdirSync(path.join(dir, "services/billing"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "services/billing/go.mod"),
      `module example.com/billing\n\ngo 1.22\n`
    );
    fs.writeFileSync(
      path.join(dir, "services/billing/calc.go"),
      `package billing\n\nfunc TotalWithTax(amount int64) int64 {\n\treturn amount + (amount / 10)\n}\n`
    );
    fs.writeFileSync(
      path.join(dir, "services/billing/calc_test.go"),
      `package billing\n\nimport "testing"\n\nfunc TestTotalWithTax(t *testing.T) {\n\tif got := TotalWithTax(100); got != 110 {\n\t\tt.Fatalf("expected 110, got %d", got)\n\t}\n}\n`
    );

    // TypeScript frontend with node --test
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "polyglot-web", type: "module" })
    );
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowImportingTsExtensions: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["web/**/*.ts"],
      })
    );
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "web/format.ts"),
      `export function formatUSD(n: number): string {\n  return "$" + n;\n}\n`
    );
    fs.writeFileSync(
      path.join(dir, "web/format.test.ts"),
      `// @ts-nocheck\nimport assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatUSD } from "./format.ts";\n\ntest("formats USD", () => {\n  assert.equal(formatUSD(5), "$5");\n});\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "polyglot");

    // Index dynamic coverage across BOTH TS and nested Go module
    const covRes = await daemon.editor.indexTestCoverage();
    assert.equal(covRes.indexed, true, JSON.stringify(covRes));
    assert.ok(
      daemon.editor.coverage
        .getTestFilesForSymbol("services/billing/calc.go::TotalWithTax")
        .includes("services/billing/calc_test.go"),
      "nested Go module coverage mapped cleanly"
    );
    assert.ok(
      daemon.editor.coverage
        .getTestFilesForSymbol("web/format.ts::formatUSD")
        .includes("web/format.test.ts"),
      "TS coverage preserved alongside Go coverage"
    );

    // Batch edit BOTH TS and Go files in one applyEdits with verify='tests' -> neither runner cross-contaminates!
    const goSym = daemon.index.getSymbol("services/billing/calc.go::TotalWithTax");
    const tsSym = daemon.index.getSymbol("web/format.ts::formatUSD");
    const batchRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: goSym.id,
          sha: goSym.sha,
          edits: [{ target: "amount / 10", replacement: "(amount * 10) / 100" }],
        },
        {
          op: "patch",
          id: tsSym.id,
          sha: tsSym.sha,
          edits: [{ target: '"$" + n', replacement: "`$${n}`" }],
        },
      ],
      verify: "tests",
    });
    assert.equal(batchRes.status, "ok", JSON.stringify(batchRes));
    assert.equal(batchRes.tests?.passed, true, JSON.stringify(batchRes.tests));
  });
});
