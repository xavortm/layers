import fs from "node:fs";
import path from "node:path";
import { LanguageBackend } from "./backend.js";
import { CoverageIndexResult, DynamicCoverageMap } from "./coverage.js";
import { ensureSecureStateDir, getDaemonStateDir } from "./daemon.js";
import { SymbolIndex } from "./indexer.js";
import { Slicer } from "./slicer.js";
import {
  ApplyEditsRequest,
  ApplyEditsResponse,
  EditableSliceItem,
  IndexedSymbol,
  RefactorRequest,
  RefactorResponse,
  UndoRequest,
  UndoResponse,
  VerifyRequest,
  VerifyResponse,
} from "./types.js";
import { fullSha, reindentReplacement, toAbsPath, toPosixRel } from "./util.js";

interface SnapshotFileEntry {
  existed: boolean;
  preEditText: string;
  postEditHash: string;
}

interface UndoSnapshot {
  id: string;
  createdAt: number;
  files: Map<string, SnapshotFileEntry>; // absPath -> entry
}

interface PendingSplice {
  start: number;
  end: number;
  replacement: string;
  label: string;
}

export interface PendingTestVerification {
  mode: "tests" | "tests_all";
  touchedAbs: string[];
  editedSymbolIds: Set<string>;
}

export class Editor {
  private snapshots: UndoSnapshot[] = [];
  private snapshotSeq = 0;
  private maxSnapshots = 30;
  private snapshotStorePath: string;
  readonly coverage = new DynamicCoverageMap();

  constructor(
    private backend: LanguageBackend,
    private index: SymbolIndex,
    private slicer: Slicer
  ) {
    const hash = fullSha(this.backend.rootDir).slice(0, 16);
    this.snapshotStorePath = path.join(getDaemonStateDir(), `${hash}-snapshots.json`);
    this.loadPersistedSnapshots();
  }

  async indexTestCoverage(): Promise<CoverageIndexResult> {
    return this.backend.indexTestCoverage(this.index, this.coverage);
  }

  async applyEdits(req: ApplyEditsRequest): Promise<ApplyEditsResponse> {
    const { response, pendingTests } = await this.applyEditsSyncPhase(req);
    if (!pendingTests) return response;
    return this.finalizeTests(response, pendingTests);
  }

