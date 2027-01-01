import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { LayersDaemon } from "../dist/daemon.js";

function makeRustFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-rs-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "Cargo.toml"),
    `[package]
name = "finapp"
version = "0.1.0"
edition = "2021"
`
  );

  fs.writeFileSync(
    path.join(dir, "src/models.rs"),
    `/// Represents a ledger account.
#[derive(Clone, Debug)]
pub struct Account {
    pub id: String,
    pub balance: i64,
}

pub trait Store {
    fn get_account(&self, id: &str) -> Option<Account>;
    fn save_account(&mut self, acc: Account);
}

pub struct MemoryStore {
    pub accounts: Vec<Account>,
}

impl Store for MemoryStore {
    fn get_account(&self, id: &str) -> Option<Account> {
        self.accounts.iter().find(|a| a.id == id).cloned()
    }

    fn save_account(&mut self, acc: Account) {
        if let Some(slot) = self.accounts.iter_mut().find(|a| a.id == acc.id) {
            *slot = acc;
        } else {
            self.accounts.push(acc);
        }
    }
}
`
  );

  fs.writeFileSync(
    path.join(dir, "src/lib.rs"),
    `pub mod models;

use crate::models::{Account, MemoryStore, Store};

pub const DEFAULT_FEE: i64 = 5;

pub fn transfer<S: Store>(store: &mut S, from: &str, to: &str, amount: i64) -> Result<i64, String> {
    if amount <= 0 {
        return Err("invalid amount".to_string());
    }
    let mut src = store.get_account(from).ok_or_else(|| "missing src".to_string())?;
    let mut dst = store.get_account(to).ok_or_else(|| "missing dst".to_string())?;
    if src.balance < amount + DEFAULT_FEE {
        return Err("insufficient".to_string());
    }
    src.balance -= amount + DEFAULT_FEE;
    dst.balance += amount;
    store.save_account(src);
    store.save_account(dst);
    Ok(amount)
}

#[test]
fn test_transfer_ok() {
    let mut store = MemoryStore {
        accounts: vec![
            Account { id: "a1".into(), balance: 1000 },
            Account { id: "a2".into(), balance: 100 },
        ],
    };
    let moved = transfer(&mut store, "a1", "a2", 200).unwrap();
    assert_eq!(moved, 200);
    assert_eq!(store.get_account("a1").unwrap().balance, 795);
}
`
  );

  return dir;
}

