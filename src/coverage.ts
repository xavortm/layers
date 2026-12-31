import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { SymbolIndex } from "./indexer.js";
import { canonicalRoot, toPosixRel } from "./util.js";

const execFileAsync = promisify(execFile);

interface V8ScriptCoverage {
  url: string;
  functions: Array<{
    functionName: string;
    ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
  }>;
}

export interface CoverageIndexResult {
  indexed: boolean;
  test_files_indexed: number;
  symbols_covered: number;
  duration_ms: number;
  note?: string;
}

/**
 * Runs workspace test files in parallel with Node's built-in NODE_V8_COVERAGE
 * to build an exact dynamic `symbolId -> Set<relTestFile>` map (catches indirect
 * DI, HTTP routes, and integration tests that static call graphs miss).
 */
export class DynamicCoverageMap {
  private byLang = new Map<string, Map<string, Set<string>>>();
  private indexedLangs = new Set<string>();

  isIndexed(lang?: string): boolean {
    if (lang) return this.indexedLangs.has(lang);
    return this.indexedLangs.size > 0;
  }

  getTestFilesForSymbol(symbolId: string): string[] {
    const out = new Set<string>();
    for (const langMap of this.byLang.values()) {
      const set = langMap.get(symbolId);
      if (set) {
        for (const t of set) out.add(t);
      }
    }
    return Array.from(out);
  }

  invalidateFile(relFile: string): void {
    for (const langMap of this.byLang.values()) {
      for (const [symId, tests] of langMap) {
        if (symId.startsWith(`${relFile}::`)) {
          langMap.delete(symId);
          continue;
        }
        tests.delete(relFile);
        if (tests.size === 0) langMap.delete(symId);
      }
    }
  }

  clear(): void {
    this.byLang.clear();
    this.indexedLangs.clear();
  }

  mergeCoverage(
    lang: string,
    nextMap: Map<string, Set<string>>,
    indexed: boolean
  ): void {
    if (indexed) {
      this.byLang.set(lang, nextMap);
      this.indexedLangs.add(lang);
    } else {
      this.byLang.delete(lang);
      this.indexedLangs.delete(lang);
    }
  }

  async indexWorkspace(
    rootDir: string,
    index: SymbolIndex,
    testAbsFiles: string[],
    concurrency = Math.min(os.cpus().length, 6)
  ): Promise<CoverageIndexResult> {
    const start = Date.now();
    const root = canonicalRoot(rootDir);
    const nextMap = new Map<string, Set<string>>();

    if (testAbsFiles.length === 0) {
      this.mergeCoverage("typescript", nextMap, true);
      return {
        indexed: true,
        test_files_indexed: 0,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
      };
    }

    // Snapshot file symbols + UTF-16 lengths so subprocesses run without holding daemon mutex
    const fileSymbolsSnapshot = new Map<
      string,
      {
        textLen: number;
        syms: Array<{ id: string; name: string; kind: string; start: number; end: number }>;
      }
    >();
    for (const sym of index.getAllSymbols()) {
      let entry = fileSymbolsSnapshot.get(sym.file);
      if (!entry) {
        const abs = path.join(root, sym.file);
        const textLen = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8").length : 0;
        entry = { textLen, syms: [] };
        fileSymbolsSnapshot.set(sym.file, entry);
      }
      entry.syms.push({
        id: sym.id,
        name: sym.name,
        kind: sym.kind,
        start: sym.start,
        end: sym.end,
      });
    }

    const runnerSpec = detectCoverageRunner(root);
    const queue = [...testAbsFiles];
    const workers: Promise<void>[] = [];

    const runOne = async (testAbs: string) => {
      const relTest = toPosixRel(root, testAbs);
      const covDir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-v8cov-"));
      try {
        const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: covDir };
        delete childEnv.NODE_TEST_CONTEXT;
        const { cmd, args } = runnerSpec(relTest);

        await execFileAsync(cmd, args, {
          cwd: root,
          env: childEnv,
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
        }).catch(() => {
          // Even if a test fails, V8 still flushes coverage JSON on exit
        });

        const files = fs.readdirSync(covDir).filter((f) => f.endsWith(".json"));
        for (const f of files) {
          let parsed: { result?: V8ScriptCoverage[] };
          try {
            parsed = JSON.parse(fs.readFileSync(path.join(covDir, f), "utf8"));
          } catch {
            continue;
          }
          for (const script of parsed.result ?? []) {
            if (!script.url?.startsWith("file://")) continue;
            let scriptAbs: string;
            try {
              scriptAbs = canonicalRoot(fileURLToPath(script.url));
            } catch {
              continue;
            }
            if (!scriptAbs.startsWith(root + path.sep)) continue;
            if (scriptAbs.includes(`${path.sep}node_modules${path.sep}`)) continue;
            const relSrc = toPosixRel(root, scriptAbs);
            const snap = fileSymbolsSnapshot.get(relSrc);
            if (!snap || snap.syms.length === 0) continue;

            // Detect whether V8 script offsets align with the original TS source
            // (true under Node native type stripping; false under Vitest/Jest/esbuild transpilation).
            let maxWrapperEnd = 0;
            for (const fn of script.functions ?? []) {
              if (fn.functionName === "") {
                for (const r of fn.ranges ?? []) {
                  if (r.endOffset > maxWrapperEnd) maxWrapperEnd = r.endOffset;
                }
              }
            }
            const isOffsetAligned =
              snap.textLen > 0 && Math.abs(maxWrapperEnd - snap.textLen) <= 16;

            const executedSpans: Array<[number, number]> = [];
            const executedFnNames = new Set<string>();
            for (const fn of script.functions ?? []) {
              const isModuleWrapper = fn.functionName === "";
              let fnExecuted = false;
              for (const r of fn.ranges ?? []) {
                if (r.count <= 0 || r.endOffset <= r.startOffset) continue;
                if (isModuleWrapper && r.startOffset === 0 && r.endOffset >= maxWrapperEnd - 2) {
                  continue;
                }
                if (isOffsetAligned) {
                  executedSpans.push([r.startOffset, r.endOffset]);
                }
                fnExecuted = true;
              }
              if (fnExecuted && fn.functionName) {
                executedFnNames.add(fn.functionName);
              }
            }
            if (executedSpans.length === 0 && executedFnNames.size === 0) continue;

            for (const sym of snap.syms) {
              if (sym.kind === "test") continue;
              const shortName = sym.name.split(".").pop() ?? sym.name;
              const hitByOffset =
                isOffsetAligned &&
                executedSpans.some(
                  ([s, e]) => s < sym.end && e > sym.start && (s >= sym.start || e <= sym.end)
                );
              const hitByName =
                (sym.kind === "function" || sym.kind === "method" || sym.kind === "class") &&
                executedFnNames.has(shortName);
              if (hitByOffset || hitByName) {
                let set = nextMap.get(sym.id);
                if (!set) {
                  set = new Set();
                  nextMap.set(sym.id, set);
                }
                set.add(relTest);
              }
            }
          }
        }
      } finally {
        fs.rmSync(covDir, { recursive: true, force: true });
      }
    };