  async applyEditsSyncPhase(req: ApplyEditsRequest): Promise<{
    response: ApplyEditsResponse;
    pendingTests?: PendingTestVerification;
  }> {
    const emptyBase = {
      updated: [],
      auto_imports_applied: [],
      ambiguous_imports: [],
      diagnostics: [],
      auto_expanded_callers: [],
      remaining_broken_callers: 0,
    };

    if (!req.edits || req.edits.length === 0) {
      return { response: { status: "aborted", error: "edits array is empty", ...emptyBase } };
    }

    const editedSymbolIds = new Set<string>();
    const preEditCallerFiles = new Set<string>();
    const splicesByFile = new Map<string, PendingSplice[]>();
    const originalTexts = new Map<string, { existed: boolean; text: string }>();

    const loadOriginal = (absPath: string): { existed: boolean; text: string } => {
      const existing = originalTexts.get(absPath);
      if (existing) return existing;
      if (fs.existsSync(absPath)) {
        const text = fs.readFileSync(absPath, "utf8");
        const entry = { existed: true, text };
        originalTexts.set(absPath, entry);
        return entry;
      }
      const entry = { existed: false, text: "" };
      originalTexts.set(absPath, entry);
      return entry;
    };

    const preEditFileSymbolIds = new Map<string, Set<string>>();
    const recordPreSymbols = (relFile: string) => {
      if (!preEditFileSymbolIds.has(relFile)) {
        preEditFileSymbolIds.set(
          relFile,
          new Set(this.index.getFileSymbols(relFile).map((s) => s.id))
        );
      }
    };

    // 1. Pre-flight: resolve all spans against pre-edit AST and validate SHAs + live disk text
    for (const edit of req.edits) {
      if (edit.op === "replace" || edit.op === "patch" || edit.op === "delete") {
        const sym = this.index.getSymbol(edit.id);
        if (!sym) {
          return {
            response: { status: "aborted", error: `Symbol not found: ${edit.id}`, ...emptyBase },
          };
        }
        if (sym.sha !== edit.sha) {
          return {
            response: {
              status: "aborted",
              error: `Stale SHA for ${edit.id}: expected ${sym.sha}, got ${edit.sha}. Re-fetch with slice/expand.`,
              ...emptyBase,
            },
          };
        }
        editedSymbolIds.add(sym.id);
        for (const r of this.index.getReferencedBy(sym.id)) {
          preEditCallerFiles.add(toAbsPath(this.backend.rootDir, r.file));
        }
        const abs = toAbsPath(this.backend.rootDir, sym.file);
        const orig = loadOriginal(abs);
        recordPreSymbols(sym.file);

        if (orig.text.slice(sym.start, sym.end) !== sym.code) {
          await this.backend.notifyFileChanged(abs, orig.text);
          await this.index.refreshAfterEdit([abs]);
          return {
            response: {
              status: "aborted",
              error: `File ${sym.file} changed on disk since last index. Index refreshed; re-fetch ${sym.id} and retry.`,
              ...emptyBase,
            },
          };
        }

        let replacement: string;
        if (edit.op === "delete") {
          replacement = "";
        } else if (edit.op === "patch") {
          const patchEdits =
            edit.edits && edit.edits.length > 0
              ? edit.edits
              : edit.target !== undefined && edit.replacement !== undefined
                ? [{ target: edit.target, replacement: edit.replacement }]
                : [];
          if (patchEdits.length === 0) {
            return {
              response: {
                status: "aborted",
                error: `Patch op for ${edit.id} has empty edits array`,
                ...emptyBase,
              },
            };
          }
          const subSpans: Array<{
            start: number;
            end: number;
            replacement: string;
            target: string;
          }> = [];
          for (const pe of patchEdits) {
            if (!pe.target || pe.target.length === 0) {
              return {
                response: {
                  status: "aborted",
                  error: `Patch target is empty inside ${edit.id}`,
                  ...emptyBase,
                },
              };
            }
            const firstIdx = sym.code.indexOf(pe.target);
            if (firstIdx >= 0) {
              const secondIdx = sym.code.indexOf(pe.target, firstIdx + pe.target.length);
              if (secondIdx >= 0) {
                return {
                  response: {
                    status: "aborted",
                    error: `Patch target is ambiguous (matches multiple times) inside ${edit.id}: ${JSON.stringify(pe.target.slice(0, 80))}`,
                    ...emptyBase,
                  },
                };
              }
              subSpans.push({
                start: firstIdx,
                end: firstIdx + pe.target.length,
                replacement: pe.replacement,
                target: pe.target,
              });
            } else {
              // Whitespace/indentation-tolerant fallback (only when unique across sym.code)
              const wsMatch = findUniqueWhitespaceNormalizedMatch(
                sym.code,
                pe.target,
                pe.replacement
              );
              if (wsMatch.status === "ok") {
                subSpans.push({
                  start: wsMatch.start,
                  end: wsMatch.end,
                  replacement: wsMatch.replacement,
                  target: pe.target,
                });
              } else if (wsMatch.status === "ambiguous") {
                return {
                  response: {
                    status: "aborted",
                    error: `Patch target is ambiguous (matches multiple times ignoring indentation) inside ${edit.id}: ${JSON.stringify(pe.target.slice(0, 80))}`,
                    ...emptyBase,
                  },
                };
              } else {
                const hint = findClosestSnippetHint(sym.code, pe.target, sym.startLine);
                return {
                  response: {
                    status: "aborted",
                    error: `Patch target not found inside ${edit.id}: ${JSON.stringify(pe.target.slice(0, 80))}${hint ? `\nClosest lines in ${edit.id}:\n${hint}` : ""}`,
                    ...emptyBase,
                  },
                };
              }
            }
          }
          subSpans.sort((a, b) => b.start - a.start);
          for (let i = 0; i < subSpans.length - 1; i++) {
            if (subSpans[i].start < subSpans[i + 1].end) {
              return {
                response: {
                  status: "aborted",
                  error: `Overlapping patch targets inside ${edit.id}: ${JSON.stringify(subSpans[i].target.slice(0, 50))} vs ${JSON.stringify(subSpans[i + 1].target.slice(0, 50))}`,
                  ...emptyBase,
                },
              };
            }
          }
          let patched = sym.code;
          for (const sp of subSpans) {
            patched = patched.slice(0, sp.start) + sp.replacement + patched.slice(sp.end);
          }
          replacement = patched;
        } else {
          const indentChar = orig.text.includes("\t") ? "\t" : " ";
          replacement = reindentReplacement(edit.code, sym.column, indentChar);
        }

        const list = splicesByFile.get(abs) ?? [];
        list.push({ start: sym.start, end: sym.end, replacement, label: sym.id });
        splicesByFile.set(abs, list);
      } else if (edit.op === "import") {
        const abs = toAbsPath(this.backend.rootDir, edit.file);
        const orig = loadOriginal(abs);
        recordPreSymbols(toPosixRel(this.backend.rootDir, abs));
        const plan = await this.backend.planImport(abs, orig.text, edit.statement);
        if (!plan.ok) {
          return {
            response: {
              status: "aborted",
              error: plan.error ?? `Failed to plan import for ${edit.file}`,
              ...emptyBase,
            },
          };
        }
        const list = splicesByFile.get(abs) ?? [];
        for (const pe of plan.edits) {
          list.push({ ...pe, label: `import:${edit.file}` });
        }
        splicesByFile.set(abs, list);
      } else if (edit.op === "create") {
        let abs = toAbsPath(this.backend.rootDir, edit.file);
        let anchorSym: IndexedSymbol | undefined;
        if (edit.position.startsWith("after:") || edit.position.startsWith("inside:")) {
          const targetId = edit.position.slice(edit.position.indexOf(":") + 1);
          anchorSym = this.index.getSymbol(targetId);
          if (!anchorSym) {
            return {
              response: {
                status: "aborted",
                error: `Create anchor not found: ${targetId}`,
                ...emptyBase,
              },
            };
          }
          const targetAbs = toAbsPath(this.backend.rootDir, anchorSym.file);
          if (targetAbs !== abs) {
            return {
              response: {
                status: "aborted",
                error: `Create anchor ${targetId} is in ${anchorSym.file}, not ${edit.file}`,
                ...emptyBase,
              },
            };
          }
          abs = targetAbs;
        }

        const orig = loadOriginal(abs);
        recordPreSymbols(toPosixRel(this.backend.rootDir, abs));

        if (anchorSym && orig.text.slice(anchorSym.start, anchorSym.end) !== anchorSym.code) {
          await this.backend.notifyFileChanged(abs, orig.text);
          await this.index.refreshAfterEdit([abs]);
          return {
            response: {
              status: "aborted",
              error: `File ${anchorSym.file} changed on disk since last index. Index refreshed; retry.`,
              ...emptyBase,
            },
          };
        }

        const plan = await this.backend.planCreate(
          abs,
          orig.text,
          edit.position,
          anchorSym,
          edit.code
        );
        if (!plan.ok) {
          return {
            response: {
              status: "aborted",
              error: plan.error ?? `Failed to plan create in ${edit.file}`,
              ...emptyBase,
            },
          };
        }
        const list = splicesByFile.get(abs) ?? [];
        for (const pe of plan.edits) {
          list.push({ ...pe, label: `create@${edit.position}:${edit.file}` });
        }
        splicesByFile.set(abs, list);
      }
    }

    // 2. Shadow-splice into full in-memory file copies & check syntax before touching disk
    const shadowFiles = new Map<string, string>();
    for (const [abs, splices] of splicesByFile) {
      const sorted = [...splices].sort((a, b) => b.start - a.start || b.end - a.end);
      for (let i = 0; i < sorted.length - 1; i++) {
        if (sorted[i].start < sorted[i + 1].end) {
          return {
            response: {
              status: "aborted",
              error: `Overlapping edits in ${toPosixRel(this.backend.rootDir, abs)}: ${sorted[i].label} vs ${sorted[i + 1].label}`,
              ...emptyBase,
            },
          };
        }
      }

      let content = originalTexts.get(abs)!.text;
      for (const s of sorted) {
        content = content.slice(0, s.start) + s.replacement + content.slice(s.end);
      }
      content = this.backend.postProcessFileContent(abs, content);

      const syntax = await this.backend.validateSyntax(abs, content);
      if (!syntax.ok) {
        return {
          response: {
            status: "aborted",
            error: `Syntax error in ${toPosixRel(this.backend.rootDir, abs)}:${syntax.line ?? 1}: ${syntax.message ?? "parse error"}`,
            ...emptyBase,
          },
        };
      }

      shadowFiles.set(abs, content);
    }

    // 3. Commit shadow files to disk & record undo snapshot
    const snapId = `snap_${++this.snapshotSeq}`;
    const snapFiles = new Map<string, SnapshotFileEntry>();
    for (const [abs, newText] of shadowFiles) {
      const orig = originalTexts.get(abs)!;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, newText, "utf8");
      snapFiles.set(abs, {
        existed: orig.existed,
        preEditText: orig.text,
        postEditHash: fullSha(newText),
      });
      await this.backend.notifyFileChanged(abs, newText);
    }
    const snapshot: UndoSnapshot = { id: snapId, createdAt: Date.now(), files: snapFiles };
    this.pushSnapshot(snapshot);

