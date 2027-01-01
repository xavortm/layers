export const PROTOCOL_VERSION = 1;

export type SymbolKind =
  | "function"
  | "method"
  | "class"
  | "struct"
  | "interface"
  | "trait"
  | "type"
  | "enum"
  | "namespace"
  | "module"
  | "macro"
  | "const"
  | "default"
  | "test";

export interface IndexedSymbol {
  id: string;
  kind: SymbolKind;
  name: string;
  file: string; // workspace-relative POSIX path
  start: number; // byte/char offset including contiguous JSDoc + decorators
  end: number;
  nameStart: number; // offset of identifier (for LanguageService queries)
  startLine: number; // 1-indexed
  endLine: number; // 1-indexed
  column: number; // 0-indexed indent column
  sha: string; // 8-char sha256 of slice text[start..end]
  signature: string; // compact contract view
  code: string; // full text[start..end]
  exported: boolean;
  parentId?: string;
}

export interface SliceRequest {
  query?: string;
  seeds?: string[];
  file?: string;
  exclude_ids?: string[];
  budget?: number;
  include_callers?: boolean;
  format?: "compact" | "json";
}

export interface EditableSliceItem {
  id: string;
  kind: SymbolKind;
  file: string;
  lines: [number, number];
  sha: string;
  enclosing_scope?: string;
  code: string;
}

export interface ContractSliceItem {
  id: string;
  kind: SymbolKind;
  signature: string;
}

export interface TypeSliceItem {
  id: string;
  code: string;
  truncated?: boolean;
}

export interface CallerSummaryItem {
  id: string;
  callers_count: number;
  sample: Array<{ id: string; file: string; line: number }>;
  truncated: boolean;
}

export interface CoChangedItem {
  source_file: string;
  related: Array<{ file: string; count: number; confidence: number }>;
}

export interface SkeletonSliceItem {
  id: string;
  kind: SymbolKind;
  file: string;
  lines: [number, number];
  skeleton: string;
}

export interface TestFileHint {
  file: string;
  total_lines: number;
  hint: string;
  tail_snippet?: string;
}

export interface ExemplarSiteItem {
  file: string;
  line: number;
  symbol?: string;
  snippet: string;
}

export interface ExemplarFootprintItem {
  exemplar: string;
  sites: ExemplarSiteItem[];
}

export interface VerbatimFileItem {
  file: string;
  total_lines: number;
  symbols: string[];
  content: string;
}

export interface SliceResponse {
  budget: number;
  estimated_tokens: number;
  seeds: string[];
  editable: EditableSliceItem[];
  verbatim_files?: VerbatimFileItem[];
  skeletons?: SkeletonSliceItem[];
  types: TypeSliceItem[];
  callees: ContractSliceItem[];
  tests: EditableSliceItem[];
  test_files?: TestFileHint[];
  callers: CallerSummaryItem[];
  edit_footprint?: ExemplarFootprintItem[];
  co_changed?: CoChangedItem[];
}

export type SingleExpandMode =
  | "body"
  | "contract"
  | "types"
  | "callers"
  | "raw"
  | "grep"
  | "path"
  | "outline";

export interface BatchSubExpandRequest {
  mode: SingleExpandMode;
  ids?: string[];
  file?: string;
  range?: [number, number];
  query?: string;
  glob?: string;
  context?: number;
  from?: string;
  to?: string;
  max_depth?: number;
  limit?: number;
  offset?: number;
}

export interface BatchExpandResultItem {
  index: number;
  mode: SingleExpandMode;
  label?: string;
  data: unknown;
  truncated?: boolean;
}

export interface BatchExpandResponse {
  mode: "batch";
  results: BatchExpandResultItem[];
  deduped_items?: number;
  truncated?: boolean;
}

export interface ExpandRequest {
  ids?: string[];
  mode: SingleExpandMode | "batch";
  requests?: BatchSubExpandRequest[];
  file?: string;
  range?: [number, number];
  query?: string;
  glob?: string;
  context?: number;
  from?: string;
  to?: string;
  max_depth?: number;
  limit?: number;
  offset?: number;
}

export type EditOp =
  | { op: "replace"; id: string; sha: string; code: string }
  | {
      op: "patch";
      id: string;
      sha: string;
      edits?: Array<{ target: string; replacement: string }>;
      target?: string;
      replacement?: string;
    }
  | { op: "import"; file: string; statement: string }
  | {
      op: "create";
      file: string;
      position: "top" | "bottom" | `after:${string}` | `inside:${string}`;
      code: string;
    }
  | { op: "delete"; id: string; sha: string };

export interface ApplyEditsRequest {
  edits: EditOp[];
  auto_imports?: boolean;
  verify?: "types" | "tests" | "tests_all" | "none";
}

export interface CompactDiagnostic {
  file: string;
  symbol?: string;
  line: number;
  code: string;
  message: string;
}

export interface TestRunResult {
  test_scope: string;
  passed: boolean;
  unverified?: boolean;
  summary: string;
  failures: string[];
}

export interface ApplyEditsResponse {
  status: "ok" | "type_errors" | "test_failures" | "aborted";
  error?: string;
  snapshot_id?: string;
  updated: Array<{ file: string; id?: string; sha?: string }>;
  auto_imports_applied: string[];
  ambiguous_imports: Array<{ identifier: string; file: string; candidates: string[] }>;
  diagnostics: CompactDiagnostic[];
  diagnostics_truncated?: boolean;
  tests?: TestRunResult;
  auto_expanded_callers: EditableSliceItem[];
  remaining_broken_callers: number;
}

export interface RefactorRequest {
  op: "rename";
  id: string;
  new_name: string;
}

export interface RefactorResponse {
  status: "ok" | "error";
  error?: string;
  snapshot_id?: string;
  files_changed: string[];
  locations_renamed: number;
  diagnostics: CompactDiagnostic[];
  diagnostics_truncated?: boolean;
}

export interface UndoRequest {
  snapshot_id?: string;
  force?: boolean;
}

export interface UndoResponse {
  status: "ok" | "conflict" | "error";
  error?: string;
  restored_files: string[];
  conflicts?: string[];
}

export interface VerifyRequest {
  files?: string[];
  verify?: "types" | "tests" | "tests_all";
}

export interface VerifyResponse {
  status: "ok" | "type_errors" | "test_failures" | "error";
  error?: string;
  files_checked: string[];
  diagnostics: CompactDiagnostic[];
  diagnostics_truncated?: boolean;
  tests?: TestRunResult;
  auto_expanded_callers: EditableSliceItem[];
  remaining_broken_callers: number;
}
