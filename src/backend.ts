import type { CoverageIndexResult, DynamicCoverageMap } from "./coverage.js";
import type { SymbolIndex } from "./indexer.js";
import type {
  CompactDiagnostic,
  IndexedSymbol,
  TestRunResult,
} from "./types.js";

export interface ExtractedEdge {
  fromId: string;
  toId: string;
  file: string; // workspace-relative POSIX path where ref occurs
  line: number; // 1-indexed line
  isTypeRef: boolean;
}

export interface IndexExtractionResult {
  symbolsByFile: Map<string, IndexedSymbol[]>;
  edges: ExtractedEdge[];
}

export interface SyntaxCheckResult {
  ok: boolean;
  line?: number;
  message?: string;
}

export interface PlannedEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface PlanEditResult {
  ok: boolean;
  error?: string;
  edits: PlannedEdit[];
}

export interface AutoImportPlan {
  applied: string[];
  ambiguous: Array<{ identifier: string; file: string; candidates: string[] }>;
  edits: Array<{ absPath: string; newText: string }>;
}

export interface RenameEditSpan {
  start: number;
  end: number;
  replacement: string;
}

export interface RenamePlan {
  ok: boolean;
  error?: string;
  totalLocations: number;
  editsByFile: Map<string, RenameEditSpan[]>; // absPath -> spans
  expectedFileHashes?: Map<string, string>; // absPath -> full sha256 of text spans were computed against
}

export interface DiagnosticsResult {
  diagnostics: CompactDiagnostic[];
  truncated: boolean;
}

export interface LanguageBackend {
  readonly language: string; // e.g. "typescript", "go", "polyglot"
  readonly languages: string[]; // active languages, e.g. ["typescript", "go"]
  readonly rootDir: string;

  // Project / file lifecycle
  getProjectFiles(): Promise<string[]>; // absolute paths
  hasFile(absPath: string): Promise<boolean>;
  ownsFile(absPathOrRel: string): boolean;
  getFileText(absPath: string): string | undefined;
  notifyFileChanged(absPath: string, newContent?: string): Promise<void>;
  reloadConfig(): Promise<void>;
  dispose(): void;

  // File classification for watchers & discovery
  isSourceFile(relPath: string): boolean;
  isConfigFile(relPath: string): boolean;
  isTestFile(relPath: string): boolean;
  discoverTestFiles(): string[]; // absolute paths
  getLineCommentPrefix(relPath: string): string; // "//" or "#"

  // Symbol & graph extraction (for SymbolIndex)
  extractAll(): Promise<IndexExtractionResult>;
  extractSymbolsForFiles(relFiles: string[]): Promise<Map<string, IndexedSymbol[]>>;
  extractEdgesForFiles(
    relFiles: string[],
    allSymbols: Map<string, IndexedSymbol>
  ): Promise<ExtractedEdge[]>;

  // Slicer hooks
  extractEnclosingScope(
    sym: IndexedSymbol,
    index: SymbolIndex,
    omitLocalSymbolIds?: Set<string>
  ): Promise<string | undefined>;
  findAdditionalCallers(
    sym: IndexedSymbol,
    index: SymbolIndex
  ): Promise<Array<{ id?: string; file: string; line: number }>>;
  findImplementations(
    sym: IndexedSymbol,
    index: SymbolIndex,
    limit: number
  ): Promise<string[]>;

  // Semantic edit planners & syntax validation
  validateSyntax(absPath: string, content: string): Promise<SyntaxCheckResult>;
  postProcessFileContent(absPath: string, content: string): string;
  planImport(absPath: string, text: string, statement: string): Promise<PlanEditResult>;
  planCreate(
    absPath: string,
    text: string,
    position: string,
    anchorSym: IndexedSymbol | undefined,
    code: string
  ): Promise<PlanEditResult>;
  isValidIdentifier(name: string, filePath?: string): boolean;

  // Pure auto-imports (returns file edits; Editor owns disk writes + snapshots)
  planAutoImports(touchedAbs: string[]): Promise<AutoImportPlan>;

  // Diagnostics & Rename
  collectDiagnostics(absFiles: string[], index: SymbolIndex): Promise<DiagnosticsResult>;
  computeRename(sym: IndexedSymbol, newName: string): Promise<RenamePlan>;

  // Async test runner & dynamic coverage
  runTests(
    mode: "tests" | "tests_all",
    touchedAbs: string[],
    editedSymbolIds: Set<string>,
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<TestRunResult>;
  indexTestCoverage(
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult>;
}