    // 4. Auto-imports (pure backend plan; Editor owns disk write, snapshot update, and notifyFileChanged)
    let autoImportsApplied: string[] = [];
    let ambiguousImports: Array<{ identifier: string; file: string; candidates: string[] }> = [];
    const touchedAbs = Array.from(shadowFiles.keys());

    if (req.auto_imports !== false) {
      const aiPlan = await this.backend.planAutoImports(touchedAbs);
      autoImportsApplied = aiPlan.applied;
      ambiguousImports = aiPlan.ambiguous;
      for (const edit of aiPlan.edits) {
        const abs = path.resolve(edit.absPath);
        const preText = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
        fs.writeFileSync(abs, edit.newText, "utf8");
        await this.backend.notifyFileChanged(abs, edit.newText);
        if (!snapshot.files.has(abs)) {
          snapshot.files.set(abs, {
            existed: true,
            preEditText: preText,
            postEditHash: fullSha(edit.newText),
          });
        } else {
          snapshot.files.get(abs)!.postEditHash = fullSha(edit.newText);
        }
        if (!touchedAbs.includes(abs)) touchedAbs.push(abs);
      }
      if (aiPlan.edits.length > 0) {
        this.persistSnapshots();
      }
    }

    // 5. Refresh symbol index incrementally
    await this.index.refreshAfterEdit(touchedAbs);
    for (const abs of touchedAbs) {
      const rel = toPosixRel(this.backend.rootDir, abs);
      if (!fs.existsSync(abs) || this.backend.isTestFile(rel)) {
        this.coverage.invalidateFile(rel);
      }
    }

