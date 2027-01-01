import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatCompactSlice, requestDaemon } from "../dist/client.js";
import { getDaemonPaths, LayersDaemon } from "../dist/daemon.js";

function makeHardeningRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-hardening-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(dir, "node_modules")
  );

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "hardening-fixture",
      type: "module",
      scripts: { test: "node --test test/*.test.ts" },
    })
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
      },
      include: ["src/**/*.ts", "test/**/*.ts"],
    })
  );

  // Create >15 lines of imports in service.ts to trigger per-symbol import filtering
  fs.writeFileSync(
    path.join(dir, "src/types.ts"),
    `export interface OrderA { id: string; }
export interface OrderB { id: string; }
export interface OrderC { id: string; }
export interface OrderD { id: string; }
export interface OrderE { id: string; }
export interface OrderF { id: string; }
export interface OrderG { id: string; }
export interface OrderH { id: string; }
export interface OrderI { id: string; }
export interface OrderJ { id: string; }
export interface OrderK { id: string; }
export interface OrderL { id: string; }
export interface OrderM { id: string; }
export interface OrderN { id: string; }
export interface OrderO { id: string; }
`
  );

  fs.writeFileSync(
    path.join(dir, "src/store.ts"),
    `export class OrderStore {
  private items = new Map<string, number>();
  save(id: string, amount: number): void {
    this.items.set(id, amount);
  }
  get(id: string): number {
    return this.items.get(id) ?? 0;
  }
}
`
  );

  fs.writeFileSync(
    path.join(dir, "src/service.ts"),
    `import type {
  OrderA,
  OrderB,
  OrderC,
  OrderD,
  OrderE,
  OrderF,
  OrderG,
  OrderH,
  OrderI,
  OrderJ,
  OrderK,
  OrderL,
  OrderM,
  OrderN,
  OrderO,
} from "./types.ts";
import { OrderStore } from "./store.ts";

export namespace BillingMath {
  export function withTax(amount: number): number {
    return Math.round(amount * 1.1);
  }
}

export class OrderService {
  private tag = "orders";

  constructor(private store: OrderStore) {}

  placeOrder(a: OrderA, amount: number): number {
    const total = BillingMath.withTax(amount);
    this.store.save(a.id, total);
    return total;
  }

  inspectOrder(b: OrderB): number {
    return this.store.get(b.id);
  }
}
`
  );

  // 4-space indented class with a trailing comment containing `}`
  fs.writeFileSync(
    path.join(dir, "src/four-space.ts"),
    `export class FourSpaceBox {
    private value = 1;

    getValue(): number {
        return this.value;
    } // end getValue }
}
`
  );

  return dir;
}

