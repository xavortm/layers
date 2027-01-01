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

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally",
  "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

function resolvePythonBin(rootDir: string): string {
  if (process.env.LAYERS_PYTHON) {
    return process.env.LAYERS_PYTHON;
  }
  const isWin = process.platform === "win32";
  const venvCandidates = isWin
    ? [
        path.join(rootDir, ".venv", "Scripts", "python.exe"),
        path.join(rootDir, "venv", "Scripts", "python.exe"),
      ]
    : [
        path.join(rootDir, ".venv", "bin", "python"),
        path.join(rootDir, "venv", "bin", "python"),
      ];
  for (const cand of venvCandidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return isWin ? "python" : "python3";
}

function getLatestRustPySourceMtime(dirs: string[], rootFiles: string[]): number {
  let latest = 0;
  for (const f of rootFiles) {
    try {
      const m = fs.statSync(f).mtimeMs;
      if (m > latest) latest = m;
    } catch {
      // ignore
    }
  }
  const walk = (dir: string) => {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "target" || e.name.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isFile() && (e.name.endsWith(".rs") || e.name === "Cargo.toml")) {
          const m = fs.statSync(full).mtimeMs;
          if (m > latest) latest = m;
        } else if (e.isDirectory()) {
          walk(full);
        }
      }
    } catch {
      // ignore
    }
  };
  for (const d of dirs) walk(d);
  return latest;
}

function atomicCopyFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dst);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Returns path to native Rust `layers-py` binary if built or buildable with cargo,
 * otherwise returns undefined so PythonBackend falls back to `python/layers_py/server.py`.
 */
function ensureRustPyBinary(): string | undefined {
  if (process.env.LAYERS_PY_WORKER === "python") return undefined;
  const ext = process.platform === "win32" ? ".exe" : "";
  const distBin = path.join(__dirname, `layers-py${ext}`);
  const cacheBin = path.join(os.homedir(), ".cache", "layers", `layers-py${ext}`);
  const rustWsDir = path.resolve(__dirname, "../rust");
  const rustPyDir = path.join(rustWsDir, "layers-py");
  const rustCoreDir = path.join(rustWsDir, "layers-core");
  const latestSrcMtime = fs.existsSync(rustPyDir)
    ? getLatestRustPySourceMtime(
        [rustPyDir, rustCoreDir],
        [path.join(rustWsDir, "Cargo.toml"), path.join(rustWsDir, "Cargo.lock")]
      )
    : 0;

  for (const cand of [distBin, cacheBin]) {
    if (fs.existsSync(cand)) {
      const binMtime = fs.statSync(cand).mtimeMs;
      if (latestSrcMtime === 0 || binMtime >= latestSrcMtime) {
        return cand;
      }
    }
  }

  if (!fs.existsSync(rustPyDir)) {
    if (fs.existsSync(distBin)) return distBin;
    return fs.existsSync(cacheBin) ? cacheBin : undefined;
  }

  try {
    execFileSync("cargo", ["build", "--release", "-p", "layers-py"], {
      cwd: rustWsDir,
      stdio: "pipe",
      timeout: 180_000,
    });
    const builtBin = path.join(rustWsDir, "target", "release", `layers-py${ext}`);
    if (fs.existsSync(builtBin)) {
      for (const target of [distBin, cacheBin]) {
        try {
          atomicCopyFile(builtBin, target);
          return target;
        } catch {
          // try next target
        }
      }
      return builtBin;
    }
  } catch {
    // cargo unavailable or failed; fall back to existing distBin or Python worker
  }

  if (fs.existsSync(distBin)) return distBin;
  return fs.existsSync(cacheBin) ? cacheBin : undefined;
}

function getPyWorkerPath(scriptName: string): string {
  const workerPath = path.resolve(__dirname, "../python/layers_py", scriptName);
  if (!fs.existsSync(workerPath)) {
    throw new Error(`layers-py worker script not found at ${workerPath}`);
  }
  return workerPath;
}

function buildPythonEnv(rootDir: string): NodeJS.ProcessEnv {
  const paths = [rootDir];
  const srcDir = path.join(rootDir, "src");
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    paths.unshift(srcDir);
  }
  const existing = process.env.PYTHONPATH;
  if (existing) paths.push(existing);
  return {
    ...process.env,
    PYTHONPATH: paths.join(path.delimiter),
  };
}

