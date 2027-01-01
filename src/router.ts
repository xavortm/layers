import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import {
  AutoImportPlan,
  DiagnosticsResult,
  ExtractedEdge,
  IndexExtractionResult,
  LanguageBackend,
  PlanEditResult,
  RenamePlan,
  SyntaxCheckResult,
} from "./backend.js";
import type { CoverageIndexResult, DynamicCoverageMap } from "./coverage.js";
import { GoBackend } from "./go-backend.js";
import type { SymbolIndex } from "./indexer.js";
import { RustBackend } from "./rust-backend.js";
import { TsBackend } from "./ts-backend.js";
import { CompactDiagnostic, IndexedSymbol, TestRunResult } from "./types.js";
import { canonicalRoot, createWorkspaceIgnoreMatcher, toPosixRel, WORKSPACE_IGNORED_DIRS } from "./util.js";

export type DetectedLanguage = "typescript" | "go" | "rust";

export function detectWorkspaceLanguages(rootDir: string): DetectedLanguage[] {
  const override = process.env.LAYERS_LANG?.toLowerCase();
  if (override === "go") return ["go"];
  if (override === "rs" || override === "rust") return ["rust"];
  if (override === "ts" || override === "typescript") return ["typescript"];

  let hasTs = fs.existsSync(path.join(rootDir, "tsconfig.json"));
  let hasGo =
    fs.existsSync(path.join(rootDir, "go.mod")) || fs.existsSync(path.join(rootDir, "go.work"));
  let hasRust = fs.existsSync(path.join(rootDir, "Cargo.toml"));

  // Respect .gitignore and walk broadly (depth <= 8, max 10,000 entries) to detect all languages
  const isIgnored = createWorkspaceIgnoreMatcher(rootDir);
  let visited = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || visited >= 10_000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (visited >= 10_000) return;
      if (WORKSPACE_IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      const rel = toPosixRel(rootDir, full);
      if (isIgnored(rel, e.isDirectory())) continue;
      if (e.isDirectory()) {
        if (fs.existsSync(path.join(full, ".git"))) continue;
        walk(full, depth + 1);
      } else if (e.isFile()) {
        visited++;
        if (e.name.endsWith(".go") || e.name === "go.mod") hasGo = true;
        else if (e.name.endsWith(".rs") || e.name === "Cargo.toml") hasRust = true;
        else if (
          (/\.(ts|tsx|mts|cts)$/.test(e.name) && !e.name.endsWith(".d.ts")) ||
          e.name === "tsconfig.json"
        ) {
          hasTs = true;
        }
      }
    }
  };
  walk(rootDir, 0);

  const langs: DetectedLanguage[] = [];
  if (hasTs) langs.push("typescript");
  if (hasGo) langs.push("go");
  if (hasRust) langs.push("rust");
  return langs.length > 0 ? langs : ["typescript"];
}

/**
 * Polyglot workspace router implementing LanguageBackend over 1..N language backends.
 * Single-language repos get zero overhead; polyglot monorepos (e.g. TS + Go) seamlessly
 * index, slice, edit, typecheck, rename, and test across all detected languages.
 */
export class WorkspaceRouter implements LanguageBackend {
  readonly rootDir: string;
  readonly backends: LanguageBackend[];
  readonly languages: string[];
  readonly language: string;

  constructor(rootDir: string, backends?: LanguageBackend[]) {
    this.rootDir = canonicalRoot(rootDir);
    if (backends && backends.length > 0) {
      this.backends = backends;
    } else {
      const detected = detectWorkspaceLanguages(this.rootDir);
      const list: LanguageBackend[] = [];
      for (const lang of detected) {
        if (lang === "typescript") list.push(new TsBackend(this.rootDir));
        else if (lang === "go") list.push(new GoBackend(this.rootDir));
        else if (lang === "rust") list.push(new RustBackend(this.rootDir));
      }
      this.backends = list;
    }
    this.languages = this.backends.flatMap((b) => b.languages);
    this.language = this.backends.length === 1 ? this.backends[0].language : "polyglot";
  }

  /** Convenience accessor for TS compilerOptions when TsBackend is active */
  get compilerOptions(): ts.CompilerOptions | undefined {
    const tsB = this.backends.find((b): b is TsBackend => b instanceof TsBackend);
    return tsB?.compilerOptions;
  }

  private backendForFile(absPathOrRel: string): LanguageBackend | undefined {
    return this.backends.find((b) => b.ownsFile(absPathOrRel));
  }

  async getProjectFiles(): Promise<string[]> {
    const lists = await Promise.all(this.backends.map((b) => b.getProjectFiles()));
    return Array.from(new Set(lists.flat()));
  }

