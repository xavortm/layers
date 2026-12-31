import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, it } from "node:test";
import { LayersDaemon } from "../dist/daemon.js";

const CLI_PATH = path.resolve(import.meta.dirname, "../dist/cli.js");
const MCP_PATH = path.resolve(import.meta.dirname, "../dist/mcp-server.js");

function makeIndirectRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-p3-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(dir, "node_modules")
  );

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "p3-fixture", type: "module", scripts: { test: "node --test test/*.test.ts" } })
  );
  fs.writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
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
    })
  );

  fs.writeFileSync(
    path.join(dir, "src/engine.ts"),
    `export class PaymentEngine {
  charge(amountCents: number): number {
    return amountCents + 25;
  }
}
`
  );

  fs.writeFileSync(
    path.join(dir, "src/router.ts"),
    `import { PaymentEngine } from "./engine.ts";

export function createApp() {
  const engine = new PaymentEngine();
  const routes: Record<string, (n: number) => number> = {
    "/pay": (n) => engine.charge(n),
  };
  return {
    dispatch(route: string, n: number): number {
      return routes[route](n);
    },
  };
}
`
  );

  // Integration test calls router.dispatch("/pay", 100) — ZERO static reference to PaymentEngine.charge!
  fs.writeFileSync(
    path.join(dir, "test/integration.test.ts"),
    `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createApp } from "../src/router.ts";

describe("HTTP integration", () => {
  test("POST /pay charges amount plus fee", () => {
    const app = createApp();
    assert.equal(app.dispatch("/pay", 100), 125);
  });
});
`
  );

  return dir;
}