export class PythonBackend implements LanguageBackend {
  readonly language = "python";
  readonly languages = ["python"];
  readonly rootDir: string;
  private readonly pythonBin: string;
  private rpc: StdioJsonRpcClient;
  private projectFilesSet?: Set<string>;
  private pytestAvailable?: boolean;

  constructor(rootDir: string) {
    this.rootDir = canonicalRoot(rootDir);
    this.pythonBin = resolvePythonBin(this.rootDir);
    const nativeBin = ensureRustPyBinary();
    if (nativeBin) {
      this.rpc = new StdioJsonRpcClient(nativeBin, [this.rootDir], "layers-py");
    } else {
      const serverScript = getPyWorkerPath("server.py");
      this.rpc = new StdioJsonRpcClient(
        this.pythonBin,
        ["-u", serverScript, this.rootDir],
        "layers-py"
      );
    }
  }

  private hasPytest(): boolean {
    if (this.pytestAvailable !== undefined) return this.pytestAvailable;
    try {
      execFileSync(this.pythonBin, ["-m", "pytest", "--version"], {
        cwd: this.rootDir,
        stdio: "pipe",
        timeout: 5_000,
      });
      this.pytestAvailable = true;
    } catch {
      this.pytestAvailable = false;
    }
    return this.pytestAvailable;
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
    return absPathOrRel.endsWith(".py");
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
    await this.rpc.call("notify_file_changed", {
      absPath: abs,
      newContent: newContent ?? null,
    });
  }

  async reloadConfig(): Promise<void> {
    this.projectFilesSet = undefined;
    this.pytestAvailable = undefined;
    await this.rpc.call("reload_config");
  }

  dispose(): void {
    this.rpc.dispose();
  }

  isSourceFile(relPath: string): boolean {
    return relPath.endsWith(".py");
  }

  isConfigFile(relPath: string): boolean {
    const base = path.posix.basename(relPath);
    return (
      base === "pyproject.toml" ||
      base === "setup.py" ||
      base === "setup.cfg" ||
      base === "requirements.txt" ||
      base === "pyrightconfig.json" ||
      base === "mypy.ini" ||
      base === "pytest.ini"
    );
  }

  isTestFile(relPath: string): boolean {
    const base = path.posix.basename(relPath);
    if (!base.endsWith(".py")) return false;
    return base.startsWith("test_") || base.endsWith("_test.py") || base === "conftest.py";
  }

  discoverTestFiles(): string[] {
    return discoverPyTestFiles(this.rootDir);
  }

