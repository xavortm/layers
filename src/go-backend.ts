import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AutoImportPlan,
  DiagnosticsResult,
  ExtractedEdge,
  IndexExtractionResult,
  LanguageBackend,
  PlanEditResult,
  RenameEditSpan,
  RenamePlan,
  SyntaxCheckResult,
} from "./backend.js";
import type { CoverageIndexResult, DynamicCoverageMap } from "./coverage.js";
import type { SymbolIndex } from "./indexer.js";
import { StdioJsonRpcClient } from "./rpc-client.js";
import { CompactDiagnostic, IndexedSymbol, TestRunResult } from "./types.js";
import { canonicalRoot, toAbsPath, toPosixRel, WORKSPACE_IGNORED_DIRS } from "./util.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getLatestGoSourceMtime(goSrcDir: string): number {
  let latest = 0;
  try {
    for (const e of fs.readdirSync(goSrcDir, { withFileTypes: true })) {
      if (e.isFile() && (e.name.endsWith(".go") || e.name === "go.mod")) {
        const m = fs.statSync(path.join(goSrcDir, e.name)).mtimeMs;
        if (m > latest) latest = m;
      }
    }
  } catch {
    // ignore
  }
  return latest;
}

function ensureGoBinary(): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  const distBin = path.join(__dirname, `layers-go${ext}`);
  const goSrcDir = path.resolve(__dirname, "../go/layers-go");
  const latestSrcMtime = fs.existsSync(goSrcDir) ? getLatestGoSourceMtime(goSrcDir) : 0;

  // Use dist binary if it exists and is up-to-date with go/layers-go sources
  if (fs.existsSync(distBin)) {
    const binMtime = fs.statSync(distBin).mtimeMs;
    if (latestSrcMtime === 0 || binMtime >= latestSrcMtime) {
      return distBin;
    }
  }

  if (!fs.existsSync(goSrcDir)) {
    if (fs.existsSync(distBin)) return distBin;
    throw new Error(`layers-go source directory not found at ${goSrcDir}`);
  }

  // Try building into distBin first; fall back to writable user cache dir if dist/ is read-only
  const targets = [distBin, path.join(os.homedir(), ".cache", "layers", `layers-go${ext}`)];
  for (const target of targets) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= latestSrcMtime) {
        return target;
      }
      execFileSync("go", ["build", "-o", target, "."], {
        cwd: goSrcDir,
        stdio: "pipe",
        timeout: 60_000,
      });
      return target;
    } catch {
      // try next target
    }
  }

  if (fs.existsSync(distBin)) return distBin;
  throw new Error(`Failed to build layers-go binary from ${goSrcDir}`);
}

export class GoBackend implements LanguageBackend {
  readonly language = "go";
  readonly languages = ["go"];
  readonly rootDir: string;
  private rpc: StdioJsonRpcClient;
  private projectFilesSet?: Set<string>;
  private scopeCache = new Map<string, string | undefined>();
  private implCache = new Map<string, string[]>();

  constructor(rootDir: string) {
    this.rootDir = canonicalRoot(rootDir);
    const binPath = ensureGoBinary();
    this.rpc = new StdioJsonRpcClient(binPath, [this.rootDir], "layers-go");
  }

  async getProjectFiles(): Promise<string[]> {
    if (!this.projectFilesSet) {
      const res = await this.rpc.call<{ files: string[] }>("project_files");
      this.projectFilesSet = new Set((res.files ?? []).map((f) => path.resolve(f)));
    }
    return Array.from(this.projectFilesSet);
  }

  async hasFile(absPath: string): Promise<boolean> {
    if (!this.projectFilesSet) {
      await this.getProjectFiles();
    }
    return this.projectFilesSet!.has(path.resolve(absPath));
  }

  ownsFile(absPathOrRel: string): boolean {
    return absPathOrRel.endsWith(".go");
  }

