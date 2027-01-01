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
      const init = await call("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      });
      assert.equal(init.result.serverInfo.name, "layers-mcp");

      const list = await call("tools/list");
      const names = list.result.tools.map((t) => t.name);
      assert.equal(names.length, 7);
      assert.ok(names.includes("layers_slice"));
      assert.ok(names.includes("layers_verify"));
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

      // Patch via MCP (compact format by default + single-hunk patch shorthand)
      const applyRes = await call("tools/call", {
        name: "layers_apply",
        arguments: {
          edits: [
            {
              op: "patch",
              id: target.id,
              sha: target.sha,
              target: "+ 25",
              replacement: "+ 30",
            },
          ],
          verify: "types",
        },
      });
      const applyText = applyRes.result.content[0].text;
      assert.ok(applyText.startsWith("STATUS: ok | snap="), `expected compact apply output: ${applyText}`);
      const snapMatch = applyText.match(/snap=(snap_\d+)/);
      assert.ok(snapMatch, "snapshot_id present in compact apply output");
      assert.ok(fs.readFileSync(path.join(dir, "src/engine.ts"), "utf8").includes("+ 30"));

      // Undo via MCP (explicit json format still supported)
      const undoRes = await call("tools/call", {
        name: "layers_undo",
        arguments: { snapshot_id: snapMatch[1], format: "json" },
      });
      const undoData = JSON.parse(undoRes.result.content[0].text);
      assert.equal(undoData.status, "ok");
      assert.ok(fs.readFileSync(path.join(dir, "src/engine.ts"), "utf8").includes("+ 25"));

      // Compact outline & symbol-annotated grep via MCP
      const outlineRes = await call("tools/call", {
        name: "layers_expand",
        arguments: { mode: "outline", file: "src/engine.ts" },
      });
      assert.equal(outlineRes.result.isError, false);
      assert.ok(outlineRes.result.content[0].text.includes("src/engine.ts::PaymentEngine.charge"));

      const grepRes = await call("tools/call", {
        name: "layers_expand",
        arguments: { mode: "grep", query: "amountCents" },
      });
      assert.equal(grepRes.result.isError, false);
      assert.ok(
        grepRes.result.content[0].text.includes("[src/engine.ts::PaymentEngine.charge]"),
        `expected symbol-annotated grep: ${grepRes.result.content[0].text}`
      );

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

  it("serves compact 3-tool MCP surface in --wedge and LAYERS_WEDGE=1 modes", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);

    const runWedgeSession = async (args, envExtra = {}) => {
      const child = spawn(process.execPath, [MCP_PATH, "--root", dir, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...envExtra },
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
        const init = await call("initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-wedge", version: "1.0" },
        });
        assert.equal(init.result.serverInfo.name, "layers-mcp");

        const list = await call("tools/list");
        const names = list.result.tools.map((t) => t.name);
        assert.deepEqual(names, ["layers_slice", "layers_expand", "layers_verify"]);

        // layers_slice works in wedge mode
        const sliceRes = await call("tools/call", {
          name: "layers_slice",
          arguments: { query: "PaymentEngine charge" },
        });
        assert.equal(sliceRes.result.isError, false);
        assert.ok(sliceRes.result.content[0].text.includes("PaymentEngine.charge"));

        // layers_verify works in wedge mode
        const verifyRes = await call("tools/call", {
          name: "layers_verify",
          arguments: { files: ["src/engine.ts"], verify: "types" },
        });
        assert.equal(verifyRes.result.isError, false);
        assert.ok(verifyRes.result.content[0].text.includes("STATUS: ok"));

        // Non-wedge tool is rejected
        const blockedTool = await call("tools/call", {
          name: "layers_apply",
          arguments: { edits: [] },
        });
        assert.equal(blockedTool.error?.code, -32602);
        assert.ok(blockedTool.error?.message.includes("Unknown tool"));
      } finally {
        rl.close();
        child.kill();
      }
    };

    await runWedgeSession(["--wedge"]);
    await runWedgeSession([], { LAYERS_WEDGE: "1" });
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

  it("supports paired exact identifier search, PPR, container skeletonization, exclude_ids, and semantic scope filtering", async () => {
    const dir = makeIndirectRepo();
    dirs.push(dir);

    // Create a large (>75 line) class + an interface with a property colliding with a module const
    const fillerMethods = Array.from({ length: 18 }, (_, i) =>
      `  helper${i}(v: number): number {\n    const a = v + ${i};\n    return a * 2;\n  }`
    ).join("\n\n");
    fs.writeFileSync(
      path.join(dir, "src/big.ts"),
      `export const coerce = {\n  string: (x: unknown) => String(x),\n  number: (x: unknown) => Number(x),\n};\n\nexport interface BigConfig {\n  coerce: boolean;\n  limit: number;\n}\n\nexport class BigProcessor {\n  _parse(input: string, cfg: BigConfig): string {\n    return cfg.coerce ? input.trim() : input;\n  }\n\n${fillerMethods}\n}\n`
    );

    // Excluded directory (e.g. deno/) with a duplicate test file should NOT be indexed
    fs.mkdirSync(path.join(dir, "deno"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "deno/dup.test.ts"),
      `const _parse = "noise";\nexport const dupNoise = _parse;\n`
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
        exclude: ["deno"],
      })
    );

    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();
    try {
      // 1. Excluded deno/ test file is not indexed
      assert.equal(daemon.index.getFileSymbols("deno/dup.test.ts").length, 0);

      // 2. Paired container + member query ("BigProcessor _parse BigConfig") finds both exact symbols at top
      const hits = daemon.index.searchHybrid("BigProcessor _parse BigConfig", 6);
      assert.ok(
        hits.slice(0, 3).some((h) => h.id === "src/big.ts::BigProcessor._parse"),
        `expected BigProcessor._parse in top 3: ${JSON.stringify(hits)}`
      );
      assert.ok(
        hits.slice(0, 4).some((h) => h.id === "src/big.ts::BigConfig"),
        `expected BigConfig in top 4: ${JSON.stringify(hits)}`
      );

      // 3. Semantic scope filtering: BigConfig has property `coerce: boolean` but must NOT pull in `export const coerce`
      const cfgSym = daemon.index.getSymbol("src/big.ts::BigConfig");
      assert.ok(cfgSym);
      const cfgScope = await daemon.host.extractEnclosingScope(cfgSym, daemon.index);
      assert.ok(!cfgScope || !cfgScope.includes("export const coerce"), `unexpected const coerce in BigConfig scope: ${cfgScope}`);

      // 4. Oversized container BigProcessor is skeletonized in slice when alongside other seeds
      const slice = await daemon.slicer.buildSlice({
        seeds: ["src/big.ts::BigProcessor", "src/big.ts::BigConfig"],
        budget: 2000,
      });
      assert.ok(
        slice.skeletons?.some((sk) => sk.id === "src/big.ts::BigProcessor"),
        `expected BigProcessor to be skeletonized: ${JSON.stringify({ ed: slice.editable.map((e) => e.id), sk: slice.skeletons?.map((s) => s.id) })}`
      );

      // 5. exclude_ids omits already-seen symbols from follow-up slices
      const followUp = await daemon.slicer.buildSlice({
        query: "BigProcessor _parse BigConfig",
        exclude_ids: ["src/big.ts::BigConfig", "src/big.ts::BigProcessor._parse"],
        budget: 2000,
      });
      assert.ok(!followUp.editable.some((e) => e.id === "src/big.ts::BigConfig"));
      assert.ok(!followUp.editable.some((e) => e.id === "src/big.ts::BigProcessor._parse"));

      // 6. Workspace-wide RepoMap outline returns PageRank-ranked symbols
      const repoOutline = await daemon.slicer.expand({ mode: "outline", limit: 10 });
      assert.equal(repoOutline.scope, "workspace");
      assert.ok(repoOutline.symbols.length > 0);

      // 7. Grep honors `file` parameter as filter and annotates matches with enclosing symbol IDs
      const fileGrep = await daemon.slicer.expand({ mode: "grep", file: "src/big.ts", query: "trim" });
      assert.ok(fileGrep.matches.length >= 1);
      assert.ok(fileGrep.matches.every((m) => m.file === "src/big.ts"));
      assert.ok(fileGrep.matches.some((m) => m.symbol === "src/big.ts::BigProcessor._parse"));
    } finally {
      daemon.host.dispose();
    }
  });

  it("supports file-filtered slicing, smart scope compaction, and whitespace-tolerant patch fallback with hints", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-opt-"));
    dirs.push(dir);

    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
        include: ["src/**/*"],
      })
    );
    fs.writeFileSync(
      path.join(dir, "src/helpers.ts"),
      `export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\nexport const E = 5;\nexport const F = 6;\n`
    );
    fs.writeFileSync(
      path.join(dir, "src/alpha.ts"),
      [
        `import { A, B, C, D, E, F } from "./helpers.js";`,
        `export class BigWidget {`,
        `  private f1 = 1;`,
        `  private f2 = 2;`,
        `  private f3 = 3;`,
        `  private f4 = 4;`,
        `  private f5 = 5;`,
        `  private f6 = 6;`,
        `  compute(x: number): number {`,
        `    const base = x + this.f2 + B;`,
        `    return base * 2;`,
        `  }`,
        `}`,
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(dir, "src/beta.ts"),
      `import { BigWidget } from "./alpha.js";\nexport function runWidget(w: BigWidget): number {\n  return w.compute(10);\n}\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    await daemon.ready();
    try {
      // 1. file filter restricts slice seeds to matching file
      const filtered = await daemon.slicer.buildSlice({ query: "compute", file: "src/alpha.ts" });
      assert.ok(filtered.seeds.length > 0);
      assert.ok(filtered.seeds.every((s) => s.startsWith("src/alpha.ts::")));

      // 2. Smart scope compaction: only referenced import B and referenced field f2 appear
      const compItem = filtered.editable.find((e) => e.id === "src/alpha.ts::BigWidget.compute");
      assert.ok(compItem, "BigWidget.compute in slice");
      assert.ok(compItem.enclosing_scope?.includes("import { B } from \"./helpers.js\";"), `expected compacted import: ${compItem.enclosing_scope}`);
      assert.ok(compItem.enclosing_scope?.includes("private f2 = 2;"), "includes referenced field f2");
      assert.ok(!compItem.enclosing_scope?.includes("private f6 = 6;"), "omits unreferenced field f6 on >5-field class");

      // 3. Whitespace-tolerant patch fallback succeeds when indentation differs uniquely
      const applyRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: compItem.id,
            sha: compItem.sha,
            target: "const base = x + this.f2 + B;\nreturn base * 2;", // missing 4-space indent
            replacement: "const base = x + this.f2 + B;\nreturn base * 3;",
          },
        ],
        verify: "types",
      });
      assert.equal(applyRes.status, "ok", `expected ok: ${JSON.stringify(applyRes)}`);
      assert.ok(fs.readFileSync(path.join(dir, "src/alpha.ts"), "utf8").includes("    return base * 3;"));

      // 4. Reverse-dep edge (beta.ts::runWidget -> alpha.ts::BigWidget.compute) preserved across pure body edit
      const callers = daemon.index.getReferencedBy("src/alpha.ts::BigWidget.compute");
      assert.ok(
        callers.some((c) => c.targetId === "src/beta.ts::runWidget"),
        `expected reverse caller preserved after body edit: ${JSON.stringify(callers)}`
      );

      // 5. Failed patch includes closest-lines hint so LLM avoids extra expand turn
      const updatedSha = applyRes.updated.find((u) => u.id === compItem.id)?.sha;
      const failRes = await daemon.editor.applyEdits({
        edits: [
          {
            op: "patch",
            id: compItem.id,
            sha: updatedSha,
            target: "const base = NON_EXISTENT_VAR;",
            replacement: "const base = 0;",
          },
        ],
      });
      assert.equal(failRes.status, "aborted");
      assert.ok(failRes.error?.includes("Closest lines in"), `expected closest-lines hint: ${failRes.error}`);
      assert.ok(failRes.error?.includes("this.f2"), `expected matching line in hint: ${failRes.error}`);
    } finally {
      await daemon.stop();
    }
  });

  it("gates tools/list on small repos in --auto-gate mode and enables on large repos", async () => {
    const smallDir = makeIndirectRepo();
    dirs.push(smallDir);

    const largeDir = makeIndirectRepo();
    dirs.push(largeDir);
    const bigLines = Array.from({ length: 420 }, (_, i) => `export const BIG_CONST_${i} = ${i};`).join("\n");
    fs.writeFileSync(path.join(largeDir, "src/big.ts"), `${bigLines}\n`);

    const listToolsFor = async (rootDir, extraArgs) => {
      const child = spawn(process.execPath, [MCP_PATH, "--root", rootDir, ...extraArgs], {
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
        await call("initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-gate", version: "1.0" },
        });
        const list = await call("tools/list");
        return list.result.tools;
      } finally {
        rl.close();
        child.kill();
      }
    };

    const smallTools = await listToolsFor(smallDir, ["--wedge", "--auto-gate"]);
    assert.deepEqual(smallTools, [], "small repo should expose 0 tools under --auto-gate");

    const largeTools = await listToolsFor(largeDir, ["--wedge", "--auto-gate"]);
    assert.deepEqual(
      largeTools.map((t) => t.name),
      ["layers_slice", "layers_expand", "layers_verify"]
    );
    const sliceTool = largeTools.find((t) => t.name === "layers_slice");
    assert.ok(sliceTool.description.includes(">=500 LOC"), `expected size guard in description: ${sliceTool.description}`);
  });

  it("uses small-file verbatim fast-path for <=300 LOC targets and standard slice for large files", async () => {
    const { formatCompactSlice } = await import("../dist/client.js");
    const dir = makeIndirectRepo();
    dirs.push(dir);
    const bigBody = Array.from({ length: 340 }, (_, i) => `  const v${i} = x + ${i};`).join("\n");
    fs.writeFileSync(
      path.join(dir, "src/large.ts"),
      `export function computeLarge(x: number): number {\n${bigBody}\n  return x;\n}\n`
    );

    const daemon = new LayersDaemon(dir, 0);
    await daemon.start();
    try {
      const smallSlice = await daemon.slicer.buildSlice({ query: "PaymentEngine charge" });
      assert.ok(smallSlice.verbatim_files && smallSlice.verbatim_files.length >= 1, "small file triggers verbatim_files");
      const smallCompact = formatCompactSlice(smallSlice);
      assert.ok(smallCompact.includes("## FILES (small — full verbatim, no expand/read needed)"), smallCompact);
      assert.ok(smallCompact.includes("PaymentEngine.charge"), smallCompact);

      const largeSlice = await daemon.slicer.buildSlice({ query: "computeLarge", file: "src/large.ts" });
      assert.equal(largeSlice.verbatim_files, undefined, "large file (>300 LOC) skips verbatim_files");
      const largeCompact = formatCompactSlice(largeSlice);
      assert.ok(largeCompact.includes("## EDITABLE"), largeCompact);
    } finally {
      await daemon.stop();
    }
  });
});
