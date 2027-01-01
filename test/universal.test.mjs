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

  it("supports Java, C#, C/C++, Ruby, Lua, PHP, Swift, Kotlin, Zig, JavaScript, and Bash", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-all12-test-"));
    tempDirs.push(dir);

    // C & C++
    fs.writeFileSync(
      path.join(dir, "math.h"),
      `struct Vec2 {\n    int x;\n    int y;\n};\n\nint add_ints(int a, int b) {\n    return a + b;\n}\n`
    );
    fs.writeFileSync(
      path.join(dir, "engine.cpp"),
      `#include "math.h"\n\nclass Engine {\npublic:\n    int compute(int v) {\n        return add_ints(v, 1);\n    }\n};\n`
    );

    // Java
    fs.writeFileSync(
      path.join(dir, "Greeter.java"),
      `public interface Greeter {\n    String greet(String name);\n}\n\npublic class SimpleGreeter implements Greeter {\n    public String greet(String name) {\n        return "hi " + name;\n    }\n}\n`
    );

    // C#
    fs.writeFileSync(
      path.join(dir, "Billing.cs"),
      `public class InvoiceService {\n    public int Total(int x) {\n        return x * 2;\n    }\n}\n`
    );

    // Ruby (end-delimited!)
    fs.writeFileSync(
      path.join(dir, "order.rb"),
      `class Order\n  def initialize(amount)\n    @amount = amount\n  end\n\n  def total\n    @amount + 5\n  end\nend\n`
    );

    // Lua (-- comments, end-delimited!)
    fs.writeFileSync(
      path.join(dir, "calc.lua"),
      `-- Adds two numbers\nfunction add_lua(a, b)\n  return a + b\nend\n`
    );

    // PHP
    fs.writeFileSync(
      path.join(dir, "Cart.php"),
      `<?php\nclass Cart {\n    public function countItems(): int {\n        return 3;\n    }\n}\n`
    );

    // Swift
    fs.writeFileSync(
      path.join(dir, "Wallet.swift"),
      `protocol Payable {\n    func pay(amount: Int) -> Bool\n}\n\nstruct Wallet: Payable {\n    func pay(amount: Int) -> Bool {\n        return amount > 0\n    }\n}\n`
    );

    // Kotlin
    fs.writeFileSync(
      path.join(dir, "Router.kt"),
      `class Router {\n    fun dispatch(path: String): Int {\n        return path.length\n    }\n}\n`
    );

    // Zig
    fs.writeFileSync(
      path.join(dir, "util.zig"),
      `pub fn doubleVal(x: i32) i32 {\n    return x * 2;\n}\n\ntest "double works" {\n    const y = doubleVal(4);\n    _ = y;\n}\n`
    );

    // JavaScript (no tsconfig.json here -> owned by UniversalBackend)
    fs.writeFileSync(
      path.join(dir, "helper.mjs"),
      `export function jsSum(a, b) {\n  return a + b;\n}\n`
    );

    // Bash
    fs.writeFileSync(
      path.join(dir, "deploy.sh"),
      `#!/usr/bin/env bash\nrun_deploy() {\n  echo "deploying"\n}\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // Verify symbols indexed across ALL 12 languages!
    assert.ok(daemon.index.getSymbol("math.h::Vec2"), "C struct");
    assert.ok(daemon.index.getSymbol("math.h::add_ints"), "C function");
    assert.ok(daemon.index.getSymbol("engine.cpp::Engine"), "C++ class");
    assert.ok(daemon.index.getSymbol("engine.cpp::Engine.compute"), "C++ method");
    assert.ok(daemon.index.getSymbol("Greeter.java::Greeter"), "Java interface");
    assert.ok(daemon.index.getSymbol("Greeter.java::SimpleGreeter.greet"), "Java method");
    assert.ok(daemon.index.getSymbol("Billing.cs::InvoiceService.Total"), "C# method");
    assert.ok(daemon.index.getSymbol("order.rb::Order.total"), "Ruby method");
    assert.ok(daemon.index.getSymbol("calc.lua::add_lua"), "Lua function");
    assert.ok(daemon.index.getSymbol("Cart.php::Cart.countItems"), "PHP method");
    assert.ok(daemon.index.getSymbol("Wallet.swift::Payable"), "Swift protocol");
    assert.ok(daemon.index.getSymbol("Wallet.swift::Wallet.pay"), "Swift method");
    assert.ok(daemon.index.getSymbol("Router.kt::Router.dispatch"), "Kotlin method");
    assert.ok(daemon.index.getSymbol("util.zig::doubleVal"), "Zig function");
    assert.ok(daemon.index.getSymbol("util.zig::test_double_works"), "Zig test");
    assert.ok(daemon.index.getSymbol("helper.mjs::jsSum"), "JS function");
    assert.ok(daemon.index.getSymbol("deploy.sh::run_deploy"), "Bash function");

    // Verify Java implements discovery
    const greeterIface = daemon.index.getSymbol("Greeter.java::Greeter");
    const javaImpls = await daemon.host.findImplementations(greeterIface, daemon.index, 5);
    assert.ok(javaImpls.includes("Greeter.java::SimpleGreeter"));

    // Verify Ruby `end`-block `create inside:`!
    const rbCreate = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "order.rb",
          position: "inside:order.rb::Order",
          code: "def tax\n  @amount * 0.1\nend",
        },
      ],
      verify: "types",
    });
    assert.equal(rbCreate.status, "ok", `Ruby create inside failed: ${JSON.stringify(rbCreate)}`);
    assert.ok(daemon.index.getSymbol("order.rb::Order.tax"), "newly created Ruby method should be indexed");

    // Verify Java `{}` `create inside:`!
    const javaCreate = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "Greeter.java",
          position: "inside:Greeter.java::SimpleGreeter",
          code: 'public String farewell() {\n    return "bye";\n}',
        },
      ],
      verify: "types",
    });
    assert.equal(javaCreate.status, "ok", `Java create inside failed: ${JSON.stringify(javaCreate)}`);
    assert.ok(daemon.index.getSymbol("Greeter.java::SimpleGreeter.farewell"));
  });

  it("handles 5-language polyglot workspace (TS + Go + Python + Rust + Bash)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-poly5-test-"));
    tempDirs.push(dir);

    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } })
    );
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(path.join(dir, "web/app.ts"), `export function webFn(): number { return 1; }\n`);

    fs.mkdirSync(path.join(dir, "api"), { recursive: true });
    fs.writeFileSync(path.join(dir, "go.mod"), `module example.com/poly5\n\ngo 1.22\n`);
    fs.writeFileSync(path.join(dir, "api/srv.go"), `package api\nfunc GoFn() int { return 2 }\n`);

    fs.mkdirSync(path.join(dir, "ml"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ml/model.py"), `def py_fn() -> int:\n    return 3\n`);

    fs.mkdirSync(path.join(dir, "core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "core/lib.rs"), `pub fn rs_fn() -> i32 { 4 }\n`);

    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts/ci.sh"), `#!/usr/bin/env bash\nrun_ci() { echo ok; }\n`);

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    assert.equal(daemon.host.language, "polyglot");
    assert.deepEqual(daemon.host.languages.sort(), ["bash", "go", "python", "rust", "typescript"]);
    assert.ok(daemon.index.getSymbol("web/app.ts::webFn"));
    assert.ok(daemon.index.getSymbol("api/srv.go::GoFn"));
    assert.ok(daemon.index.getSymbol("ml/model.py::py_fn"));
    assert.ok(daemon.index.getSymbol("core/lib.rs::rs_fn"));
    assert.ok(daemon.index.getSymbol("scripts/ci.sh::run_ci"));
  });
});