  getFileText(absPath: string): string | undefined {
    const abs = path.resolve(absPath);
    if (!fs.existsSync(abs)) return undefined;
    try {
      return fs.readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  }

  async notifyFileChanged(absPath: string, newContent?: string): Promise<void> {
    const abs = path.resolve(absPath);
    this.projectFilesSet = undefined;
    this.scopeCache.clear();
    this.implCache.clear();
    await this.rpc.call("notify_file_changed", {
      absPath: abs,
      newContent: newContent ?? null,
    });
  }

  async reloadConfig(): Promise<void> {
    this.projectFilesSet = undefined;
    this.scopeCache.clear();
    this.implCache.clear();
    await this.rpc.call("reload_config");
  }

  dispose(): void {
    this.rpc.dispose();
  }

  isSourceFile(relPath: string): boolean {
    return relPath.endsWith(".go");
  }

  isConfigFile(relPath: string): boolean {
    return (
      relPath === "go.mod" ||
      relPath === "go.sum" ||
      relPath === "go.work" ||
      relPath.endsWith("/go.mod")
    );
  }

  isTestFile(relPath: string): boolean {
    return relPath.endsWith("_test.go");
  }

  discoverTestFiles(): string[] {
    return discoverGoTestFiles(this.rootDir);
  }

  getLineCommentPrefix(_relPath: string): string {
    return "//";
  }

  async extractAll(): Promise<IndexExtractionResult> {
    const res = await this.rpc.call<{
      symbolsByFile: Record<string, IndexedSymbol[]>;
      edges: ExtractedEdge[];
    }>("extract_all");
    const symbolsByFile = new Map<string, IndexedSymbol[]>();
    for (const [rel, syms] of Object.entries(res.symbolsByFile ?? {})) {
      symbolsByFile.set(rel, syms ?? []);
    }
    return { symbolsByFile, edges: res.edges ?? [] };
  }

  async extractSymbolsForFiles(relFiles: string[]): Promise<Map<string, IndexedSymbol[]>> {
    const goFiles = relFiles.filter((f) => this.isSourceFile(f));
    const out = new Map<string, IndexedSymbol[]>();
    if (goFiles.length === 0) return out;
    const res = await this.rpc.call<Record<string, IndexedSymbol[]>>("extract_symbols", {
      relFiles: goFiles,
    });
    for (const [rel, syms] of Object.entries(res ?? {})) {
      out.set(rel, syms ?? []);
    }
    return out;
  }

  async extractEdgesForFiles(
    relFiles: string[],
    _allSymbols: Map<string, IndexedSymbol>
  ): Promise<ExtractedEdge[]> {
    const goFiles = relFiles.filter((f) => this.isSourceFile(f));
    if (goFiles.length === 0) return [];
    const res = await this.rpc.call<{ edges: ExtractedEdge[] }>("extract_edges", {
      relFiles: goFiles,
    });
    return res.edges ?? [];
  }

  async extractEnclosingScope(
    sym: IndexedSymbol,
    _index: SymbolIndex,
    omitLocalSymbolIds?: Set<string>
  ): Promise<string | undefined> {
    const sameFileOmit: string[] = [];
    if (omitLocalSymbolIds && omitLocalSymbolIds.size > 0) {
      const prefix = sym.file + "::";
      for (const id of omitLocalSymbolIds) {
        if (id.startsWith(prefix)) sameFileOmit.push(id);
      }
      sameFileOmit.sort();
    }
    const cacheKey = `${sym.id}\0${sameFileOmit.join(",")}`;
    if (this.scopeCache.has(cacheKey)) {
      return this.scopeCache.get(cacheKey);
    }
    const res = await this.rpc.call<{ scope: string }>("enclosing_scope", {
      symbolId: sym.id,
      omitLocalSymbolIds: sameFileOmit,
    });
    const val = res.scope || undefined;
    this.scopeCache.set(cacheKey, val);
    return val;
  }

  async findAdditionalCallers(
    _sym: IndexedSymbol,
    _index: SymbolIndex
  ): Promise<Array<{ id?: string; file: string; line: number }>> {
    return [];
  }

  async findImplementations(
    sym: IndexedSymbol,
    _index: SymbolIndex,
    limit: number
  ): Promise<string[]> {
    if (sym.kind !== "interface") return [];
    const cacheKey = `${sym.id}\0${limit}`;
    const cached = this.implCache.get(cacheKey);
    if (cached) return cached;
    const res = await this.rpc.call<{ ids: string[] }>("find_implementations", {
      symbolId: sym.id,
      limit,
    });
    const ids = res.ids ?? [];
    this.implCache.set(cacheKey, ids);
    return ids;
  }

  async validateSyntax(absPath: string, content: string): Promise<SyntaxCheckResult> {
    return this.rpc.call<SyntaxCheckResult>("validate_syntax", {
      absPath,
      content,
    });
  }

  postProcessFileContent(_absPath: string, content: string): string {
    return content;
  }

  async planImport(_absPath: string, text: string, statement: string): Promise<PlanEditResult> {
    return this.rpc.call<PlanEditResult>("plan_import", { text, statement });
  }

  async planCreate(
    absPath: string,
    text: string,
    position: string,
    anchorSym: IndexedSymbol | undefined,
    code: string
  ): Promise<PlanEditResult> {
    return this.rpc.call<PlanEditResult>("plan_create", {
      absPath,
      text,
      position,
      hasAnchor: !!anchorSym,
      anchorStart: anchorSym?.start ?? 0,
      anchorEnd: anchorSym?.end ?? 0,
      anchorColumn: anchorSym?.column ?? 0,
      code,
    });
  }

  isValidIdentifier(name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  }

  async planAutoImports(touchedAbs: string[]): Promise<AutoImportPlan> {
    const goAbs = touchedAbs.filter((f) => this.ownsFile(f));
    if (goAbs.length === 0) return { applied: [], ambiguous: [], edits: [] };
    const res = await this.rpc.call<{
      applied: string[];
      ambiguous: Array<{ identifier: string; file: string; candidates: string[] }>;
      edits: Array<{ absPath: string; newText: string }>;
    }>("auto_imports", { touchedAbs: goAbs });
    return {
      applied: res.applied ?? [],
      ambiguous: res.ambiguous ?? [],
      edits: (res.edits ?? []).map((e) => ({
        absPath: path.resolve(e.absPath),
        newText: e.newText,
      })),
    };
  }

  async collectDiagnostics(absFiles: string[], _index: SymbolIndex): Promise<DiagnosticsResult> {
    const goAbs = absFiles.filter((f) => this.ownsFile(f));
    if (goAbs.length === 0) return { diagnostics: [], truncated: false };
    const res = await this.rpc.call<{
      diagnostics: CompactDiagnostic[];
      truncated: boolean;
    }>("diagnostics", { absFiles: goAbs });
    return {
      diagnostics: res.diagnostics ?? [],
      truncated: !!res.truncated,
    };
  }

  async computeRename(sym: IndexedSymbol, newName: string): Promise<RenamePlan> {
    const res = await this.rpc.call<{
      ok: boolean;
      error?: string;
      totalLocations: number;
      editsByFile?: Record<string, RenameEditSpan[]>;
      fileHashes?: Record<string, string>;
    }>("rename", { symbolId: sym.id, newName });

    const editsByFile = new Map<string, RenameEditSpan[]>();
    if (res.editsByFile) {
      for (const [f, spans] of Object.entries(res.editsByFile)) {
        editsByFile.set(path.resolve(f), spans);
      }
    }
    const expectedFileHashes = new Map<string, string>();
    if (res.fileHashes) {
      for (const [f, h] of Object.entries(res.fileHashes)) {
        expectedFileHashes.set(path.resolve(f), h);
      }
    }
    return {
      ok: !!res.ok,
      error: res.error,
      totalLocations: res.totalLocations ?? 0,
      editsByFile,
      expectedFileHashes: expectedFileHashes.size > 0 ? expectedFileHashes : undefined,
    };
  }

  async runTests(
    mode: "tests" | "tests_all",
    touchedAbs: string[],
    editedSymbolIds: Set<string>,
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<TestRunResult> {
    const allTestFiles = this.discoverTestFiles();
    if (allTestFiles.length === 0) {
      return {
        test_scope: "none (0 test files)",
        passed: true,
        summary: "No *_test.go files found",
        failures: [],
      };
    }

    // Group package targets by their owning go.mod root (supports nested go.mod & go.work monorepos)
    const targetsByModRoot = new Map<string, Set<string>>();
    let scopeLabel: string;

    const addPkgForAbs = (abs: string) => {
      const pkgAbsDir = path.dirname(abs);
      const modRoot = findGoModuleRoot(pkgAbsDir, this.rootDir);
      const relToMod = toPosixRel(modRoot, pkgAbsDir);
      const pkgArg = relToMod === "" || relToMod === "." ? "." : `./${relToMod}`;
      let set = targetsByModRoot.get(modRoot);
      if (!set) {
        set = new Set();
        targetsByModRoot.set(modRoot, set);
      }
      set.add(pkgArg);
    };

    if (mode === "tests_all") {
      for (const tf of allTestFiles) {
        const modRoot = findGoModuleRoot(path.dirname(tf), this.rootDir);
        let set = targetsByModRoot.get(modRoot);
        if (!set) {
          set = new Set();
          targetsByModRoot.set(modRoot, set);
        }
        set.add("./...");
      }
      scopeLabel = `all (${allTestFiles.length} test files)`;
    } else {
      for (const abs of touchedAbs) {
        if (!this.ownsFile(abs)) continue;
        if (this.isTestFile(abs)) {
          addPkgForAbs(abs);
        } else {
          const dir = path.dirname(abs);
          if (allTestFiles.some((tf) => path.dirname(tf) === dir)) {
            addPkgForAbs(abs);
          }
        }
      }

      for (const id of editedSymbolIds) {
        for (const testId of index.getTestedBy(id)) {
          const tSym = index.getSymbol(testId);
          if (tSym && this.ownsFile(tSym.file)) {
            addPkgForAbs(toAbsPath(this.rootDir, tSym.file));
          }
        }
        for (const relTest of coverage.getTestFilesForSymbol(id)) {
          if (!this.ownsFile(relTest)) continue;
          try {
            const absTest = toAbsPath(this.rootDir, relTest);
            if (fs.existsSync(absTest)) addPkgForAbs(absTest);
          } catch {
            // ignore
          }
        }
      }

      const totalPkgs = Array.from(targetsByModRoot.values()).reduce((sum, s) => sum + s.size, 0);
      const covTag = coverage.isIndexed("go") ? ", go-coverage" : "";
      if (totalPkgs === 0) {
        return {
          test_scope: `targeted (0 packages${covTag})`,
          passed: true,
          summary: "No directly linked Go test packages; run verify='tests_all' for full suite",
          failures: [],
        };
      }
      scopeLabel = `targeted (${totalPkgs} pkg${totalPkgs > 1 ? "s" : ""}${covTag})`;
    }

    const okLines: string[] = [];
    const failureLines: string[] = [];
    const failSummaries: string[] = [];
    let allPassed = true;

    for (const [modRoot, pkgSet] of targetsByModRoot) {
      const args = ["test", "-count=1", ...Array.from(pkgSet).sort()];
      try {
        const { stdout, stderr } = await execFileAsync("go", args, {
          cwd: modRoot,
          timeout: 90_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        const combined = `${stdout}\n${stderr}`;
        for (const l of combined.split("\n")) {
          const t = l.trim();
          if (t.startsWith("ok") || t.startsWith("PASS") || t.startsWith("?")) {
            okLines.push(t);
          }
        }
      } catch (err: unknown) {
        allPassed = false;
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
        const lines = combined.split("\n").map((l) => l.trimEnd());
        const matched = lines
          .filter((l) => /FAIL|Error:|expected|got |panic:|undefined:|\.go:\d+:/.test(l))
          .slice(0, 25);
        failureLines.push(...(matched.length > 0 ? matched : [e.message ?? "Unknown go test error"]));
        for (const l of lines) {
          const t = l.trim();
          if (t.startsWith("FAIL")) failSummaries.push(t);
        }
      }
    }

    if (allPassed) {
      return {
        test_scope: scopeLabel,
        passed: true,
        summary: okLines.slice(0, 6).join(" | ") || "Passed",
        failures: [],
      };
    }
    return {
      test_scope: scopeLabel,
      passed: false,
      summary: failSummaries.slice(0, 5).join(" | ") || "go test failed",
      failures: failureLines.slice(0, 25),
    };
  }

  async indexTestCoverage(
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult> {
    const start = Date.now();
    const allTestFiles = this.discoverTestFiles();
    const nextMap = new Map<string, Set<string>>();

    if (allTestFiles.length === 0) {
      coverage.mergeCoverage("go", nextMap, true);
      return {
        indexed: true,
        test_files_indexed: 0,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
      };
    }

    const testsByPkgAbsDir = new Map<string, string[]>();
    for (const tf of allTestFiles) {
      const rel = toPosixRel(this.rootDir, tf);
      const absDir = path.dirname(tf);
      const list = testsByPkgAbsDir.get(absDir) ?? [];
      list.push(rel);
      testsByPkgAbsDir.set(absDir, list);
    }

    const symsByFile = new Map<
      string,
      Array<{ id: string; startLine: number; endLine: number; kind: string }>
    >();
    for (const s of index.getAllSymbols()) {
      if (s.kind === "test" || !this.ownsFile(s.file)) continue;
      const arr = symsByFile.get(s.file) ?? [];
      arr.push({ id: s.id, startLine: s.startLine, endLine: s.endLine, kind: s.kind });
      symsByFile.set(s.file, arr);
    }

    const pkgEntries = Array.from(testsByPkgAbsDir.entries());
    const concurrency = Math.min(os.cpus().length, 6, pkgEntries.length);
    const queue = [...pkgEntries];

    const runOnePkg = async (pkgAbsDir: string, relTestFiles: string[]) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-gocov-"));
      const profilePath = path.join(tmpDir, "cover.out");
      const modRoot = findGoModuleRoot(pkgAbsDir, this.rootDir);
      const modulePath = readGoModulePath(modRoot);
      const modRelToWorkspace = toPosixRel(this.rootDir, modRoot);
      const pkgRelToMod = toPosixRel(modRoot, pkgAbsDir);
      const pkgArg = pkgRelToMod === "" || pkgRelToMod === "." ? "." : `./${pkgRelToMod}`;

      try {
        await execFileAsync(
          "go",
          ["test", "-count=1", "-coverpkg=./...", `-coverprofile=${profilePath}`, pkgArg],
          {
            cwd: modRoot,
            timeout: 45_000,
            maxBuffer: 4 * 1024 * 1024,
          }
        ).catch(() => {});

        if (!fs.existsSync(profilePath)) return;
        const lines = fs.readFileSync(profilePath, "utf8").split("\n");
        for (const line of lines) {
          if (!line || line.startsWith("mode:")) continue;
          const m = line.match(/^(.+):(\d+)\.\d+,(\d+)\.\d+\s+\d+\s+(\d+)$/);
          if (!m) continue;
          const count = Number(m[4]);
          if (count <= 0) continue;
          let relSrc = m[1];
          if (modulePath && relSrc.startsWith(modulePath + "/")) {
            relSrc = relSrc.slice(modulePath.length + 1);
          }
          if (modRelToWorkspace && modRelToWorkspace !== ".") {
            relSrc = `${modRelToWorkspace}/${relSrc}`;
          }
          const blockStart = Number(m[2]);
          const blockEnd = Number(m[3]);
          const fileSyms = symsByFile.get(relSrc);
          if (!fileSyms) continue;
          for (const sym of fileSyms) {
            if (blockStart <= sym.endLine && blockEnd >= sym.startLine) {
              let set = nextMap.get(sym.id);
              if (!set) {
                set = new Set();
                nextMap.set(sym.id, set);
              }
              for (const tf of relTestFiles) set.add(tf);
            }
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(
        (async () => {
          while (queue.length > 0) {
            const next = queue.shift();
            if (next) await runOnePkg(next[0], next[1]);
          }
        })()
      );
    }
    await Promise.all(workers);

    if (nextMap.size === 0) {
      coverage.mergeCoverage("go", nextMap, false);
      return {
        indexed: false,
        test_files_indexed: allTestFiles.length,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
        note: "0 symbols covered under go test -coverprofile; keeping static test mapping",
      };
    }

    coverage.mergeCoverage("go", nextMap, true);
    return {
      indexed: true,
      test_files_indexed: allTestFiles.length,
      symbols_covered: nextMap.size,
      duration_ms: Date.now() - start,
    };
  }
}

function findGoModuleRoot(absDir: string, workspaceRoot: string): string {
  let cur = path.resolve(absDir);
  const root = path.resolve(workspaceRoot);
  while (true) {
    if (fs.existsSync(path.join(cur, "go.mod"))) return cur;
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur || !parent.startsWith(root)) break;
    cur = parent;
  }
  return root;
}

function readGoModulePath(modRoot: string): string {
  const goModPath = path.join(modRoot, "go.mod");
  if (!fs.existsSync(goModPath)) return "";
  try {
    const m = fs.readFileSync(goModPath, "utf8").match(/^\s*module\s+(\S+)/m);
    return m ? m[1].replace(/^"|"$/g, "") : "";
  } catch {
    return "";
  }
}

function discoverGoTestFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const e of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (WORKSPACE_IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    const full = path.join(rootDir, e.name);
    if (e.isDirectory()) {
      if (fs.existsSync(path.join(full, ".git"))) continue;
      discoverGoTestFiles(full, out);
    } else if (e.isFile() && e.name.endsWith("_test.go")) {
      out.push(full);
    }
  }
  return out;
}