describe("layers Universal Rust Tree-sitter support (13 languages)", () => {
  const tempDirs = [];
  const daemons = [];

  afterEach(() => {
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

  it("supports Rust end-to-end: symbols, trait impls, slices, cargo check diagnostics, cargo test, rename, undo", async () => {
    const dir = makeRustFixtureRepo();
    tempDirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "rust");

    const accSym = daemon.index.getSymbol("src/models.rs::Account");
    assert.ok(accSym, "should index Rust struct Account");
    assert.equal(accSym.kind, "struct");
    assert.ok(accSym.code.includes("/// Represents a ledger account."), "should preserve doc comment");
    assert.ok(accSym.code.includes("#[derive(Clone, Debug)]"), "should preserve #[derive] attribute");

    const storeTrait = daemon.index.getSymbol("src/models.rs::Store");
    assert.ok(storeTrait);
    assert.equal(storeTrait.kind, "trait");

    const impls = await daemon.host.findImplementations(storeTrait, daemon.index, 5);
    assert.ok(
      impls.includes("src/models.rs::MemoryStore"),
      `Expected MemoryStore to implement Store, got: ${JSON.stringify(impls)}`
    );

    const testSym = daemon.index.getSymbol("src/lib.rs::test_transfer_ok");
    assert.ok(testSym, "should index #[test] fn");
    assert.equal(testSym.kind, "test");

    // 1. Reject syntax error before touching disk
    const transferSym = daemon.index.getSymbol("src/lib.rs::transfer");
    assert.ok(transferSym);
    const badSyntax = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferSym.id,
          sha: transferSym.sha,
          target: "if amount <= 0 {",
          replacement: "if amount <= 0 {{{",
        },
      ],
    });
    assert.equal(badSyntax.status, "aborted");

    // 2. Real `cargo check --message-format=json` type error detection!
    const typeErrRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: transferSym.id,
          sha: transferSym.sha,
          target: "Ok(amount)",
          replacement: 'Ok("wrong_type")',
        },
      ],
      verify: "types",
    });
    assert.equal(typeErrRes.status, "type_errors", `Expected cargo check type error, got: ${JSON.stringify(typeErrRes)}`);
    assert.ok(
      typeErrRes.diagnostics.some((d) => d.file === "src/lib.rs" && d.code === "E0308"),
      `Expected Rust E0308 diagnostic, got: ${JSON.stringify(typeErrRes.diagnostics)}`
    );

    // Undo restores clean state
    const undoRes = await daemon.editor.undo({ snapshot_id: typeErrRes.snapshot_id });
    assert.equal(undoRes.status, "ok");

    // 3. Tree-sitter-only rename is safely disabled to prevent struct-field/local corruption; `cargo test` passes!
    const renRes = await daemon.editor.refactor({
      op: "rename",
      id: "src/lib.rs::DEFAULT_FEE",
      new_name: "BASE_FEE",
    });
    assert.equal(renRes.status, "error", `Expected Tree-sitter rename to be safely disabled, got: ${JSON.stringify(renRes)}`);
    assert.ok(renRes.error?.includes("disabled"), `Expected disabled error, got: ${renRes.error}`);

    const testRun = await daemon.host.runTests(
      "tests_all",
      [],
      new Set(),
      daemon.index,
      daemon.editor.coverage
    );
    assert.equal(testRun.passed, true, `cargo test failed: ${JSON.stringify(testRun)}`);
  });

  it("handles 3-language Tier-1 polyglot workspace (TS + Go + Rust)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-poly3-test-"));
    tempDirs.push(dir);

    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } })
    );
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(path.join(dir, "web/app.ts"), `export function webFn(): number { return 1; }\n`);

    fs.mkdirSync(path.join(dir, "api"), { recursive: true });
    fs.writeFileSync(path.join(dir, "go.mod"), `module example.com/poly3\n\ngo 1.22\n`);
    fs.writeFileSync(path.join(dir, "api/srv.go"), `package api\nfunc GoFn() int { return 2 }\n`);

    fs.mkdirSync(path.join(dir, "core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "core/lib.rs"), `pub fn rs_fn() -> i32 { 4 }\n`);

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "polyglot");
    assert.deepEqual(daemon.host.languages.sort(), ["go", "rust", "typescript"]);
    assert.ok(daemon.index.getSymbol("web/app.ts::webFn"));
    assert.ok(daemon.index.getSymbol("api/srv.go::GoFn"));
    assert.ok(daemon.index.getSymbol("core/lib.rs::rs_fn"));
  });

  it("promotes small-fan-in Rust printer sinks into editable slice and respects file filter on include_callers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-rs-sinks-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "crates/printer/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "crates/core"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "Cargo.toml"),
      `[package]\nname = "sinkdemo"\nversion = "0.1.0"\nedition = "2021"\n`
    );

    fs.writeFileSync(
      path.join(dir, "crates/printer/src/stats.rs"),
      `#[derive(Clone, Debug, Default)]
pub struct Stats {
    matched_lines: u64,
}
impl Stats {
    pub fn add_matched_lines(&mut self, n: u64) {
        self.matched_lines += n;
    }
    pub fn merge(&mut self, rhs: &Stats) {
        self.matched_lines += rhs.matched_lines;
        let _keep = self.matched_lines;
        let _keep2 = _keep;
    }
}
`
    );

    fs.writeFileSync(
      path.join(dir, "crates/printer/src/standard.rs"),
      `use crate::stats::Stats;
pub struct Standard;
pub struct StandardSink { stats: Stats }
impl StandardSink {
    pub fn matched(&mut self, n: u64) {
        self.stats.add_matched_lines(n);
    }
}
`
    );

    fs.writeFileSync(
      path.join(dir, "crates/printer/src/summary.rs"),
      `use crate::stats::Stats;
pub struct Summary;
pub struct SummarySink { stats: Stats }
impl SummarySink {
    pub fn matched(&mut self, n: u64) {
        self.stats.add_matched_lines(n);
    }
}
`
    );

    fs.writeFileSync(
      path.join(dir, "crates/printer/src/json.rs"),
      `use crate::stats::Stats;
pub struct JSON;
pub struct JSONSink { stats: Stats }
impl JSONSink {
    pub fn matched(&mut self, n: u64) {
        self.stats.add_matched_lines(n);
    }
}
`
    );

    fs.writeFileSync(
      path.join(dir, "crates/core/flags.rs"),
      `#[derive(Debug)]
struct JSON;
#[derive(Debug)]
struct Stats;
pub fn print_stats(s: &mut crate::stats::Stats) {
    s.add_matched_lines(1);
}
`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // 1. Multi-focal query promotes all 3 printer sinks directly into ## EDITABLE
    const multi = await daemon.slicer.buildSlice({
      query: "Stats add_matched_lines Standard Summary JSON",
    });
    const editableIds = multi.editable.map((e) => e.id);
    const idxStats = editableIds.indexOf("crates/printer/src/stats.rs::Stats.add_matched_lines");
    const idxStd = editableIds.indexOf("crates/printer/src/standard.rs::StandardSink.matched");
    const idxSum = editableIds.indexOf("crates/printer/src/summary.rs::SummarySink.matched");
    const idxJson = editableIds.indexOf("crates/printer/src/json.rs::JSONSink.matched");
    const idxMarker = editableIds.indexOf("crates/core/flags.rs::JSON");
    assert.ok(idxStats >= 0, "Stats.add_matched_lines should be in editable");
    assert.ok(idxStd >= 0, "StandardSink.matched should be in editable");
    assert.ok(idxSum >= 0, "SummarySink.matched should be in editable");
    assert.ok(idxJson >= 0, "JSONSink.matched should be in editable");
    assert.ok(
      idxMarker === -1 || (idxMarker > idxStd && idxMarker > idxSum && idxMarker > idxJson),
      `disconnected marker struct should be demoted behind all 3 printer sinks, got order: ${JSON.stringify(editableIds)}`
    );

    // 2. fileFilter + include_callers prioritizes in-filter callers over external crate callers
    const filtered = await daemon.slicer.buildSlice({
      query: "add_matched_lines",
      file: "crates/printer/**",
      include_callers: true,
    });
    const filteredFiles = filtered.editable.map((e) => e.file);
    const idxExt = filteredFiles.indexOf("crates/core/flags.rs");
    for (const printerFile of [
      "crates/printer/src/standard.rs",
      "crates/printer/src/summary.rs",
      "crates/printer/src/json.rs",
    ]) {
      const idxP = filteredFiles.indexOf(printerFile);
      assert.ok(idxP >= 0, `Expected ${printerFile} in editable, got: ${JSON.stringify(filteredFiles)}`);
      assert.ok(
        idxExt === -1 || idxP < idxExt,
        `Expected ${printerFile} ahead of external crate caller, got: ${JSON.stringify(filteredFiles)}`
      );
    }
  });
});
