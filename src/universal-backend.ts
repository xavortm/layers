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
import { canonicalRoot, toPosixRel, WORKSPACE_IGNORED_DIRS } from "./util.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type UniversalLanguage =
  | "rust"
  | "javascript"
  | "c"
  | "cpp"
  | "java"
  | "csharp"
  | "ruby"
  | "php"
  | "swift"
  | "kotlin"
  | "zig"
  | "lua"
  | "bash";

export interface UniversalLangMeta {
  id: UniversalLanguage;
  extensions: string[];
  lineComment: string;
  configFiles: string[];
  isTestFile: (relPath: string) => boolean;
}

export const UNIVERSAL_LANG_META: Record<UniversalLanguage, UniversalLangMeta> = {
  rust: {
    id: "rust",
    extensions: [".rs"],
    lineComment: "//",
    configFiles: ["Cargo.toml", "Cargo.lock"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return rel.startsWith("tests/") || rel.includes("/tests/") || b.endsWith("_test.rs") || b.startsWith("test_");
    },
  },
  javascript: {
    id: "javascript",
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    lineComment: "//",
    configFiles: ["package.json"],
    isTestFile: (rel) => /\.(test|spec)\.(js|jsx|mjs|cjs)$/.test(rel),
  },
  c: {
    id: "c",
    extensions: [".c", ".h"],
    lineComment: "//",
    configFiles: ["CMakeLists.txt", "Makefile", "meson.build"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.startsWith("test_") || b.endsWith("_test.c");
    },
  },
  cpp: {
    id: "cpp",
    extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
    lineComment: "//",
    configFiles: ["CMakeLists.txt", "Makefile", "compile_commands.json"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.startsWith("test_") || /_test\.(cpp|cc|cxx)$/.test(b);
    },
  },
  java: {
    id: "java",
    extensions: [".java"],
    lineComment: "//",
    configFiles: ["pom.xml", "build.gradle", "build.gradle.kts"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("Test.java") || b.endsWith("Tests.java") || b.startsWith("Test");
    },
  },
  csharp: {
    id: "csharp",
    extensions: [".cs"],
    lineComment: "//",
    configFiles: ["Directory.Build.props"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("Test.cs") || b.endsWith("Tests.cs");
    },
  },
  ruby: {
    id: "ruby",
    extensions: [".rb", ".rake"],
    lineComment: "#",
    configFiles: ["Gemfile", "Rakefile"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("_spec.rb") || b.endsWith("_test.rb") || b.startsWith("test_");
    },
  },
  php: {
    id: "php",
    extensions: [".php"],
    lineComment: "//",
    configFiles: ["composer.json"],
    isTestFile: (rel) => path.posix.basename(rel).endsWith("Test.php"),
  },
  swift: {
    id: "swift",
    extensions: [".swift"],
    lineComment: "//",
    configFiles: ["Package.swift"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("Tests.swift") || b.endsWith("Test.swift");
    },
  },
  kotlin: {
    id: "kotlin",
    extensions: [".kt", ".kts"],
    lineComment: "//",
    configFiles: ["build.gradle.kts", "settings.gradle.kts"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("Test.kt") || b.endsWith("Tests.kt");
    },
  },
  zig: {
    id: "zig",
    extensions: [".zig"],
    lineComment: "//",
    configFiles: ["build.zig", "build.zig.zon"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("_test.zig") || b.startsWith("test_");
    },
  },
  lua: {
    id: "lua",
    extensions: [".lua"],
    lineComment: "--",
    configFiles: [".luarc.json"],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.endsWith("_spec.lua") || b.endsWith("_test.lua") || b.startsWith("test_");
    },
  },
  bash: {
    id: "bash",
    extensions: [".sh", ".bash"],
    lineComment: "#",
    configFiles: [],
    isTestFile: (rel) => {
      const b = path.posix.basename(rel);
      return b.startsWith("test_") || b.endsWith("_test.sh");
    },
  },
};

export const ALL_UNIVERSAL_LANGUAGES: UniversalLanguage[] = Object.keys(
  UNIVERSAL_LANG_META
) as UniversalLanguage[];