  getLineCommentPrefix(_relPath: string): string {
    return "#";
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
    const pyFiles = relFiles.filter((f) => this.isSourceFile(f));
    const out = new Map<string, IndexedSymbol[]>();
    if (pyFiles.length === 0) return out;
    const res = await this.rpc.call<Record<string, IndexedSymbol[]>>("extract_symbols", {
      relFiles: pyFiles,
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
    const pyFiles = relFiles.filter((f) => this.isSourceFile(f));
    if (pyFiles.length === 0) return [];
    const res = await this.rpc.call<{ edges: ExtractedEdge[] }>("extract_edges", {
      relFiles: pyFiles,
    });
    return res.edges ?? [];
  }

  async extractEnclosingScope(
    sym: IndexedSymbol,
    _index: SymbolIndex,
    omitLocalSymbolIds?: Set<string>
  ): Promise<string | undefined> {
    const res = await this.rpc.call<{ scope: string }>("enclosing_scope", {
      symbolId: sym.id,
      omitLocalSymbolIds: omitLocalSymbolIds ? Array.from(omitLocalSymbolIds) : [],
    });
    return res.scope || undefined;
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
    if (sym.kind !== "interface" && sym.kind !== "class") return [];
    const res = await this.rpc.call<{ ids: string[] }>("find_implementations", {
      symbolId: sym.id,
      limit,
    });
    return res.ids ?? [];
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
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PY_KEYWORDS.has(name);
  }

  async planAutoImports(touchedAbs: string[]): Promise<AutoImportPlan> {
    const pyAbs = touchedAbs.filter((f) => this.ownsFile(f));
    if (pyAbs.length === 0) return { applied: [], ambiguous: [], edits: [] };
    const res = await this.rpc.call<{
      applied: string[];
      ambiguous: Array<{ identifier: string; file: string; candidates: string[] }>;
      edits: Array<{ absPath: string; newText: string }>;
    }>("auto_imports", { touchedAbs: pyAbs });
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
    const pyAbs = absFiles.filter((f) => this.ownsFile(f));
    if (pyAbs.length === 0) return { diagnostics: [], truncated: false };
    const res = await this.rpc.call<{
      diagnostics: CompactDiagnostic[];
      truncated: boolean;
    }>("diagnostics", { absFiles: pyAbs });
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
        summary: "No Python test files found (test_*.py / *_test.py)",
        failures: [],
      };
    }

    let targetFiles: string[];
    let scopeLabel: string;

    if (mode === "tests_all") {
      targetFiles = [...allTestFiles].sort();
      scopeLabel = `all (${targetFiles.length} test file${targetFiles.length > 1 ? "s" : ""})`;
    } else {
      const selected = new Set<string>();
      for (const abs of touchedAbs) {
        if (!this.ownsFile(abs)) continue;
        const base = path.basename(abs);
        if (base.startsWith("test_") || base.endsWith("_test.py")) {
          selected.add(path.resolve(abs));
        } else {
          // Match test_<stem>.py or <stem>_test.py anywhere in discovered test files
          const stem = base.replace(/\.py$/, "");
          for (const tf of allTestFiles) {
            const tb = path.basename(tf);
            if (tb === `test_${stem}.py` || tb === `${stem}_test.py`) {
              selected.add(path.resolve(tf));
            }
          }
        }
      }

      for (const id of editedSymbolIds) {
        for (const testId of index.getTestedBy(id)) {
          const tSym = index.getSymbol(testId);
          if (tSym && this.ownsFile(tSym.file)) {
            const absTest = toAbsPath(this.rootDir, tSym.file);
            if (fs.existsSync(absTest) && path.basename(absTest) !== "conftest.py") {
              selected.add(absTest);
            }
          }
        }
        for (const relTest of coverage.getTestFilesForSymbol(id)) {
          if (!this.ownsFile(relTest)) continue;
          try {
            const absTest = toAbsPath(this.rootDir, relTest);
            if (fs.existsSync(absTest) && path.basename(absTest) !== "conftest.py") {
              selected.add(absTest);
            }
          } catch {
            // ignore
          }
        }
      }

      targetFiles = Array.from(selected).sort();
      const covTag = coverage.isIndexed("python") ? ", py-coverage" : "";
      if (targetFiles.length === 0) {
        return {
          test_scope: `targeted (0 files${covTag})`,
          passed: true,
          summary: "No directly linked Python test files; run verify='tests_all' for full suite",
          failures: [],
        };
      }
      scopeLabel = `targeted (${targetFiles.length} file${targetFiles.length > 1 ? "s" : ""}${covTag})`;
    }

    const env = buildPythonEnv(this.rootDir);
    const usePytest = this.hasPytest();

    if (usePytest) {
      const relTargets = targetFiles.map((f) => toPosixRel(this.rootDir, f));
      try {
        const { stdout, stderr } = await execFileAsync(
          this.pythonBin,
          ["-m", "pytest", "-q", "--tb=short", ...relTargets],
          { cwd: this.rootDir, env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 }
        );
        const lines = `${stdout}\n${stderr}`
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        return {
          test_scope: scopeLabel,
          passed: true,
          summary: lines[lines.length - 1] ?? "pytest passed",
          failures: [],
        };
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
        const lines = combined.split("\n").map((l) => l.trimEnd());
        const failures = lines
          .filter((l) => /FAILED|ERROR|AssertionError|Error:|assert |E\s+/.test(l))
          .slice(0, 25);
        const summaryLine =
          [...lines].reverse().find((l) => /failed|error/i.test(l) && l.trim().length > 0)?.trim() ??
          "pytest failed";
        return {
          test_scope: scopeLabel,
          passed: false,
          summary: summaryLine,
          failures: failures.length > 0 ? failures : [e.message ?? "Unknown pytest error"],
        };
      }
    }

    // Fallback: stdlib unittest (works with zero external dependencies)
    const relTargets = targetFiles.map((f) => toPosixRel(this.rootDir, f));
    try {
      const { stdout, stderr } = await execFileAsync(
        this.pythonBin,
        ["-m", "unittest", ...relTargets],
        { cwd: this.rootDir, env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 }
      );
      const lines = `${stdout}\n${stderr}`
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const summary = lines.slice(-2).join(" | ") || "unittest passed";
      return {
        test_scope: scopeLabel,
        passed: true,
        summary,
        failures: [],
      };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
      const lines = combined.split("\n").map((l) => l.trimEnd());
      const failures = lines
        .filter((l) => /FAIL:|ERROR:|AssertionError|Error:|File ".*\.py", line \d+/.test(l))
        .slice(0, 25);
      const summaryLine =
        [...lines].reverse().find((l) => /FAILED|Ran \d+ test/.test(l))?.trim() ??
        "unittest failed";
      return {
        test_scope: scopeLabel,
        passed: false,
        summary: summaryLine,
        failures: failures.length > 0 ? failures : [e.message ?? "Unknown unittest error"],
      };
    }
  }