  async hasFile(absPath: string): Promise<boolean> {
    const b = this.backendForFile(absPath);
    if (!b) return false;
    return b.hasFile(absPath);
  }

  ownsFile(absPathOrRel: string): boolean {
    return this.backends.some((b) => b.ownsFile(absPathOrRel));
  }

  getFileText(absPath: string): string | undefined {
    const b = this.backendForFile(absPath);
    if (b) return b.getFileText(absPath);
    if (!fs.existsSync(absPath)) return undefined;
    try {
      return fs.readFileSync(absPath, "utf8");
    } catch {
      return undefined;
    }
  }

  async notifyFileChanged(absPath: string, newContent?: string): Promise<void> {
    const b = this.backendForFile(absPath);
    if (b) {
      await b.notifyFileChanged(absPath, newContent);
    }
  }

  async reloadConfig(): Promise<void> {
    await Promise.all(this.backends.map((b) => b.reloadConfig()));
  }

  dispose(): void {
    for (const b of this.backends) {
      try {
        b.dispose();
      } catch {
        // ignore
      }
    }
  }

  isSourceFile(relPath: string): boolean {
    return this.backends.some((b) => b.isSourceFile(relPath));
  }

  isConfigFile(relPath: string): boolean {
    return this.backends.some((b) => b.isConfigFile(relPath));
  }

  isTestFile(relPath: string): boolean {
    return this.backends.some((b) => b.isTestFile(relPath));
  }

  discoverTestFiles(): string[] {
    return Array.from(new Set(this.backends.flatMap((b) => b.discoverTestFiles())));
  }

  getLineCommentPrefix(relPath: string): string {
    return this.backendForFile(relPath)?.getLineCommentPrefix(relPath) ?? "//";
  }

  async extractAll(): Promise<IndexExtractionResult> {
    const results = await Promise.all(this.backends.map((b) => b.extractAll()));
    const symbolsByFile = new Map<string, IndexedSymbol[]>();
    const edges: ExtractedEdge[] = [];
    for (const r of results) {
      for (const [rel, syms] of r.symbolsByFile) {
        symbolsByFile.set(rel, syms);
      }
      edges.push(...r.edges);
    }
    return { symbolsByFile, edges };
  }

  async extractSymbolsForFiles(relFiles: string[]): Promise<Map<string, IndexedSymbol[]>> {
    const results = await Promise.all(
      this.backends.map((b) => {
        const subset = relFiles.filter((f) => b.isSourceFile(f));
        return subset.length > 0
          ? b.extractSymbolsForFiles(subset)
          : Promise.resolve(new Map<string, IndexedSymbol[]>());
      })
    );
    const merged = new Map<string, IndexedSymbol[]>();
    for (const m of results) {
      for (const [rel, syms] of m) merged.set(rel, syms);
    }
    return merged;
  }

  async extractEdgesForFiles(
    relFiles: string[],
    allSymbols: Map<string, IndexedSymbol>
  ): Promise<ExtractedEdge[]> {
    const results = await Promise.all(
      this.backends.map((b) => {
        const subset = relFiles.filter((f) => b.isSourceFile(f));
        return subset.length > 0
          ? b.extractEdgesForFiles(subset, allSymbols)
          : Promise.resolve([]);
      })
    );
    return results.flat();
  }

  async extractEnclosingScope(
    sym: IndexedSymbol,
    index: SymbolIndex,
    omitLocalSymbolIds?: Set<string>
  ): Promise<string | undefined> {
    const b = this.backendForFile(sym.file);
    if (!b) return undefined;
    return b.extractEnclosingScope(sym, index, omitLocalSymbolIds);
  }

  async findAdditionalCallers(
    sym: IndexedSymbol,
    index: SymbolIndex
  ): Promise<Array<{ id?: string; file: string; line: number }>> {
    const b = this.backendForFile(sym.file);
    if (!b) return [];
    return b.findAdditionalCallers(sym, index);
  }

  async findImplementations(
    sym: IndexedSymbol,
    index: SymbolIndex,
    limit: number
  ): Promise<string[]> {
    const b = this.backendForFile(sym.file);
    if (!b) return [];
    return b.findImplementations(sym, index, limit);
  }

  async validateSyntax(absPath: string, content: string): Promise<SyntaxCheckResult> {
    const b = this.backendForFile(absPath);
    if (!b) return { ok: true };
    return b.validateSyntax(absPath, content);
  }

  postProcessFileContent(absPath: string, content: string): string {
    const b = this.backendForFile(absPath);
    return b ? b.postProcessFileContent(absPath, content) : content;
  }