    const workerCount = Math.max(1, Math.min(concurrency, queue.length));
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (queue.length > 0) {
            const next = queue.shift();
            if (next) await runOne(next);
          }
        })()
      );
    }
    await Promise.all(workers);

    // Only mark indexed=true if coverage actually mapped at least 1 symbol
    // (avoids silently masking tests on Vitest/Jest repos where node --test can't execute)
    if (nextMap.size === 0) {
      this.mergeCoverage("typescript", nextMap, false);
      return {
        indexed: false,
        test_files_indexed: testAbsFiles.length,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
        note: "0 symbols covered under node --test (repo may require Vitest/Jest); keeping static test mapping",
      };
    }

    this.mergeCoverage("typescript", nextMap, true);
    return {
      indexed: true,
      test_files_indexed: testAbsFiles.length,
      symbols_covered: nextMap.size,
      duration_ms: Date.now() - start,
    };
  }
}

function detectCoverageRunner(
  root: string
): (relTest: string) => { cmd: string; args: string[] } {
  let testScript = "";
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: { test?: string };
      };
      testScript = pkg.scripts?.test ?? "";
    } catch {
      // ignore
    }
  }

  const localVitest = path.join(root, "node_modules", ".bin", "vitest");
  const localJest = path.join(root, "node_modules", ".bin", "jest");
  const localTsx = path.join(root, "node_modules", ".bin", "tsx");

  if (testScript.includes("node --test")) {
    return (relTest) => ({ cmd: process.execPath, args: ["--test", relTest] });
  }
  if (testScript.includes("tsx") && fs.existsSync(localTsx)) {
    return (relTest) => ({ cmd: localTsx, args: ["--test", relTest] });
  }
  if (testScript.includes("jest") && fs.existsSync(localJest)) {
    return (relTest) => ({ cmd: localJest, args: [relTest, "--runInBand", "--no-cache", "--no-color"] });
  }
  if (testScript.includes("vitest") && fs.existsSync(localVitest)) {
    return (relTest) => ({
      cmd: localVitest,
      args: ["run", relTest, "--pool=forks", "--no-file-parallelism", "--reporter=dot"],
    });
  }
  if (fs.existsSync(localVitest) && !testScript.includes("jest")) {
    return (relTest) => ({
      cmd: localVitest,
      args: ["run", relTest, "--pool=forks", "--no-file-parallelism", "--reporter=dot"],
    });
  }
  if (fs.existsSync(localJest)) {
    return (relTest) => ({ cmd: localJest, args: [relTest, "--runInBand", "--no-cache", "--no-color"] });
  }
  return (relTest) => ({ cmd: process.execPath, args: ["--test", relTest] });
}