describe("layers hardening & regression suite", () => {
  const dirs = [];
  const daemons = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      const d = daemons.pop();
      await d.stop().catch(() => {});
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not attribute parameter-property accesses (this.store) as callers of Class.constructor", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    const ctorCallers = daemon.index.getReferencedBy("src/service.ts::OrderService.constructor");
    assert.deepEqual(
      ctorCallers,
      [],
      `Expected 0 callers for OrderService.constructor, got ${JSON.stringify(ctorCallers)}`
    );
  });

  it("deduplicates class scope stubs across methods in compact slices and omits self-constructor stub", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // 1. Two methods of OrderService in one slice -> class stub AND shared imports appear only once!
    const slice = await daemon.slicer.buildSlice({
      seeds: [
        "src/service.ts::OrderService.placeOrder",
        "src/service.ts::OrderService.inspectOrder",
      ],
      budget: 2500,
    });
    const compact = formatCompactSlice(slice);
    const classHeaderCount = (compact.match(/export class OrderService \{/g) ?? []).length;
    assert.equal(
      classHeaderCount,
      1,
      `Expected class header stub once in compact slice, got ${classHeaderCount}:\n${compact}`
    );
    const storeImportCount = (compact.match(/import \{ OrderStore \} from "\.\/store\.ts";/g) ?? []).length;
    assert.equal(
      storeImportCount,
      1,
      `Expected shared import statement once in compact slice, got ${storeImportCount}:\n${compact}`
    );

    // 2. include_callers must NOT re-add parent class when its method is already targeted
    const withCallers = await daemon.slicer.buildSlice({
      seeds: ["src/service.ts::OrderService.placeOrder", "src/store.ts::OrderStore"],
      include_callers: true,
      budget: 2500,
    });
    assert.ok(
      !withCallers.editable.some((e) => e.id === "src/service.ts::OrderService"),
      `Parent class OrderService should not be re-added when OrderService.placeOrder is targeted: ${JSON.stringify(withCallers.editable.map((e) => e.id))}`
    );

    // 3. Explicit class seed must NOT be evicted when include_callers is true
    const explicitClassSlice = await daemon.slicer.buildSlice({
      seeds: ["src/service.ts::OrderService"],
      include_callers: true,
      budget: 2500,
    });
    assert.ok(
      explicitClassSlice.editable.some((e) => e.id === "src/service.ts::OrderService"),
      `Explicit class seed OrderService should be preserved: ${JSON.stringify(explicitClassSlice.editable.map((e) => e.id))}`
    );

    // 4. Constructor slice must not duplicate its own signature inside enclosing_scope
    const ctorSlice = await daemon.slicer.buildSlice({
      seeds: ["src/service.ts::OrderService.constructor"],
      budget: 2000,
    });
    const ctorItem = ctorSlice.editable[0];
    assert.ok(ctorItem);
    assert.ok(
      !ctorItem.enclosing_scope?.includes("constructor(private store: OrderStore) { ... }"),
      `Constructor scope should not repeat its own signature: ${ctorItem.enclosing_scope}`
    );
  });

  it("indexes TypeScript namespaces and supports simultaneous non-interfering patch sub-edits", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    const ns = daemon.index.getSymbol("src/service.ts::BillingMath");
    assert.ok(ns, "BillingMath namespace should be indexed");
    assert.equal(ns.kind, "namespace");

    // Simultaneous patch: sub-edit 1 replaces `this.store.save` with text mentioning `BillingMath.withTax`,
    // while sub-edit 2 replaces `BillingMath.withTax`! Sequential patching would fail as ambiguous.
    const placeSym = daemon.index.getSymbol("src/service.ts::OrderService.placeOrder");
    assert.ok(placeSym);
    const patchRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: placeSym.id,
          sha: placeSym.sha,
          edits: [
            {
              target: "this.store.save(a.id, total);",
              replacement: "this.store.save(a.id, BillingMath.withTax(total));",
            },
            {
              target: "const total = BillingMath.withTax(amount);",
              replacement: "const total = amount;",
            },
          ],
        },
      ],
      verify: "types",
    });
    assert.equal(patchRes.status, "ok", `Patch failed: ${JSON.stringify(patchRes)}`);
    const disk = fs.readFileSync(path.join(dir, "src/service.ts"), "utf8");
    assert.ok(disk.includes("const total = amount;"));
    assert.ok(disk.includes("this.store.save(a.id, BillingMath.withTax(total));"));

    // Overlapping patch targets must be rejected cleanly
    const freshSym = daemon.index.getSymbol("src/service.ts::OrderService.placeOrder");
    assert.ok(freshSym);
    const overlapRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: freshSym.id,
          sha: freshSym.sha,
          edits: [
            { target: "const total = amount;", replacement: "const total = amount + 1;" },
            { target: "total = amount", replacement: "total = 0" },
          ],
        },
      ],
      verify: "none",
    });
    assert.equal(overlapRes.status, "aborted");
    assert.ok(overlapRes.error?.includes("Overlapping patch targets"));
  });

  it("handles AST-based create inside: with trailing brace comments and 4-space indentation", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);
    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    const createRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "src/four-space.ts",
          position: "inside:src/four-space.ts::FourSpaceBox",
          code: `doubleValue(): number {\n    return this.value * 2;\n}`,
        },
      ],
      verify: "types",
    });
    assert.equal(createRes.status, "ok", `Create failed: ${JSON.stringify(createRes)}`);
    const text = fs.readFileSync(path.join(dir, "src/four-space.ts"), "utf8");
    assert.ok(text.includes("    doubleValue(): number {"), `Expected 4-space indent:\n${text}`);
    // Verify 2-space class with many 4-space body lines is NOT misclassified as 4-space
    const twoSpaceRes = await daemon.editor.applyEdits({
      edits: [
        {
          op: "create",
          file: "src/service.ts",
          position: "inside:src/service.ts::OrderService",
          code: `getTag(): string {\n  return this.tag;\n}`,
        },
      ],
      verify: "types",
    });
    assert.equal(twoSpaceRes.status, "ok", `2-space create failed: ${JSON.stringify(twoSpaceRes)}`);
    const svcText = fs.readFileSync(path.join(dir, "src/service.ts"), "utf8");
    assert.ok(svcText.includes("\n  getTag(): string {"), `Expected 2-space indent:\n${svcText}`);
  });

  it("persists undo snapshots across daemon restarts (including after auto-imports) and reloads tsconfig changes", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "src/extra-helper.ts"),
      `export function normalizeAmount(n: number): number { return Math.max(0, n); }\n`
    );

    const daemon1 = new LayersDaemon(dir, 0);
    await daemon1.ready();
    const sym = daemon1.index.getSymbol("src/store.ts::OrderStore.get");
    assert.ok(sym);

    const editRes = await daemon1.editor.applyEdits({
      edits: [
        {
          op: "patch",
          id: sym.id,
          sha: sym.sha,
          edits: [{ target: "return this.items.get(id) ?? 0;", replacement: "return normalizeAmount(this.items.get(id) ?? 0);" }],
        },
      ],
      auto_imports: true,
      verify: "types",
    });
    assert.equal(editRes.status, "ok", `Edit with auto-import failed: ${JSON.stringify(editRes)}`);
    assert.ok(editRes.auto_imports_applied.length >= 1, "Expected auto-import to be applied");
    assert.ok(fs.readFileSync(path.join(dir, "src/store.ts"), "utf8").includes("normalizeAmount"));
    await daemon1.stop();

    // Boot a brand-new daemon instance on the same workspace and undo WITHOUT force: true!
    const daemon2 = new LayersDaemon(dir, 0);
    daemons.push(daemon2);
    await daemon2.ready();
    const undoRes = await daemon2.editor.undo({ snapshot_id: editRes.snapshot_id });
    assert.equal(undoRes.status, "ok", `Undo after auto-import + restart failed: ${JSON.stringify(undoRes)}`);
    const restored = fs.readFileSync(path.join(dir, "src/store.ts"), "utf8");
    assert.ok(!restored.includes("normalizeAmount"));
    assert.ok(restored.includes("?? 0;"));

    // Reload tsconfig.json cleanly
    const cfgPath = path.join(dir, "tsconfig.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.compilerOptions.noUnusedLocals = true;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    await daemon2.host.reloadConfig();
    assert.equal(daemon2.host.compilerOptions.noUnusedLocals, true);
  });

  it("skips nested git repos during test discovery & grep, and keeps /slice responsive during slow tests", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);

    // Nested git repo with a failing test and secret grep string
    const nested = path.join(dir, "benchmarks/nested-repo");
    fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(nested, "broken.test.ts"),
      `import { test } from "node:test"; test("should never run", () => { throw new Error("NESTED_FAIL"); });`
    );
    fs.writeFileSync(path.join(nested, "secret.txt"), "NESTED_SENTINEL_TOKEN\n");

    // Slow workspace test (400ms) so we can verify /slice is NOT blocked while /apply verify='tests_all' runs
    fs.writeFileSync(
      path.join(dir, "test/slow.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
import { OrderStore } from "../src/store.ts";

test("slow store check", async () => {
  await new Promise((r) => setTimeout(r, 400));
  const s = new OrderStore();
  s.save("x", 42);
  assert.equal(s.get("x"), 42);
});
`
    );

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.start();
    const { socketPath } = getDaemonPaths(dir);

    // Grep must NOT enter nested git repo
    const grepRes = await daemon.slicer.expand({ mode: "grep", query: "NESTED_SENTINEL_TOKEN" });
    assert.equal(grepRes.matches.length, 0, "Should skip nested git repo in grep");

    // Fire /apply with verify='tests_all' (takes >=400ms) and immediately fire /slice concurrently
    const sym = daemon.index.getSymbol("src/store.ts::OrderStore.save");
    assert.ok(sym);

    const applyPromise = requestDaemon(socketPath, "POST", "/apply", {
      edits: [
        {
          op: "patch",
          id: sym.id,
          sha: sym.sha,
          edits: [{ target: "this.items.set(id, amount);", replacement: "this.items.set(id, amount + 0);" }],
        },
      ],
      verify: "tests_all",
    });

    // Wait 50ms so /apply is inside the 400ms test subprocess, then time /slice
    await new Promise((r) => setTimeout(r, 50));
    const sliceStart = Date.now();
    const sliceRes = await requestDaemon(socketPath, "POST", "/slice", {
      seeds: ["src/store.ts::OrderStore.get"],
    });
    const sliceElapsed = Date.now() - sliceStart;

    const applyRes = await applyPromise;
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.data.status, "ok", `Apply failed: ${JSON.stringify(applyRes.data)}`);
    assert.equal(
      applyRes.data.tests.test_scope,
      "all (1 files)",
      "Nested repo test file must not be discovered"
    );
    assert.equal(sliceRes.status, 200);
    assert.ok(
      sliceElapsed < 250,
      `Expected /slice to stay responsive during slow test run (<250ms), took ${sliceElapsed}ms`
    );
  });

  it("verifies pre-truncation fileFilter, SubwordVectorIndex slot reuse, layers_verify broken callers, and .gitignore", async () => {
    const dir = makeHardeningRepo();
    dirs.push(dir);

    // 1. Add 80 parseItem* functions in src/bulk.ts + 1 parseTarget in src/target.ts
    const bulkLines = [];
    for (let i = 0; i < 80; i++) {
      bulkLines.push(`export function parseItem${i}(x: string): string { return x + "${i}"; }`);
    }
    fs.writeFileSync(path.join(dir, "src/bulk.ts"), bulkLines.join("\n") + "\n");
    fs.writeFileSync(
      path.join(dir, "src/target.ts"),
      `export function parseTarget(x: string): string { return x.trim(); }\n`
    );
    fs.writeFileSync(path.join(dir, ".gitignore"), `generated/\n*.gen.ts\n`);
    fs.mkdirSync(path.join(dir, "generated"), { recursive: true });
    fs.writeFileSync(path.join(dir, "generated/noise.ts"), `export const NOISE_TOKEN = 1;\n`);

    const daemon = new LayersDaemon(dir, 0);
    daemons.push(daemon);
    await daemon.ready();

    // Pre-truncation fileFilter: searching "parse" filtered to target.ts MUST find parseTarget
    const filteredHits = daemon.index.searchHybrid("parse", 10, (f) => f === "src/target.ts");
    assert.ok(
      filteredHits.some((h) => h.id === "src/target.ts::parseTarget"),
      `Expected parseTarget with fileFilter, got ${JSON.stringify(filteredHits)}`
    );

    // .gitignore respected in grepWorkspace
    const grepRes = await daemon.slicer.expand({ mode: "grep", query: "NOISE_TOKEN" });
    assert.equal(grepRes.matches.length, 0, "Ignored generated/ dir must be skipped by grep");

    // layers_verify: mutate src/store.ts on disk directly (native edit_file style) to break OrderService
    const storePath = path.join(dir, "src/store.ts");
    const origStore = fs.readFileSync(storePath, "utf8");
    fs.writeFileSync(
      storePath,
      origStore.replace("save(id: string, amount: number): void", "save(id: string, amount: number, currency: string): void")
    );
    const verifyRes = await daemon.editor.verifyFiles({
      files: ["src/store.ts"],
      verify: "types",
    });
    assert.equal(verifyRes.status, "type_errors", JSON.stringify(verifyRes));
    assert.ok(verifyRes.diagnostics.length >= 1);
    assert.ok(
      verifyRes.auto_expanded_callers.some((c) => c.id === "src/service.ts::OrderService.placeOrder"),
      `Expected broken caller OrderService.placeOrder auto-expanded, got ${JSON.stringify(verifyRes.auto_expanded_callers.map((c) => c.id))}`
    );

    // Restore and verify clean
    fs.writeFileSync(storePath, origStore);
    const cleanVerify = await daemon.editor.verifyFiles({
      files: ["src/store.ts"],
      verify: "types",
    });
    assert.equal(cleanVerify.status, "ok", JSON.stringify(cleanVerify));

    // Verify mode="raw" inferring file from ids + negative tail range
    const rawFromId = await daemon.slicer.expand({
      mode: "raw",
      ids: ["src/store.ts::OrderStore.save"],
      range: [-3, -1],
    });
    assert.equal(rawFromId.file, "src/store.ts");
    assert.equal(rawFromId.range[1], rawFromId.total_lines);

    // Verify mode="grep" auto-includes ±2 verbatim context lines when <= 10 matches
    const ctxGrep = await daemon.slicer.expand({
      mode: "grep",
      query: "this.items.set",
      glob: "src/store.ts",
    });
    assert.equal(ctxGrep.matches.length, 1);
    assert.ok(Array.isArray(ctxGrep.matches[0].before) && ctxGrep.matches[0].before.length >= 1);
    assert.ok(Array.isArray(ctxGrep.matches[0].after) && ctxGrep.matches[0].after.length >= 1);

    // Verify test_files hints in buildSlice
    fs.writeFileSync(
      path.join(dir, "test/store.test.ts"),
      `import { OrderStore } from "../src/store.ts";\nexport function t() { return new OrderStore(); }\n`
    );
    const sliceWithTestHint = await daemon.slicer.buildSlice({
      seeds: ["src/store.ts::OrderStore.save"],
    });
    assert.ok(
      sliceWithTestHint.test_files?.some((tf) => tf.file === "test/store.test.ts" && tf.total_lines >= 2),
      `Expected test_files hint for test/store.test.ts, got ${JSON.stringify(sliceWithTestHint.test_files)}`
    );
  });
});