  async planImport(absPath: string, text: string, statement: string): Promise<PlanEditResult> {
    const b = this.backendForFile(absPath);
    if (!b) {
      return { ok: false, error: `No active language backend owns file: ${absPath}`, edits: [] };
    }
    return b.planImport(absPath, text, statement);
  }

  async planCreate(
    absPath: string,
    text: string,
    position: string,
    anchorSym: IndexedSymbol | undefined,
    code: string
  ): Promise<PlanEditResult> {
    const b = this.backendForFile(absPath);
    if (!b) {
      return { ok: false, error: `No active language backend owns file: ${absPath}`, edits: [] };
    }
    return b.planCreate(absPath, text, position, anchorSym, code);
  }

  isValidIdentifier(name: string, filePath?: string): boolean {
    if (filePath) {
      const b = this.backendForFile(filePath);
      if (b) return b.isValidIdentifier(name, filePath);
    }
    return this.backends[0]?.isValidIdentifier(name, filePath) ?? /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  }

  async planAutoImports(touchedAbs: string[]): Promise<AutoImportPlan> {
    const results = await Promise.all(
      this.backends.map((b) => {
        const subset = touchedAbs.filter((f) => b.ownsFile(f));
        return subset.length > 0
          ? b.planAutoImports(subset)
          : Promise.resolve({ applied: [], ambiguous: [], edits: [] });
      })
    );
    return {
      applied: results.flatMap((r) => r.applied),
      ambiguous: results.flatMap((r) => r.ambiguous),
      edits: results.flatMap((r) => r.edits),
    };
  }

  async collectDiagnostics(absFiles: string[], index: SymbolIndex): Promise<DiagnosticsResult> {
    const results = await Promise.all(
      this.backends.map((b) => {
        const subset = absFiles.filter((f) => b.ownsFile(f));
        return subset.length > 0
          ? b.collectDiagnostics(subset, index)
          : Promise.resolve({ diagnostics: [], truncated: false });
      })
    );
    const merged: CompactDiagnostic[] = [];
    let truncated = false;
    for (const r of results) {
      if (r.truncated) truncated = true;
      for (const d of r.diagnostics) {
        if (merged.length >= 40) {
          truncated = true;
          break;
        }
        merged.push(d);
      }
    }
    return { diagnostics: merged, truncated };
  }

  async computeRename(sym: IndexedSymbol, newName: string): Promise<RenamePlan> {
    const b = this.backendForFile(sym.file);
    if (!b) {
      return {
        ok: false,
        error: `No active language backend owns file: ${sym.file}`,
        totalLocations: 0,
        editsByFile: new Map(),
      };
    }
    return b.computeRename(sym, newName);
  }

  async runTests(
    mode: "tests" | "tests_all",
    touchedAbs: string[],
    editedSymbolIds: Set<string>,
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<TestRunResult> {
    if (this.backends.length === 1) {
      return this.backends[0].runTests(mode, touchedAbs, editedSymbolIds, index, coverage);
    }

    const activeBackends =
      mode === "tests_all"
        ? this.backends
        : this.backends.filter((b) => touchedAbs.some((f) => b.ownsFile(f)));

    if (activeBackends.length === 0) {
      return {
        test_scope: "targeted (0 matching backends)",
        passed: true,
        summary: "No tests matched touched files",
        failures: [],
      };
    }

    const results = await Promise.all(
      activeBackends.map((b) =>
        b.runTests(
          mode,
          touchedAbs.filter((f) => b.ownsFile(f)),
          editedSymbolIds,
          index,
          coverage
        )
      )
    );

    return {
      test_scope: results.map((r, i) => `${activeBackends[i].language}: ${r.test_scope}`).join(" | "),
      passed: results.every((r) => r.passed),
      summary: results.map((r, i) => `[${activeBackends[i].language}] ${r.summary}`).join(" | "),
      failures: results.flatMap((r) => r.failures).slice(0, 30),
    };
  }

  async indexTestCoverage(
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult> {
    if (this.backends.length === 1) {
      return this.backends[0].indexTestCoverage(index, coverage);
    }
    const start = Date.now();
    const results = await Promise.all(
      this.backends.map((b) => b.indexTestCoverage(index, coverage))
    );
    const notes = results.map((r) => r.note).filter(Boolean);
    return {
      indexed: results.some((r) => r.indexed),
      test_files_indexed: results.reduce((sum, r) => sum + r.test_files_indexed, 0),
      symbols_covered: results.reduce((sum, r) => sum + r.symbols_covered, 0),
      duration_ms: Date.now() - start,
      note: notes.length > 0 ? notes.join("; ") : undefined,
    };
  }
}