    const updated: Array<{ file: string; id?: string; sha?: string }> = [];
    for (const abs of touchedAbs) {
      const rel = toPosixRel(this.backend.rootDir, abs);
      const syms = this.index.getFileSymbols(rel);
      const preIds = preEditFileSymbolIds.get(rel) ?? new Set<string>();
      const matched = syms.filter((s) => editedSymbolIds.has(s.id) || !preIds.has(s.id));
      if (matched.length > 0) {
        for (const s of matched) {
          updated.push({ file: rel, id: s.id, sha: s.sha });
        }
      } else {
        updated.push({ file: rel });
      }
    }

    const verify = req.verify ?? "types";
    if (verify === "none") {
      return {
        response: {
          status: "ok",
          snapshot_id: snapId,
          updated,
          auto_imports_applied: autoImportsApplied,
          ambiguous_imports: ambiguousImports,
          diagnostics: [],
          auto_expanded_callers: [],
          remaining_broken_callers: 0,
        },
      };
    }

    // 6. Scoped incremental typecheck
    const filesToCheck = await this.collectFilesToTypecheck(
      touchedAbs,
      editedSymbolIds,
      preEditCallerFiles
    );
    const { diagnostics, truncated: diagnosticsTruncated } =
      await this.backend.collectDiagnostics(filesToCheck, this.index);

    const brokenCallerIds: string[] = [];
    const seenBroken = new Set<string>();
    for (const d of diagnostics) {
      if (d.symbol && !editedSymbolIds.has(d.symbol) && !seenBroken.has(d.symbol)) {
        seenBroken.add(d.symbol);
        brokenCallerIds.push(d.symbol);
      }
    }
    const autoExpanded: EditableSliceItem[] = [];
    for (const id of brokenCallerIds.slice(0, 5)) {
      const sym = this.index.getSymbol(id);
      if (sym) autoExpanded.push(await this.slicer.toEditableItem(sym));
    }
    const remainingBroken = Math.max(0, brokenCallerIds.length - autoExpanded.length);

    if (diagnostics.length > 0) {
      return {
        response: {
          status: "type_errors",
          snapshot_id: snapId,
          updated,
          auto_imports_applied: autoImportsApplied,
          ambiguous_imports: ambiguousImports,
          diagnostics,
          diagnostics_truncated: diagnosticsTruncated || undefined,
          auto_expanded_callers: autoExpanded,
          remaining_broken_callers: remainingBroken,
        },
      };
    }