describe("layers Phase 3 (MCP, V8 coverage, Hybrid RRF)", () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      try {
        execFileSync(process.execPath, [CLI_PATH, "stop", "--root", d], { stdio: "ignore" });
      } catch {}
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("maps indirect integration tests via V8 coverage and catches regressions on targeted verify='tests'", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      // Confirm static testedBy has NO link to PaymentEngine.charge
      assert.deepEqual(daemon.index.getTestedBy("src/engine.ts::PaymentEngine.charge"), []);

      // Run dynamic V8 coverage indexing
      const covRes = await daemon.editor.indexTestCoverage();
      assert.equal(covRes.test_files_indexed, 1);
      assert.ok(covRes.symbols_covered >= 1);
      assert.deepEqual(
        daemon.editor.coverage.getTestFilesForSymbol("src/engine.ts::PaymentEngine.charge"),
        ["test/integration.test.ts"]
      );

      // Break PaymentEngine.charge and verify targeted tests STILL catch the indirect integration test!
      const sym = daemon.index.getSymbol("src/engine.ts::PaymentEngine.charge");
      assert.ok(sym);
      const editRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: sym.id,
            sha: sym.sha,
            edits: [{ target: "return amountCents + 25;", replacement: "return amountCents + 999;" }],
          },
        ],
        verify: "tests",
      });

      assert.equal(editRes.status, "test_failures");
      assert.ok(editRes.tests?.test_scope.includes("v8-coverage"));
      assert.ok(editRes.tests?.test_scope.includes("1/1 files"));
      assert.equal(editRes.tests?.passed, false);
    } finally {
      daemon.host.dispose();
    }
  });

  it("finds morphological variants via hybrid BM25 + subword RRF search", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();

    try {
      // "charging" does not match exact token "charge" in BM25, but subword trigrams + stem catch it!
      const hits = daemon.index.searchHybrid("charging payment", 5);
      assert.ok(
        hits.some((h) => h.id === "src/engine.ts::PaymentEngine.charge"),
        `expected PaymentEngine.charge in hybrid hits: ${JSON.stringify(hits)}`
      );
    } finally {
      daemon.host.dispose();
    }
  });

  it("serves MCP JSON-RPC 2.0 over stdio (initialize, tools/list, layers_slice, layers_apply, layers_undo)", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);

    const child = spawn(process.execPath, [MCP_PATH, "--root", dir], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    let reqId = 0;
    const call = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++reqId;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await call("initialize", { clientInfo: { name: "test", version: "1.0" } });
      assert.equal(init.result.serverInfo.name, "layers-mcp");

      const list = await call("tools/list");
      const names = list.result.tools.map((t) => t.name);
      assert.ok(names.includes("layers_slice"));
      assert.ok(names.includes("layers_apply"));
      assert.ok(names.includes("layers_index_tests"));

      // Slice via MCP
      const sliceRes = await call("tools/call", {
        name: "layers_slice",
        arguments: { query: "PaymentEngine charge", format: "json" },
      });
      assert.equal(sliceRes.result.isError, false);
      const sliceData = JSON.parse(sliceRes.result.content[0].text);
      const target = sliceData.editable.find((e) => e.id === "src/engine.ts::PaymentEngine.charge");
      assert.ok(target, "MCP layers_slice returned PaymentEngine.charge");

      // Patch via MCP
      const applyRes = await call("tools/call", {
        name: "layers_apply",
        arguments: {
          edits: [
            {
              op: "patch",
              id: target.id,
              sha: target.sha,
              edits: [{ target: "+ 25", replacement: "+ 30" }],
            },
          ],
          verify: "types",
        },
      });
      const applyData = JSON.parse(applyRes.result.content[0].text);
      assert.equal(applyData.status, "ok");
      assert.ok(fs.readFileSync(path.join(dir, "src/engine.ts"), "utf8").includes("+ 30"));

      // Undo via MCP
      const undoRes = await call("tools/call", {
        name: "layers_undo",
        arguments: { snapshot_id: applyData.snapshot_id },
      });
      const undoData = JSON.parse(undoRes.result.content[0].text);
      assert.equal(undoData.status, "ok");
      assert.ok(fs.readFileSync(path.join(dir, "src/engine.ts"), "utf8").includes("+ 25"));

      // Sandbox guard: passing an unauthorized root is rejected with -32602
      const blocked = await call("tools/call", {
        name: "layers_expand",
        arguments: { mode: "raw", file: "passwd", root: "/etc" },
      });
      assert.equal(blocked.error?.code, -32602);
      assert.ok(blocked.error?.message.includes("not allowed"));
    } finally {
      rl.close();
      child.kill();
    }
  });

  it("computes PageRank, multi-hop shortest paths, and git co-change hints", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);

    // Create git history where src/engine.ts and fees.json always change together
    fs.writeFileSync(path.join(dir, "fees.json"), `{"fee": 25}\n`);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });

    for (let i = 1; i <= 2; i++) {
      fs.writeFileSync(path.join(dir, "fees.json"), `{"fee": ${25 + i}}\n`);
      fs.appendFileSync(path.join(dir, "src/engine.ts"), `// rev ${i}\n`);
      execFileSync("git", ["add", "fees.json", "src/engine.ts"], { cwd: dir });
      execFileSync("git", ["commit", "-qm", `bump fee ${i}`], { cwd: dir });
    }

    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();
    try {
      await daemon.gitCoupling.build(dir);

      // PageRank computed
      assert.ok(
        daemon.index.getPageRank("src/engine.ts::PaymentEngine.charge") > 0,
        "PageRank > 0 for referenced symbol"
      );

      // Multi-hop path from createApp -> PaymentEngine.charge
      const pathRes = await daemon.slicer.expand({
        mode: "path",
        from: "src/router.ts::createApp",
        to: "src/engine.ts::PaymentEngine.charge",
      });
      assert.equal(pathRes.found, true);
      assert.equal(pathRes.path[0], "src/router.ts::createApp");
      assert.equal(pathRes.path[pathRes.path.length - 1], "src/engine.ts::PaymentEngine.charge");

      // Git co-change surfaces fees.json when slicing src/engine.ts
      const slice = await daemon.slicer.buildSlice({
        seeds: ["src/engine.ts::PaymentEngine.charge"],
        budget: 2200,
      });
      assert.ok(
        slice.co_changed?.some(
          (c) => c.source_file === "src/engine.ts" && c.related.some((r) => r.file === "fees.json")
        ),
        `expected fees.json in co_changed: ${JSON.stringify(slice.co_changed)}`
      );

      // P0 regression #1: symlink escape on non-existent target file is blocked
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "layers-outside-"));
      dirs.push(outside);
      fs.symlinkSync(outside, path.join(dir, "escape-link"));
      await assert.rejects(
        () =>
          daemon.editor.applyEdits({
            edits: [{ op: "create", file: "escape-link/evil.ts", position: "top", code: "export const x = 1;" }],
            verify: "none",
          }),
        /escapes workspace root/
      );

      // P0 regression #2: delete -> undo preserves referencedBy reverse edges incrementally
      const chargeSym = daemon.index.getSymbol("src/engine.ts::PaymentEngine.charge");
      assert.ok(chargeSym);
      assert.ok(daemon.index.getReferencedBy(chargeSym.id).length >= 1, "has caller before delete");
      const delRes = await daemon.editor.applyEdits({
        edits: [{ op: "delete", id: chargeSym.id, sha: chargeSym.sha }],
        verify: "none",
      });
      assert.equal(delRes.status, "ok");
      const undoRes = await daemon.editor.undo({ snapshot_id: delRes.snapshot_id });
      assert.equal(undoRes.status, "ok");
      assert.ok(
        daemon.index.getReferencedBy("src/engine.ts::PaymentEngine.charge").length >= 1,
        "reverse edges restored after delete -> undo"
      );
    } finally {
      daemon.host.dispose();
    }
  });
});