  async indexTestCoverage(
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult> {
    const start = Date.now();
    const allTestFiles = this.discoverTestFiles();
    const nextMap = new Map<string, Set<string>>();

    if (allTestFiles.length === 0) {
      coverage.mergeCoverage("python", nextMap, true);
      return {
        indexed: true,
        test_files_indexed: 0,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
      };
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

    const covRunner = getPyWorkerPath("cov_runner.py");
    const usePytest = this.hasPytest();
    const env = buildPythonEnv(this.rootDir);
    const concurrency = Math.min(os.cpus().length, 6, allTestFiles.length);
    const queue = [...allTestFiles];

    const runOneTest = async (absTestFile: string) => {
      const relTest = toPosixRel(this.rootDir, absTestFile);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "layers-pycov-"));
      const outPath = path.join(tmpDir, "cov.json");
      const args = [covRunner, this.rootDir, absTestFile, outPath];
      if (usePytest) args.push("--pytest");

      try {
        await execFileAsync(this.pythonBin, args, {
          cwd: this.rootDir,
          env,
          timeout: 45_000,
          maxBuffer: 4 * 1024 * 1024,
        }).catch(() => {});

        if (!fs.existsSync(outPath)) return;
        const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as Record<string, number[]>;
        for (const [relSrc, lines] of Object.entries(parsed)) {
          const fileSyms = symsByFile.get(relSrc);
          if (!fileSyms || !Array.isArray(lines) || lines.length === 0) continue;
          for (const sym of fileSyms) {
            // Check if any executed line falls within [sym.startLine, sym.endLine]
            let hit = false;
            for (const ln of lines) {
              if (ln >= sym.startLine && ln <= sym.endLine) {
                hit = true;
                break;
              }
            }
            if (hit) {
              let set = nextMap.get(sym.id);
              if (!set) {
                set = new Set();
                nextMap.set(sym.id, set);
              }
              set.add(relTest);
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
            if (next) await runOneTest(next);
          }
        })()
      );
    }
    await Promise.all(workers);

    if (nextMap.size === 0) {
      coverage.mergeCoverage("python", nextMap, false);
      return {
        indexed: false,
        test_files_indexed: allTestFiles.length,
        symbols_covered: 0,
        duration_ms: Date.now() - start,
        note: "0 symbols covered under Python trace runner; keeping static test mapping",
      };
    }

    coverage.mergeCoverage("python", nextMap, true);
    return {
      indexed: true,
      test_files_indexed: allTestFiles.length,
      symbols_covered: nextMap.size,
      duration_ms: Date.now() - start,
    };
  }
}

function discoverPyTestFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const e of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (WORKSPACE_IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    const full = path.join(rootDir, e.name);
    if (e.isDirectory()) {
      if (fs.existsSync(path.join(full, ".git"))) continue;
      discoverPyTestFiles(full, out);
    } else if (
      e.isFile() &&
      e.name.endsWith(".py") &&
      (e.name.startsWith("test_") || e.name.endsWith("_test.py"))
    ) {
      out.push(full);
    }
  }
  return out;
}