    const baseResponse: ApplyEditsResponse = {
      status: "ok",
      snapshot_id: snapId,
      updated,
      auto_imports_applied: autoImportsApplied,
      ambiguous_imports: ambiguousImports,
      diagnostics: [],
      auto_expanded_callers: [],
      remaining_broken_callers: 0,
    };

    if (verify === "tests" || verify === "tests_all") {
      return {
        response: baseResponse,
        pendingTests: { mode: verify, touchedAbs, editedSymbolIds },
      };
    }

    return { response: baseResponse };
  }

  async finalizeTests(
    baseResponse: ApplyEditsResponse,
    pending: PendingTestVerification
  ): Promise<ApplyEditsResponse> {
    const testResult = await this.backend.runTests(
      pending.mode,
      pending.touchedAbs,
      pending.editedSymbolIds,
      this.index,
      this.coverage
    );
    if (!testResult.passed) {
      return {
        ...baseResponse,
        status: "test_failures",
        tests: testResult,
      };
    }
    return {
      ...baseResponse,
      tests: testResult,
    };
  }

  async verifyFiles(req: VerifyRequest): Promise<VerifyResponse> {
    const { response, pendingTests } = await this.verifyFilesSyncPhase(req);
    if (!pendingTests) return response;
    return this.finalizeVerifyTests(response, pendingTests);
  }

  async verifyFilesSyncPhase(req: VerifyRequest): Promise<{
    response: VerifyResponse;
    pendingTests?: PendingTestVerification;
  }> {
    const verify = req.verify ?? "types";
    const touchedAbs: string[] = [];
    const seenAbs = new Set<string>();
    const editedSymbolIds = new Set<string>();
    const preCallerFiles = new Set<string>();

    if (req.files && req.files.length > 0) {
      for (const f of req.files) {
        if (!f || !f.trim()) continue;
        let abs: string;
        try {
          abs = toAbsPath(this.backend.rootDir, f.trim());
        } catch (err: unknown) {
          return {
            response: {
              status: "error",
              error: err instanceof Error ? err.message : String(err),
              files_checked: [],
              diagnostics: [],
              auto_expanded_callers: [],
              remaining_broken_callers: 0,
            },
          };
        }
        if (seenAbs.has(abs)) continue;
        seenAbs.add(abs);
        const rel = toPosixRel(this.backend.rootDir, abs);
        for (const sym of this.index.getFileSymbols(rel)) {
          editedSymbolIds.add(sym.id);
          for (const r of this.index.getReferencedBy(sym.id)) {
            preCallerFiles.add(toAbsPath(this.backend.rootDir, r.file));
          }
        }
        if (fs.existsSync(abs)) {
          const diskText = fs.readFileSync(abs, "utf8");
          await this.backend.notifyFileChanged(abs, diskText);
        } else {
          await this.backend.notifyFileChanged(abs);
        }
        this.coverage.invalidateFile(rel);
        touchedAbs.push(abs);
      }
      if (touchedAbs.length > 0) {
        await this.index.refreshAfterEdit(touchedAbs);
        for (const abs of touchedAbs) {
          const rel = toPosixRel(this.backend.rootDir, abs);
          for (const sym of this.index.getFileSymbols(rel)) {
            editedSymbolIds.add(sym.id);
          }
        }
      }
    }

    const filesToCheck =
      touchedAbs.length > 0
        ? await this.collectFilesToTypecheck(touchedAbs, editedSymbolIds, preCallerFiles)
        : await this.backend.getProjectFiles();

    const { diagnostics, truncated: diagnosticsTruncated } =
      await this.backend.collectDiagnostics(filesToCheck, this.index);

    const brokenCallerIds: string[] = [];
    const seenBroken = new Set<string>();
    for (const d of diagnostics) {
      if (d.symbol && !editedSymbolIds.has(d.symbol) && !seenBroken.has(d.symbol)) {
        seenBroken.add(d.symbol);
        brokenCallerIds.push(d.symbol);
      }
    }
    const autoExpanded: EditableSliceItem[] = [];
    for (const id of brokenCallerIds.slice(0, 5)) {
      const sym = this.index.getSymbol(id);
      if (sym) autoExpanded.push(await this.slicer.toEditableItem(sym));
    }
    const remainingBroken = Math.max(0, brokenCallerIds.length - autoExpanded.length);

    const filesChecked = filesToCheck.map((f) => toPosixRel(this.backend.rootDir, f));
    if (diagnostics.length > 0) {
      return {
        response: {
          status: "type_errors",
          files_checked: filesChecked,
          diagnostics,
          diagnostics_truncated: diagnosticsTruncated || undefined,
          auto_expanded_callers: autoExpanded,
          remaining_broken_callers: remainingBroken,
        },
      };
    }

    const baseResponse: VerifyResponse = {
      status: "ok",
      files_checked: filesChecked,
      diagnostics: [],
      auto_expanded_callers: [],
      remaining_broken_callers: 0,
    };

    if (verify === "tests" || verify === "tests_all") {
      return {
        response: baseResponse,
        pendingTests: { mode: verify, touchedAbs, editedSymbolIds },
      };
    }

    return { response: baseResponse };
  }

  async finalizeVerifyTests(
    baseResponse: VerifyResponse,
    pending: PendingTestVerification
  ): Promise<VerifyResponse> {
    const testResult = await this.backend.runTests(
      pending.mode,
      pending.touchedAbs,
      pending.editedSymbolIds,
      this.index,
      this.coverage
    );
    if (!testResult.passed) {
      return {
        ...baseResponse,
        status: "test_failures",
        tests: testResult,
      };
    }
    return {
      ...baseResponse,
      tests: testResult,
    };
  }

  private async collectFilesToTypecheck(
    touchedAbs: string[],
    editedSymbolIds: Set<string>,
    preEditCallerFiles: Set<string>
  ): Promise<string[]> {
    const allProjectFiles = await this.backend.getProjectFiles();
    if (allProjectFiles.length <= 60) {
      return allProjectFiles;
    }
    const checkSet = new Set<string>(touchedAbs);
    for (const f of preEditCallerFiles) checkSet.add(f);
    const hop1Ids = new Set<string>();
    for (const id of editedSymbolIds) {
      for (const r of this.index.getReferencedBy(id)) {
        checkSet.add(toAbsPath(this.backend.rootDir, r.file));
        hop1Ids.add(r.targetId);
      }
    }
    for (const id of hop1Ids) {
      for (const r of this.index.getReferencedBy(id)) {
        checkSet.add(toAbsPath(this.backend.rootDir, r.file));
      }
    }
    return Array.from(checkSet);
  }

  async refactor(req: RefactorRequest): Promise<RefactorResponse> {
    if (req.op !== "rename") {
      return {
        status: "error",
        error: `Unsupported refactor op: ${req.op}`,
        files_changed: [],
        locations_renamed: 0,
        diagnostics: [],
      };
    }

    const sym = this.index.getSymbol(req.id);
    if (!sym) {
      return {
        status: "error",
        error: `Symbol not found: ${req.id}`,
        files_changed: [],
        locations_renamed: 0,
        diagnostics: [],
      };
    }

    if (!req.new_name || !this.backend.isValidIdentifier(req.new_name, sym.file)) {
      return {
        status: "error",
        error: `Invalid identifier for new_name: ${req.new_name}`,
        files_changed: [],
        locations_renamed: 0,
        diagnostics: [],
      };
    }

    const plan = await this.backend.computeRename(sym, req.new_name);
    if (!plan.ok) {
      return {
        status: "error",
        error: plan.error ?? `Cannot rename ${req.id}`,
        files_changed: [],
        locations_renamed: 0,
        diagnostics: [],
      };
    }

    const origTexts = new Map<string, string>();
    for (const f of plan.editsByFile.keys()) {
      const diskText = fs.readFileSync(f, "utf8");
      const expectedHash = plan.expectedFileHashes?.get(f);
      const cachedText = this.backend.getFileText(f);
      const drifted =
        expectedHash !== undefined
          ? fullSha(diskText) !== expectedHash
          : cachedText !== undefined && diskText !== cachedText;
      if (drifted) {
        await this.backend.notifyFileChanged(f, diskText);
        await this.index.refreshAfterEdit([f]);
        return {
          status: "error",
          error: `File ${toPosixRel(this.backend.rootDir, f)} changed on disk since last index. Index refreshed; retry rename.`,
          files_changed: [],
          locations_renamed: 0,
          diagnostics: [],
        };
      }
      origTexts.set(f, diskText);
    }

    const preRenameCallerFiles = new Set<string>();
    for (const r of this.index.getReferencedBy(sym.id)) {
      preRenameCallerFiles.add(toAbsPath(this.backend.rootDir, r.file));
    }

    const snapId = `snap_${++this.snapshotSeq}`;
    const snapFiles = new Map<string, SnapshotFileEntry>();
    const changedAbs: string[] = [];

    for (const [f, spans] of plan.editsByFile) {
      const origText = origTexts.get(f)!;
      const sorted = [...spans].sort((a, b) => b.start - a.start);
      let next = origText;
      for (const s of sorted) {
        next = next.slice(0, s.start) + s.replacement + next.slice(s.end);
      }
      fs.writeFileSync(f, next, "utf8");
      snapFiles.set(f, {
        existed: true,
        preEditText: origText,
        postEditHash: fullSha(next),
      });
      await this.backend.notifyFileChanged(f, next);
      changedAbs.push(f);
    }

    this.pushSnapshot({ id: snapId, createdAt: Date.now(), files: snapFiles });
    await this.index.refreshAfterEdit(changedAbs);
    for (const f of changedAbs) {
      this.coverage.invalidateFile(toPosixRel(this.backend.rootDir, f));
    }
    const newIdPrefix = sym.id.includes(".")
      ? sym.id.slice(0, sym.id.lastIndexOf(".") + 1) + req.new_name
      : `${sym.file}::${req.new_name}`;
    const renameCheckFiles = await this.collectFilesToTypecheck(
      changedAbs,
      new Set([sym.id, newIdPrefix]),
      preRenameCallerFiles
    );
    const { diagnostics, truncated: diagnosticsTruncated } =
      await this.backend.collectDiagnostics(renameCheckFiles, this.index);

    return {
      status: diagnostics.length === 0 ? "ok" : "error",
      error: diagnostics.length > 0 ? `${diagnostics.length} type error(s) after rename` : undefined,
      snapshot_id: snapId,
      files_changed: changedAbs.map((f) => toPosixRel(this.backend.rootDir, f)),
      locations_renamed: plan.totalLocations,
      diagnostics,
      diagnostics_truncated: diagnosticsTruncated || undefined,
    };
  }

  async undo(req: UndoRequest): Promise<UndoResponse> {
    if (this.snapshots.length === 0) {
      return { status: "error", error: "No snapshots available to undo", restored_files: [] };
    }

    const snapIdx = req.snapshot_id
      ? this.snapshots.findIndex((s) => s.id === req.snapshot_id)
      : this.snapshots.length - 1;
    if (snapIdx < 0) {
      return {
        status: "error",
        error: `Snapshot not found: ${req.snapshot_id}`,
        restored_files: [],
      };
    }

    const snap = this.snapshots[snapIdx];
    const conflicts: string[] = [];

    if (!req.force) {
      for (const [abs, entry] of snap.files) {
        const currentText = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
        if (fullSha(currentText) !== entry.postEditHash) {
          conflicts.push(toPosixRel(this.backend.rootDir, abs));
        }
      }
      if (conflicts.length > 0) {
        return {
          status: "conflict",
          error:
            "Files were modified externally since this snapshot. Pass force: true to overwrite.",
          restored_files: [],
          conflicts,
        };
      }
    }

    const restoredAbs: string[] = [];
    for (const [abs, entry] of snap.files) {
      if (entry.existed) {
        fs.writeFileSync(abs, entry.preEditText, "utf8");
        await this.backend.notifyFileChanged(abs, entry.preEditText);
      } else if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        await this.backend.notifyFileChanged(abs);
      }
      restoredAbs.push(abs);
    }

    this.snapshots.splice(snapIdx, 1);
    this.persistSnapshots();
    await this.index.refreshAfterEdit(restoredAbs);

    return {
      status: "ok",
      restored_files: restoredAbs.map((f) => toPosixRel(this.backend.rootDir, f)),
    };
  }

  private pushSnapshot(snap: UndoSnapshot): void {
    this.snapshots.push(snap);
    if (this.snapshots.length > this.maxSnapshots) {
      this.snapshots.shift();
    }
    this.persistSnapshots();
  }

  private persistSnapshots(): void {
    try {
      ensureSecureStateDir(path.dirname(this.snapshotStorePath));
      const serialized = {
        seq: this.snapshotSeq,
        snapshots: this.snapshots.map((s) => ({
          id: s.id,
          createdAt: s.createdAt,
          files: Array.from(s.files.entries()),
        })),
      };
      const tmp = `${this.snapshotStorePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(serialized), { encoding: "utf8", mode: 0o600 });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // best-effort
      }
      fs.renameSync(tmp, this.snapshotStorePath);
    } catch {
      // Best-effort persistence
    }
  }

  private loadPersistedSnapshots(): void {
    try {
      if (!fs.existsSync(this.snapshotStorePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.snapshotStorePath, "utf8")) as {
        seq?: number;
        snapshots?: Array<{
          id: string;
          createdAt: number;
          files: Array<[string, SnapshotFileEntry]>;
        }>;
      };
      if (typeof raw.seq === "number") this.snapshotSeq = raw.seq;
      if (Array.isArray(raw.snapshots)) {
        this.snapshots = raw.snapshots.slice(-this.maxSnapshots).map((s) => ({
          id: s.id,
          createdAt: s.createdAt,
          files: new Map(s.files),
        }));
      }
    } catch {
      // Ignore corrupt snapshot file
    }
  }
}

/**
 * Safe whitespace-normalized fallback for op="patch" when exact substring match fails
 * due to indentation or trailing-space differences. Succeeds ONLY when there is a
 * single unique line-trimmed match inside `code`, preserving the original indentation.
 */
function findUniqueWhitespaceNormalizedMatch(
  code: string,
  target: string,
  replacement: string
):
  | { status: "ok"; start: number; end: number; replacement: string }
  | { status: "ambiguous" }
  | { status: "none" } {
  const tLines = target.split("\n");
  const tTrimmed = tLines.map((l) => l.trim());
  if (tTrimmed.every((l) => l.length === 0)) return { status: "none" };

  // Build line offsets in code
  const cLines = code.split("\n");
  if (tLines.length > cLines.length) return { status: "none" };
  const lineStarts: number[] = new Array(cLines.length);
  let off = 0;
  for (let i = 0; i < cLines.length; i++) {
    lineStarts[i] = off;
    off += cLines[i].length + 1;
  }

  let matchIdx = -1;
  const maxStart = cLines.length - tLines.length;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    for (let k = 0; k < tLines.length; k++) {
      if (cLines[i + k].trim() !== tTrimmed[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      if (matchIdx >= 0) return { status: "ambiguous" };
      matchIdx = i;
    }
  }

  if (matchIdx < 0) return { status: "none" };

  const spanStart = lineStarts[matchIdx];
  const lastIdx = matchIdx + tLines.length - 1;
  const spanEnd = lineStarts[lastIdx] + cLines[lastIdx].length;

  // Adjust replacement indentation by the indent delta of the first non-empty line
  const firstNonEmptyOffset = tTrimmed.findIndex((l) => l.length > 0);
  const codeIndent =
    cLines[matchIdx + firstNonEmptyOffset].match(/^[ \t]*/)?.[0] ?? "";
  const targetIndent =
    tLines[firstNonEmptyOffset].match(/^[ \t]*/)?.[0] ?? "";

  let adjusted = replacement;
  if (codeIndent !== targetIndent) {
    const rLines = replacement.split("\n");
    adjusted = rLines
      .map((line) => {
        if (line.trim().length === 0) return line;
        if (targetIndent.length > 0 && line.startsWith(targetIndent)) {
          return codeIndent + line.slice(targetIndent.length);
        }
        return codeIndent + line.trimStart();
      })
      .join("\n");
  }

  return { status: "ok", start: spanStart, end: spanEnd, replacement: adjusted };
}

/**
 * Returns the closest 5-line window inside `code` matching `target` tokens so the LLM
 * can immediately fix a failed patch without spending an extra expand(body) turn.
 */
function findClosestSnippetHint(code: string, target: string, startLine: number): string {
  const tokens = Array.from(
    new Set((target.match(/[A-Za-z0-9_$]{2,}/g) ?? []).map((t) => t.toLowerCase()))
  );
  if (tokens.length === 0) return "";
  const lines = code.split("\n");
  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (lower.includes(tok)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx < 0 || bestScore === 0) return "";
  const lo = Math.max(0, bestIdx - 2);
  const hi = Math.min(lines.length - 1, bestIdx + 3);
  const out: string[] = [];
  for (let i = lo; i <= hi; i++) {
    out.push(`  L${startLine + i}: ${lines[i]}`);
  }
  return out.join("\n");
}