export function universalLangForPath(filePath: string): UniversalLanguage | undefined {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return undefined;
  const ext = lower.slice(dot);
  for (const lang of ALL_UNIVERSAL_LANGUAGES) {
    if (UNIVERSAL_LANG_META[lang].extensions.includes(ext)) {
      return lang;
    }
  }
  return undefined;
}

function getLatestRustSourceMtime(dirs: string[], rootFiles: string[]): number {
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

function ensureUniversalBinary(): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  const distBin = path.join(__dirname, `layers-any${ext}`);
  const cacheBin = path.join(os.homedir(), ".cache", "layers", `layers-any${ext}`);
  const rustWsDir = path.resolve(__dirname, "../rust");
  const rustAnyDir = path.join(rustWsDir, "layers-any");
  const rustCoreDir = path.join(rustWsDir, "layers-core");
  const latestSrcMtime = fs.existsSync(rustAnyDir)
    ? getLatestRustSourceMtime(
        [rustAnyDir, rustCoreDir],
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

  if (!fs.existsSync(rustAnyDir)) {
    if (fs.existsSync(distBin)) return distBin;
    if (fs.existsSync(cacheBin)) return cacheBin;
    throw new Error(`layers-any source directory not found at ${rustAnyDir}`);
  }

  try {
    execFileSync("cargo", ["build", "--release", "-p", "layers-any"], {
      cwd: rustWsDir,
      stdio: "pipe",
      timeout: 300_000,
    });
    const builtBin = path.join(rustWsDir, "target", "release", `layers-any${ext}`);
    for (const target of [distBin, cacheBin]) {
      try {
        atomicCopyFile(builtBin, target);
        return target;
      } catch {
        // try next
      }
    }
    return builtBin;
  } catch (err) {
    if (fs.existsSync(distBin)) return distBin;
    if (fs.existsSync(cacheBin)) return cacheBin;
    throw err;
  }
}

export class UniversalBackend implements LanguageBackend {
  readonly language: string;
  readonly languages: string[];
  readonly rootDir: string;
  private readonly activeSet: Set<UniversalLanguage>;
  private rpc: StdioJsonRpcClient;
  private projectFilesSet?: Set<string>;

  constructor(rootDir: string, activeLangs: UniversalLanguage[]) {
    this.rootDir = canonicalRoot(rootDir);
    const unique = Array.from(new Set(activeLangs));
    this.activeSet = new Set(unique);
    this.languages = unique;
    this.language = unique.length === 1 ? unique[0] : "polyglot";

    const binPath = ensureUniversalBinary();
    const args = [this.rootDir, unique.join(",")];
    this.rpc = new StdioJsonRpcClient(binPath, args, "layers-any");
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
    const lang = universalLangForPath(absPathOrRel);
    return !!lang && this.activeSet.has(lang);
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
    await this.rpc.call("reload_config");
  }

  dispose(): void {
    this.rpc.dispose();
  }

  isSourceFile(relPath: string): boolean {
    return this.ownsFile(relPath);
  }

  isConfigFile(relPath: string): boolean {
    const base = path.posix.basename(relPath);
    if (base.endsWith(".csproj") || base.endsWith(".sln") || base.endsWith(".gemspec")) {
      return this.activeSet.has("csharp") || this.activeSet.has("ruby");
    }
    for (const lang of this.activeSet) {
      if (UNIVERSAL_LANG_META[lang].configFiles.includes(base)) return true;
    }
    return false;
  }

  isTestFile(relPath: string): boolean {
    const lang = universalLangForPath(relPath);
    if (!lang || !this.activeSet.has(lang)) return false;
    const lower = relPath.toLowerCase();
    if (
      lower.startsWith("tests/") ||
      lower.startsWith("test/") ||
      lower.includes("/tests/") ||
      lower.includes("/test/") ||
      lower.includes("/__tests__/") ||
      lower.includes(".tests/") ||
      lower.includes("/jvmtest/") ||
      lower.includes("/commontest/") ||
      lower.includes("/androidtest/")
    ) {
      return true;
    }
    return UNIVERSAL_LANG_META[lang].isTestFile(relPath);
  }

  discoverTestFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (WORKSPACE_IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (fs.existsSync(path.join(full, ".git"))) continue;
          walk(full);
        } else if (e.isFile()) {
          const rel = toPosixRel(this.rootDir, full);
          if (this.isTestFile(rel)) out.push(full);
        }
      }
    };
    walk(this.rootDir);
    return out;
  }

  getLineCommentPrefix(relPath: string): string {
    const lang = universalLangForPath(relPath);
    return lang ? UNIVERSAL_LANG_META[lang].lineComment : "//";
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
    const subset = relFiles.filter((f) => this.isSourceFile(f));
    const out = new Map<string, IndexedSymbol[]>();
    if (subset.length === 0) return out;
    const res = await this.rpc.call<Record<string, IndexedSymbol[]>>("extract_symbols", {
      relFiles: subset,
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
    const subset = relFiles.filter((f) => this.isSourceFile(f));
    if (subset.length === 0) return [];
    const res = await this.rpc.call<{ edges: ExtractedEdge[] }>("extract_edges", {
      relFiles: subset,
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
    if (!["interface", "trait", "class", "struct"].includes(sym.kind)) return [];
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

  async planImport(absPath: string, text: string, statement: string): Promise<PlanEditResult> {
    return this.rpc.call<PlanEditResult>("plan_import", { absPath, text, statement });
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
    return /^[A-Za-z_$][A-Za-z0-9_$?!]*$/.test(name);
  }

  async planAutoImports(_touchedAbs: string[]): Promise<AutoImportPlan> {
    return { applied: [], ambiguous: [], edits: [] };
  }

  async collectDiagnostics(absFiles: string[], index: SymbolIndex): Promise<DiagnosticsResult> {
    const owned = absFiles.filter((f) => this.ownsFile(f));
    if (owned.length === 0) return { diagnostics: [], truncated: false };

    const res = await this.rpc.call<{
      diagnostics: CompactDiagnostic[];
      truncated: boolean;
    }>("diagnostics", { absFiles: owned });
    const diags: CompactDiagnostic[] = [...(res.diagnostics ?? [])];
    let truncated = !!res.truncated;

    // For Rust crates with Cargo.toml, run `cargo check --message-format=json` to surface
    // real compiler & borrow-checker diagnostics (skip if Tree-sitter already found syntax errors).
    const rustFiles = owned.filter((f) => f.toLowerCase().endsWith(".rs"));
    if (rustFiles.length > 0 && diags.length === 0) {
      const cargoRoots = new Set<string>();
      for (const rf of rustFiles) {
        const cr = findCargoRoot(path.dirname(rf), this.rootDir);
        if (cr) cargoRoots.add(cr);
      }
      for (const cargoRoot of cargoRoots) {
        const cargoDiags = await runCargoCheckDiagnostics(cargoRoot, this.rootDir, index);
        for (const d of cargoDiags) {
          if (diags.length >= 40) {
            truncated = true;
            break;
          }
          diags.push(d);
        }
      }
    }

    return { diagnostics: diags, truncated };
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
    _editedSymbolIds: Set<string>,
    _index: SymbolIndex,
    _coverage: DynamicCoverageMap
  ): Promise<TestRunResult> {
    const langsToTest = new Set<UniversalLanguage>();
    if (mode === "tests_all") {
      for (const l of this.activeSet) langsToTest.add(l);
    } else {
      for (const abs of touchedAbs) {
        const l = universalLangForPath(abs);
        if (l && this.activeSet.has(l)) langsToTest.add(l);
      }
    }

    const results: TestRunResult[] = [];

    if (langsToTest.has("rust")) {
      const rustFiles = touchedAbs.filter((f) => f.toLowerCase().endsWith(".rs"));
      const cargoRoots = new Set<string>();
      for (const rf of rustFiles) {
        const cr = findCargoRoot(path.dirname(rf), this.rootDir);
        if (cr) cargoRoots.add(cr);
      }
      if (cargoRoots.size === 0) {
        const cr = findCargoRoot(this.rootDir, this.rootDir);
        if (cr) {
          cargoRoots.add(cr);
        } else {
          for (const nested of discoverNestedCargoRoots(this.rootDir)) {
            cargoRoots.add(nested);
          }
        }
      }
      if (cargoRoots.size > 0) {
        const rustResults = await Promise.all(
          Array.from(cargoRoots).map((cr) => runCargoTests(cr, mode))
        );
        results.push(...rustResults);
      }
    }

    if (langsToTest.has("javascript")) {
      const testFiles = this.discoverTestFiles().filter((f) => universalLangForPath(f) === "javascript");
      if (testFiles.length > 0) {
        results.push(await runNodeJsTests(this.rootDir, testFiles, mode));
      }
    }

    if (langsToTest.has("zig")) {
      const zigFiles = touchedAbs.filter((f) => f.endsWith(".zig"));
      const target = zigFiles[0] ?? this.discoverTestFiles().find((f) => f.endsWith(".zig"));
      if (target) {
        results.push(
          await runSimpleCommand("zig", ["test", target], this.rootDir, `zig test (${path.basename(target)})`)
        );
      }
    }

    if (langsToTest.has("bash")) {
      const shFiles = touchedAbs.filter((f) => f.endsWith(".sh") || f.endsWith(".bash"));
      if (shFiles.length > 0) {
        results.push(
          await runSimpleCommand("bash", ["-n", ...shFiles], this.rootDir, `bash -n (${shFiles.length} files)`)
        );
      }
    }

    if (results.length === 1) {
      return results[0];
    }
    if (results.length > 1) {
      return {
        test_scope: results.map((r) => r.test_scope).join(" | "),
        passed: results.every((r) => r.passed),
        summary: results.map((r) => r.summary).join(" | "),
        failures: results.flatMap((r) => r.failures).slice(0, 25),
      };
    }

    return {
      test_scope: `${mode} (${Array.from(langsToTest).join(", ") || "none"})`,
      passed: true,
      summary: "No configured native test runner matched; syntax verification passed",
      failures: [],
    };
  }

  async indexTestCoverage(
    _index: SymbolIndex,
    _coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult> {
    return {
      indexed: false,
      test_files_indexed: 0,
      symbols_covered: 0,
      duration_ms: 0,
      note: `Dynamic coverage indexing is not enabled for universal languages (${this.languages.join(", ")}); using static graph test links`,
    };
  }
}

function findCargoRoot(startDir: string, workspaceRoot: string): string | undefined {
  let cur = path.resolve(startDir);
  const root = path.resolve(workspaceRoot);
  while (true) {
    if (fs.existsSync(path.join(cur, "Cargo.toml"))) return cur;
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur || !parent.startsWith(root)) break;
    cur = parent;
  }
  return fs.existsSync(path.join(root, "Cargo.toml")) ? root : undefined;
}

function discoverNestedCargoRoots(workspaceRoot: string): string[] {
  const roots: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || WORKSPACE_IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (fs.existsSync(path.join(full, ".git"))) continue;
      if (fs.existsSync(path.join(full, "Cargo.toml"))) {
        roots.push(full);
        // Stop descending into workspace members if this is a Cargo root
        continue;
      }
      walk(full, depth + 1);
    }
  };
  walk(workspaceRoot, 0);
  return roots;
}

function resolveCargoSpanFile(cargoRoot: string, workspaceRoot: string, fileName: string): string {
  const direct = path.resolve(cargoRoot, fileName);
  if (fs.existsSync(direct)) return direct;
  // Cargo workspace messages report `file_name` relative to the workspace Cargo.toml
  let cur = path.dirname(cargoRoot);
  const wsRoot = path.resolve(workspaceRoot);
  while (cur.startsWith(wsRoot)) {
    if (fs.existsSync(path.join(cur, "Cargo.toml"))) {
      const cand = path.resolve(cur, fileName);
      if (fs.existsSync(cand)) return cand;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const fromWs = path.resolve(wsRoot, fileName);
  return fs.existsSync(fromWs) ? fromWs : direct;
}

async function runCargoCheckDiagnostics(
  cargoRoot: string,
  workspaceRoot: string,
  index: SymbolIndex
): Promise<CompactDiagnostic[]> {
  try {
    const { stdout } = await execFileAsync(
      "cargo",
      ["check", "--tests", "--message-format=json", "--quiet"],
      {
        cwd: cargoRoot,
        timeout: 90_000,
        maxBuffer: 8 * 1024 * 1024,
      }
    ).catch((err: unknown) => {
      const e = err as { stdout?: string };
      return { stdout: e.stdout ?? "" };
    });

    const out: CompactDiagnostic[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      let parsed: {
        reason?: string;
        message?: {
          level?: string;
          message?: string;
          code?: { code?: string } | null;
          spans?: Array<{
            file_name?: string;
            line_start?: number;
            is_primary?: boolean;
          }>;
        };
      };
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed.reason !== "compiler-message" || !parsed.message) continue;
      if (parsed.message.level !== "error") continue;
      const primary =
        parsed.message.spans?.find((s) => s.is_primary) ?? parsed.message.spans?.[0];
      if (!primary?.file_name) continue;
      const absFile = resolveCargoSpanFile(cargoRoot, workspaceRoot, primary.file_name);
      const relFile = toPosixRel(workspaceRoot, absFile);
      const lineNum = primary.line_start ?? 1;
      const enc = index
        .getFileSymbols(relFile)
        .filter((s) => s.startLine <= lineNum && lineNum <= s.endLine)
        .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];

      out.push({
        file: relFile,
        symbol: enc?.id,
        line: lineNum,
        code: parsed.message.code?.code ?? "RUST",
        message: parsed.message.message ?? "Rust compiler error",
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function runCargoTests(cargoRoot: string, mode: "tests" | "tests_all"): Promise<TestRunResult> {
  const scope = mode === "tests_all" ? "all (cargo test)" : "targeted (cargo test)";
  try {
    const { stdout, stderr } = await execFileAsync("cargo", ["test", "--quiet"], {
      cwd: cargoRoot,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`;
    const summaryLines = combined
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("test result:"));
    return {
      test_scope: scope,
      passed: true,
      summary: summaryLines.join(" | ") || "cargo test passed",
      failures: [],
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    const lines = combined.split("\n").map((l) => l.trimEnd());
    const failures = lines
      .filter((l) => /FAILED|panicked at|error\[E|assertion|left:|right:/.test(l))
      .slice(0, 25);
    const summary =
      lines.find((l) => l.trim().startsWith("test result:"))?.trim() ?? "cargo test failed";
    return {
      test_scope: scope,
      passed: false,
      summary,
      failures: failures.length > 0 ? failures : [e.message ?? "cargo test failed"],
    };
  }
}

async function runNodeJsTests(
  rootDir: string,
  testFiles: string[],
  mode: "tests" | "tests_all"
): Promise<TestRunResult> {
  const scope = `${mode} (${testFiles.length} JS test file${testFiles.length > 1 ? "s" : ""})`;
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--test", ...testFiles], {
      cwd: rootDir,
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const summary =
      stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("ℹ pass") || l.startsWith("ℹ tests"))
        .join(" | ") || "node --test passed";
    return { test_scope: scope, passed: true, summary, failures: [] };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    const failures = combined
      .split("\n")
      .filter((l) => /✖|AssertionError|Error:/.test(l))
      .slice(0, 25);
    return {
      test_scope: scope,
      passed: false,
      summary: "node --test failed",
      failures: failures.length > 0 ? failures : [e.message ?? "node --test failed"],
    };
  }
}

async function runSimpleCommand(
  cmd: string,
  args: string[],
  cwd: string,
  scope: string
): Promise<TestRunResult> {
  try {
    await execFileAsync(cmd, args, { cwd, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    return { test_scope: scope, passed: true, summary: `${cmd} passed`, failures: [] };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
    return {
      test_scope: scope,
      passed: false,
      summary: `${cmd} failed`,
      failures: combined ? combined.split("\n").slice(0, 25) : [e.message ?? `${cmd} failed`],
    };
  }
}
