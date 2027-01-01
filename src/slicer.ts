import fs from "node:fs";
import path from "node:path";
import { LanguageBackend } from "./backend.js";
import { GitCouplingIndex } from "./git-coupling.js";
import { SymbolIndex } from "./indexer.js";
import {
  CallerSummaryItem,
  CoChangedItem,
  ContractSliceItem,
  EditableSliceItem,
  ExpandRequest,
  IndexedSymbol,
  SkeletonSliceItem,
  SliceRequest,
  SliceResponse,
  SymbolKind,
  TestFileHint,
  TypeSliceItem,
} from "./types.js";
import {
  createWorkspaceIgnoreMatcher,
  deduplicateScopeBlocks,
  estimateTokens,
  globToRegExp,
  toAbsPath,
  tokenizeForSearch,
  toPosixRel,
  WORKSPACE_IGNORED_DIRS,
} from "./util.js";

const TYPE_KINDS = new Set<SymbolKind>(["interface", "trait", "type", "enum", "struct", "class"]);
const IMPLEMENTABLE_KINDS = new Set<SymbolKind>(["interface", "trait"]);
const CONTAINER_KINDS = new Set<SymbolKind>(["class", "struct", "interface", "namespace", "module"]);

export class Slicer {
  constructor(
    private backend: LanguageBackend,
    private index: SymbolIndex,
    private gitCoupling?: GitCouplingIndex
  ) {}

  async buildSlice(req: SliceRequest): Promise<SliceResponse> {
    // Cap compact slices at 2150 tokens (~8.6KB) so MCP clients return 100% inline without spilling to disk
    const rawBudget = Math.max(req.budget ?? 2150, 400);
    const budget = req.format === "json" ? rawBudget : Math.min(rawBudget, 2150);
    const excludeSet = new Set<string>(req.exclude_ids ?? []);
    const seedIds: string[] = [];
    const seenSeeds = new Set<string>();

    if (req.seeds) {
      for (const s of req.seeds) {
        if (this.index.getSymbol(s) && !seenSeeds.has(s) && !excludeSet.has(s)) {
          seedIds.push(s);
          seenSeeds.add(s);
        }
      }
    }

    let fileFilter: ((relFile: string) => boolean) | undefined;
    if (req.file && req.file.trim().length > 0) {
      const f = req.file.trim().replace(/^\.\//, "");
      if (f.includes("*") || f.includes("?")) {
        const re = globToRegExp(f);
        fileFilter = (rel) => re.test(rel);
      } else {
        const fLower = f.toLowerCase();
        fileFilter = (rel) => {
          const rLower = rel.toLowerCase();
          return rLower === fLower || rLower.endsWith("/" + fLower);
        };
      }
    }

    if (req.query) {
      const hits = this.index.searchHybrid(req.query, 24, fileFilter);
      // Deprioritize generated/mirror dirs (deno/, fixtures/, examples/, benchmarks/) so primary source files win seed slots
      const isSecondaryMirror = (rel: string) =>
        /^(deno|fixtures|examples|benchmarks|docs)\//.test(rel) ||
        /\/(deno|fixtures|examples|benchmarks)\//.test(rel);
      hits.sort((a, b) => {
        const sa = this.index.getSymbol(a.id);
        const sb = this.index.getSymbol(b.id);
        const aSec = sa && isSecondaryMirror(sa.file) ? 1 : 0;
        const bSec = sb && isSecondaryMirror(sb.file) ? 1 : 0;
        return aSec - bSec;
      });
      for (const h of hits) {
        if (!seenSeeds.has(h.id) && !excludeSet.has(h.id) && seedIds.length < 8) {
          seedIds.push(h.id);
          seenSeeds.add(h.id);
        }
      }
    } else if (fileFilter && seedIds.length === 0) {
      const matching = this.index
        .getAllSymbols()
        .filter((s) => fileFilter!(s.file) && !excludeSet.has(s.id) && s.kind !== "test")
        .sort((a, b) => this.index.getPageRank(b.id) - this.index.getPageRank(a.id));
      for (const s of matching.slice(0, 8)) {
        if (!seenSeeds.has(s.id)) {
          seedIds.push(s.id);
          seenSeeds.add(s.id);
        }
      }
    }

    let targetIds = (await this.computeConnectedTargets(seedIds, new Set(req.seeds ?? []))).filter(
      (id) => !excludeSet.has(id)
    );

    const explicitSeeds = new Set<string>(req.seeds ?? []);
    const collectTargetedParents = (ids: string[]): Set<string> => {
      const parents = new Set<string>();
      for (const id of ids) {
        const sym = this.index.getSymbol(id);
        if (sym?.parentId) parents.add(sym.parentId);
      }
      return parents;
    };

    let targetedParents = collectTargetedParents(targetIds);
    if (targetedParents.size > 0) {
      targetIds = targetIds.filter((id) => explicitSeeds.has(id) || !targetedParents.has(id));
    }

    const callerAddedSet = new Set<string>();
    if (req.include_callers) {
      const seenT = new Set(targetIds);
      const topSeedCallers: string[] = [];
      let addedCallers = 0;
      for (let sIdx = 0; sIdx < seedIds.length; sIdx++) {
        const sId = seedIds[sIdx];
        const refs = [...this.index.getReferencedBy(sId)].sort((a, b) => {
          const sa = this.index.getSymbol(a.targetId);
          const sb = this.index.getSymbol(b.targetId);
          const aTest = sa?.kind === "test" || this.backend.isTestFile(a.file) ? 1 : 0;
          const bTest = sb?.kind === "test" || this.backend.isTestFile(b.file) ? 1 : 0;
          return aTest - bTest;
        });
        for (const r of refs) {
          if (addedCallers >= 8) break;
          if (targetedParents.has(r.targetId)) continue;
          if (!seenT.has(r.targetId)) {
            seenT.add(r.targetId);
            callerAddedSet.add(r.targetId);
            const addedSym = this.index.getSymbol(r.targetId);
            if (addedSym?.parentId) targetedParents.add(addedSym.parentId);
            const isTestCaller = addedSym?.kind === "test" || this.backend.isTestFile(r.file);
            if (sIdx < 2 && !isTestCaller && topSeedCallers.length < 4) {
              topSeedCallers.push(r.targetId);
            } else {
              targetIds.push(r.targetId);
            }
            addedCallers++;
          }
        }
      }
      if (topSeedCallers.length > 0) {
        const insertAt = Math.min(2, targetIds.length);
        targetIds.splice(insertAt, 0, ...topSeedCallers);
      }
      targetedParents = collectTargetedParents(targetIds);
      if (targetedParents.size > 0) {
        targetIds = targetIds.filter((id) => explicitSeeds.has(id) || !targetedParents.has(id));
      }
    }

    const editableBudget = Math.floor(budget * 0.72);
    const queryTerms = req.query
      ? Array.from(new Set(tokenizeForSearch(req.query))).filter((t) => t.length >= 3)
      : [];

    const editable: EditableSliceItem[] = [];
    const editableSet = new Set<string>();
    const skeletons: SkeletonSliceItem[] = [];
    const skeletonSet = new Set<string>();
    const overflowContracts: ContractSliceItem[] = [];
    const plannedTargetSet = new Set<string>(targetIds);
    const shownScopeStateByFile = new Map<
      string,
      { blocks: Set<string>; imports: Set<string> }
    >();
    let usedTokens = 0;

    // Tier 1: Editable targets (with automatic AST skeletonization for oversized containers
    // and query-focused intra-symbol folding for giant functions/methods)
    let tier1Used = 0;
    let tier1Lines = 0;
    // Keep default slices under ~240 total lines (<10KB) so MCP clients return inline without spilling to disk
    const maxTier1Lines = Math.max(190, Math.floor(budget / 12));
    const isSoleExplicitSeed = (id: string) =>
      explicitSeeds.size === 1 && explicitSeeds.has(id) && targetIds.length === 1;

    for (const id of targetIds) {
      const sym = this.index.getSymbol(id);
      if (!sym) continue;

      const lineCount = sym.endLine - sym.startLine + 1;
      const children = CONTAINER_KINDS.has(sym.kind) ? this.index.getChildren(sym.id) : [];
      if (
        children.length > 0 &&
        !isSoleExplicitSeed(id) &&
        (lineCount > 70 || estimateTokens(sym.code) > editableBudget * 0.6)
      ) {
        const skelText = this.buildContainerSkeleton(sym, children);
        const skelCost = estimateTokens(skelText) + 15;
        const skelLines = skelText.split("\n").length;
        if (
          (tier1Used + skelCost <= editableBudget && tier1Lines + skelLines <= maxTier1Lines) ||
          (editable.length === 0 && skeletons.length === 0)
        ) {
          skeletons.push({
            id: sym.id,
            kind: sym.kind,
            file: sym.file,
            lines: [sym.startLine, sym.endLine],
            skeleton: skelText,
          });
          skeletonSet.add(id);
          tier1Used += skelCost;
          tier1Lines += skelLines;
        } else {
          overflowContracts.push({
            id: sym.id,
            kind: sym.kind,
            signature: `${sym.signature} /* L${sym.startLine}-${sym.endLine}, ${children.length} members; expand outline */`,
          });
        }
        continue;
      }

      // Fast pre-check before extracting enclosing scope for non-foldable symbols that cannot fit
      let preFoldedCode: string | undefined;
      if (!isSoleExplicitSeed(id) && lineCount >= 35) {
        const commentPrefix = this.backend.getLineCommentPrefix(sym.file);
        const branchFolded = foldRepetitiveBranches(
          sym.code,
          sym.startLine,
          queryTerms,
          commentPrefix,
          sym.file
        );
        if (branchFolded.length < sym.code.length * 0.85) {
          preFoldedCode = branchFolded;
        }
      }
      const candidateCode = preFoldedCode ?? sym.code;
      const candidateLines = preFoldedCode ? preFoldedCode.split("\n").length : lineCount;
      if (editable.length > 0 && lineCount <= 155) {
        const minCost = estimateTokens(candidateCode) + 20;
        const minLines = candidateLines + 2;
        if (tier1Used + minCost > editableBudget || tier1Lines + minLines > maxTier1Lines) {
          overflowContracts.push({
            id: sym.id,
            kind: sym.kind,
            signature: `${sym.signature} /* L${sym.startLine}-${sym.endLine}, ~${minCost}tok; expand body */`,
          });
          continue;
        }
      }

      const item = await this.toEditableItem(sym, plannedTargetSet);
      if (preFoldedCode) {
        item.code = preFoldedCode;
      }
      let effectiveScope = "";
      if (item.enclosing_scope) {
        const state = shownScopeStateByFile.get(item.file) ?? {
          blocks: new Set<string>(),
          imports: new Set<string>(),
        };
        effectiveScope = deduplicateScopeBlocks(
          item.enclosing_scope,
          new Set(state.blocks),
          new Set(state.imports)
        );
      }
      let cost = estimateTokens(item.code) + estimateTokens(effectiveScope) + 20;
      let itemLines =
        item.code.split("\n").length + (effectiveScope ? effectiveScope.split("\n").length + 1 : 0) + 2;

      // Query-focused intra-symbol folding for giant functions (>155L, or >100L when exceeding budget).
      // Never double-fold already branch-folded code (which would drift line numbers); only fall back
      // to foldLargeSymbolCode on original sym.code if preFoldedCode still exceeds remaining budget.
      const remainingTier1 = editableBudget - tier1Used;
      const needsLargeFold =
        !isSoleExplicitSeed(id) &&
        (!preFoldedCode ||
          cost > remainingTier1 ||
          tier1Lines + itemLines > maxTier1Lines) &&
        (lineCount > 155 || (lineCount > 100 && cost > remainingTier1)) &&
        (cost > remainingTier1 ||
          cost > Math.floor(editableBudget * 0.6) ||
          tier1Lines + itemLines > maxTier1Lines);
      if (needsLargeFold) {
        const commentPrefix = this.backend.getLineCommentPrefix(sym.file);
        const folded = foldLargeSymbolCode(
          sym.code,
          sym.startLine,
          sym.id,
          sym.file,
          queryTerms,
          commentPrefix
        );
        const foldedCost = estimateTokens(folded) + estimateTokens(effectiveScope) + 20;
        const foldedLines =
          folded.split("\n").length + (effectiveScope ? effectiveScope.split("\n").length + 1 : 0) + 2;
        if (
          foldedCost < cost &&
          (editable.length === 0 ||
            (tier1Used + foldedCost <= editableBudget && tier1Lines + foldedLines <= maxTier1Lines))
        ) {
          item.code = folded;
          cost = foldedCost;
          itemLines = foldedLines;
        }
      }

      if (editable.length > 0 && (tier1Used + cost > editableBudget || tier1Lines + itemLines > maxTier1Lines)) {
        // Don't break — smaller high-value targets may still fit; record as contract so LLM sees it exists
        overflowContracts.push({
          id: sym.id,
          kind: sym.kind,
          signature: `${sym.signature} /* L${sym.startLine}-${sym.endLine}, ~${cost}tok; expand body */`,
        });
        continue;
      }
      if (item.enclosing_scope) {
        let state = shownScopeStateByFile.get(item.file);
        if (!state) {
          state = { blocks: new Set<string>(), imports: new Set<string>() };
          shownScopeStateByFile.set(item.file, state);
        }
        const novel = deduplicateScopeBlocks(item.enclosing_scope, state.blocks, state.imports);
        item.enclosing_scope = novel.length > 0 ? novel : undefined;
      }
      editable.push(item);
      editableSet.add(id);
      tier1Used += cost;
      tier1Lines += itemLines;
    }
    usedTokens += tier1Used;

    // Tier 2: Referenced types (depth 1, 20-line cap)
    const maxTotalLines = Math.max(240, Math.floor(budget / 10));
    let totalLines = tier1Lines + 6;
    const typesBudget = Math.max(
      Math.floor(budget * 0.15),
      Math.floor(Math.max(0, budget - usedTokens) * 0.4)
    );
    const types: TypeSliceItem[] = [];
    const seenTypes = new Set<string>();
    let tier2Used = 0;
    let addedParentStructs = 0;
    for (const id of editableSet) {
      const edSym = this.index.getSymbol(id);
      const typeCandidates: string[] = [];
      // Include non-test parent struct/enum of primary seeds (max 2, auto-truncated to 20L below)
      // so methods on RequestHeader/ResponseHeader/Stats expose their struct fields on Turn 2
      // without dumping giant caller structs into ## TYPES.
      if (edSym?.parentId && seenSeeds.has(id) && addedParentStructs < 2) {
        const pSym = this.index.getSymbol(edSym.parentId);
        if (
          pSym &&
          !this.backend.isTestFile(pSym.file) &&
          (pSym.kind === "struct" || pSym.kind === "enum")
        ) {
          typeCandidates.push(edSym.parentId);
          addedParentStructs++;
        }
      }
      for (const tId of this.index.getUsedTypes(id)) {
        typeCandidates.push(tId);
      }
      for (const tId of typeCandidates) {
        if (seenTypes.has(tId) || editableSet.has(tId) || skeletonSet.has(tId) || excludeSet.has(tId)) continue;
        const tSym = this.index.getSymbol(tId);
        if (!tSym || !TYPE_KINDS.has(tSym.kind) || this.backend.isTestFile(tSym.file)) continue;
        seenTypes.add(tId);
        const commentPrefix = this.backend.getLineCommentPrefix(tSym.file);
        const compactTypeCode = stripLeadingDocComments(tSym.code);
        const { code, truncated } = truncateLines(compactTypeCode, 20, tSym.id, commentPrefix);
        const cost = estimateTokens(code) + 10;
        const tLines = code.split("\n").length + 1;
        if (
          tier2Used + cost > typesBudget ||
          usedTokens + tier2Used + cost > budget ||
          totalLines + tLines > maxTotalLines
        ) {
          continue;
        }
        types.push({ id: tSym.id, code, truncated });
        tier2Used += cost;
        totalLines += tLines;
      }
    }
    usedTokens += tier2Used;

    // Tier 3: 1-hop callee contracts (signatures only) + non-caller overflowed target contracts
    const calleesBudget = Math.max(
      Math.floor(budget * 0.12),
      Math.floor(Math.max(0, budget - usedTokens) * 0.45)
    );
    const callees: ContractSliceItem[] = [];
    const seenCallees = new Set<string>();
    const editableCallerIds = new Set<string>();
    for (const id of editableSet) {
      for (const r of this.index.getReferencedBy(id)) {
        editableCallerIds.add(r.targetId);
      }
    }
    let tier3Used = 0;
    for (const ov of overflowContracts) {
      // Never duplicate symbols already in ## TYPES and never leak callers into ## CALLEES
      if (
        seenCallees.has(ov.id) ||
        editableSet.has(ov.id) ||
        skeletonSet.has(ov.id) ||
        seenTypes.has(ov.id) ||
        callerAddedSet.has(ov.id) ||
        (editableCallerIds.has(ov.id) && !seenSeeds.has(ov.id))
      ) {
        continue;
      }
      const cost = estimateTokens(ov.signature) + 10;
      if (tier3Used + cost > calleesBudget || usedTokens + tier3Used + cost > budget || totalLines + 1 > maxTotalLines) continue;
      seenCallees.add(ov.id);
      callees.push(ov);
      tier3Used += cost;
      totalLines += 1;
    }
    for (const id of editableSet) {
      for (const refId of this.index.getReferences(id)) {
        if (seenCallees.has(refId) || editableSet.has(refId) || skeletonSet.has(refId) || seenTypes.has(refId) || excludeSet.has(refId)) continue;
        const rSym = this.index.getSymbol(refId);
        if (!rSym || rSym.kind === "test") continue;
        seenCallees.add(refId);
        const cost = estimateTokens(rSym.signature) + 10;
        if (tier3Used + cost > calleesBudget || usedTokens + tier3Used + cost > budget || totalLines + 1 > maxTotalLines) continue;
        callees.push({ id: rSym.id, kind: rSym.kind, signature: rSym.signature });
        tier3Used += cost;
        totalLines += 1;
      }
    }
    usedTokens += tier3Used;

    // Tier 4: Linked tests (up to 2 most-specific, ranked & pre-filtered before scope extraction)
    const testsBudget = Math.max(
      Math.floor(budget * 0.08),
      Math.floor(Math.max(0, budget - usedTokens) * 0.5)
    );
    const tests: EditableSliceItem[] = [];
    const seenTests = new Set<string>();
    let tier4Used = 0;

    const editableBaseNames = new Set<string>();
    for (const ed of editable) {
      const base = path.basename(ed.file).replace(/\.(ts|tsx|mts|cts|go|rs)$/, "").toLowerCase();
      if (base.length >= 2) editableBaseNames.add(base);
      // Also extract symbol-name tokens (e.g. ZodString -> "string", RequestHeader -> "header")
      // so repos with types.ts + __tests__/string.test.ts find their exact test file!
      const symPart = ed.id.split("::")[1] ?? "";
      for (const tok of tokenizeForSearch(symPart)) {
        if (tok.length >= 4 && !["test", "tests", "types", "index", "parse", "check", "error"].includes(tok)) {
          editableBaseNames.add(tok);
        }
      }
    }

    const candidateTests: Array<{ sym: IndexedSymbol; sameBase: boolean; refCount: number; lineCount: number }> = [];
    for (const id of editableSet) {
      for (const testId of this.index.getTestedBy(id)) {
        if (seenTests.has(testId) || editableSet.has(testId)) continue;
        const testSym = this.index.getSymbol(testId);
        if (!testSym) continue;
        seenTests.add(testId);
        const testBase = path.basename(testSym.file).toLowerCase();
        let sameBase = false;
        for (const b of editableBaseNames) {
          if (testBase.startsWith(b + ".") || testBase.startsWith(b + "_")) {
            sameBase = true;
            break;
          }
        }
        candidateTests.push({
          sym: testSym,
          sameBase,
          refCount: this.index.getReferences(testId).length,
          lineCount: testSym.endLine - testSym.startLine + 1,
        });
      }
    }

    // Prefer same-module unit tests (fewest refs, concise length) and cap scanned candidates
    candidateTests.sort(
      (a, b) =>
        Number(b.sameBase) - Number(a.sameBase) ||
        a.refCount - b.refCount ||
        a.lineCount - b.lineCount
    );

    const testFiles = this.collectTestFileHints(editable, editableBaseNames, candidateTests);

    for (const cand of candidateTests.slice(0, 20)) {
      if (tests.length >= 2) break;
      const testSym = cand.sym;
      const minCost = estimateTokens(testSym.code) + 20;
      const minLines = cand.lineCount + 2;
      if (
        usedTokens + tier4Used + minCost > budget ||
        totalLines + minLines > maxTotalLines ||
        (tests.length > 0 && tier4Used + minCost > testsBudget)
      ) {
        continue;
      }
      const item = await this.toEditableItem(testSym);
      const cost = estimateTokens(item.code) + estimateTokens(item.enclosing_scope ?? "") + 20;
      const tLines =
        item.code.split("\n").length +
        (item.enclosing_scope ? item.enclosing_scope.split("\n").length + 1 : 0) +
        2;
      if (
        usedTokens + tier4Used + cost > budget ||
        totalLines + tLines > maxTotalLines ||
        (tests.length > 0 && tier4Used + cost > testsBudget)
      ) {
        continue;
      }
      tests.push(item);
      tier4Used += cost;
      totalLines += tLines;
    }
    usedTokens += tier4Used;

    // Tier 5: Callers summary (capped at 5 per editable symbol, using merged callers for accurate counts)
    const callersBudget = Math.max(Math.floor(budget * 0.05), Math.max(0, budget - usedTokens));
    const callers: CallerSummaryItem[] = [];
    let tier5Used = 0;
    for (const id of editableSet) {
      const sym = this.index.getSymbol(id);
      if (!sym || sym.kind === "test") continue;
      const merged = (await this.getMergedCallers(id)).filter((r) => {
        if (r.id && editableSet.has(r.id)) return false;
        if (r.id && this.index.getSymbol(r.id)?.kind === "test") return false;
        if (!r.id && this.backend.isTestFile(r.file)) return false;
        return true;
      });
      if (merged.length === 0) continue;
      const sample = merged.slice(0, 5).map((r) => ({
        id: r.id ?? `${r.file}:${r.line}`,
        file: r.file,
        line: r.line,
      }));
      const item: CallerSummaryItem = {
        id,
        callers_count: merged.length,
        sample,
        truncated: merged.length > 5,
      };
      const cost = estimateTokens(JSON.stringify(item));
      if (
        callers.length > 0 &&
        (tier5Used + cost > callersBudget || usedTokens + tier5Used + cost > budget)
      ) {
        break;
      }
      callers.push(item);
      tier5Used += cost;
    }
    usedTokens += tier5Used;

    // Optional Git co-change hints
    const coChanged: CoChangedItem[] = [];
    if (this.gitCoupling?.isReady()) {
      const seenFiles = new Set<string>();
      for (const item of editable) {
        if (seenFiles.has(item.file)) continue;
        seenFiles.add(item.file);
        const rel = this.gitCoupling.getCoChanged(item.file, 3, 2);
        if (rel.length > 0) {
          coChanged.push({ source_file: item.file, related: rel });
        }
      }
    }

    return {
      budget,
      estimated_tokens: usedTokens,
      seeds: seedIds,
      editable,
      skeletons: skeletons.length > 0 ? skeletons : undefined,
      types,
      callees,
      tests,
      test_files: testFiles.length > 0 ? testFiles : undefined,
      callers,
      co_changed: coChanged.length > 0 ? coChanged : undefined,
    };
  }

  private collectTestFileHints(
    editable: EditableSliceItem[],
    editableBaseNames: Set<string>,
    candidateTests: Array<{ sym: IndexedSymbol; sameBase: boolean; refCount: number; lineCount: number }>
  ): TestFileHint[] {
    const hints: TestFileHint[] = [];
    const seenFiles = new Set<string>();

    // 1. Inline test modules / #[test] functions inside editable files (e.g. Rust `#[cfg(test)] mod tests`)
    for (const ed of editable) {
      if (seenFiles.has(ed.file) || hints.length >= 4) continue;
      const fileSyms = this.index.getFileSymbols(ed.file);
      const inlineTests = fileSyms.filter((s) => s.kind === "test");
      const testMod = fileSyms.find(
        (s) => s.kind === "module" && (s.name === "tests" || s.name === "test")
      );
      if (testMod || inlineTests.length > 0) {
        const abs = toAbsPath(this.backend.rootDir, ed.file);
        const text = this.backend.getFileText(abs);
        const totalLines = text ? text.split("\n").length : ed.lines[1];
        if (testMod) {
          const tailStart = Math.max(testMod.startLine, testMod.endLine - 40);
          hints.push({
            file: ed.file,
            total_lines: totalLines,
            hint: `inline ${testMod.id} L${testMod.startLine}-${testMod.endLine} (${inlineTests.length} tests, tail: L${tailStart}-${testMod.endLine})`,
          });
        } else {
          const minL = Math.min(...inlineTests.map((t) => t.startLine));
          const maxL = Math.max(...inlineTests.map((t) => t.endLine));
          hints.push({
            file: ed.file,
            total_lines: totalLines,
            hint: `${inlineTests.length} inline tests L${minL}-${maxL}`,
          });
        }
        seenFiles.add(ed.file);
      }
    }

    // 2. Companion test files (from linked tests + basename match in workspace test files)
    const companionRelPaths: string[] = [];
    for (const c of candidateTests) {
      if (!seenFiles.has(c.sym.file) && !companionRelPaths.includes(c.sym.file)) {
        companionRelPaths.push(c.sym.file);
      }
    }
    if (companionRelPaths.length < 3 && editableBaseNames.size > 0) {
      const allTests = this.backend.discoverTestFiles();
      const scored: Array<{ rel: string; exact: boolean }> = [];
      for (const abs of allTests) {
        const rel = toPosixRel(this.backend.rootDir, abs);
        if (
          seenFiles.has(rel) ||
          companionRelPaths.includes(rel) ||
          /^(deno|fixtures|examples|benchmarks)\//.test(rel)
        ) {
          continue;
        }
        const base = path.posix.basename(rel).toLowerCase();
        const stem = base.replace(/\.(test|spec)\.(ts|tsx|mts|cts)$/, "").replace(/_test\.(go|rs)$/, "");
        for (const eb of editableBaseNames) {
          if (stem === eb) {
            scored.push({ rel, exact: true });
            break;
          }
          if (
            base.startsWith(eb + ".") ||
            base.startsWith(eb + "_") ||
            base.includes("_" + eb + ".") ||
            base.includes("_" + eb + "_")
          ) {
            scored.push({ rel, exact: false });
            break;
          }
        }
      }
      scored.sort((a, b) => Number(b.exact) - Number(a.exact) || a.rel.length - b.rel.length);
      for (const s of scored) {
        if (companionRelPaths.length >= 4) break;
        companionRelPaths.push(s.rel);
      }
    }

    for (const rel of companionRelPaths) {
      if (hints.length >= 4 || seenFiles.has(rel)) break;
      const abs = toAbsPath(this.backend.rootDir, rel);
      let text = this.backend.getFileText(abs);
      if (text === undefined && fs.existsSync(abs)) {
        try {
          text = fs.readFileSync(abs, "utf8");
        } catch {
          continue;
        }
      }
      if (!text) continue;
      const totalLines = text.split("\n").length;
      const tailStart = Math.max(1, totalLines - 40);
      hints.push({
        file: rel,
        total_lines: totalLines,
        hint: `tail: L${tailStart}-${totalLines}`,
      });
      seenFiles.add(rel);
    }

    return hints;
  }

  private buildContainerSkeleton(sym: IndexedSymbol, children: IndexedSymbol[]): string {
    const comment = this.backend.getLineCommentPrefix(sym.file);
    const isPy = sym.file.endsWith(".py");
    const isEndBlock = sym.file.endsWith(".rb") || sym.file.endsWith(".rake") || sym.file.endsWith(".lua");
    const header = isPy
      ? `${sym.signature}:`
      : isEndBlock
        ? sym.signature
        : `${sym.signature} {`;
    const lines: string[] = [header];
    const sorted = [...children].sort((a, b) => a.startLine - b.startLine);
    const cap = 45;
    for (const c of sorted.slice(0, cap)) {
      lines.push(`  ${c.signature}  ${comment} ${c.id} (L${c.startLine}-${c.endLine})`);
    }
    if (sorted.length > cap) {
      lines.push(`  ${comment} +${sorted.length - cap} more members; expand(mode="outline", ids=["${sym.id}"])`);
    }
    if (isEndBlock) {
      lines.push("end");
    } else if (!isPy) {
      lines.push("}");
    }
    return lines.join("\n");
  }

  private buildOutline(req: ExpandRequest): unknown {
    const limit = Math.min(req.limit ?? 45, 55);
    const offset = req.offset ?? 0;

    if (req.ids && req.ids.length > 0) {
      const items = req.ids
        .map((id) => this.index.getSymbol(id))
        .filter((s): s is IndexedSymbol => !!s)
        .map((sym) => {
          const children = this.index
            .getChildren(sym.id)
            .sort((a, b) => a.startLine - b.startLine);
          const sliced = children.slice(offset, offset + limit);
          return {
            id: sym.id,
            kind: sym.kind,
            file: sym.file,
            lines: [sym.startLine, sym.endLine] as [number, number],
            signature: sym.signature,
            total_members: children.length,
            members: sliced.map((c) => ({
              id: c.id,
              kind: c.kind,
              lines: [c.startLine, c.endLine] as [number, number],
              signature: c.signature,
            })),
          };
        });
      return { mode: "outline", scope: "symbols", items };
    }

    if (req.file) {
      const abs = toAbsPath(this.backend.rootDir, req.file);
      const rel = toPosixRel(this.backend.rootDir, abs);
      const allSyms = this.index
        .getFileSymbols(rel)
        .sort((a, b) => a.startLine - b.startLine);
      const sliced = allSyms.slice(offset, offset + limit);
      return {
        mode: "outline",
        scope: "file",
        file: rel,
        total_symbols: allSyms.length,
        offset,
        symbols: sliced.map((s) => ({
          id: s.id,
          kind: s.kind,
          parentId: s.parentId,
          lines: [s.startLine, s.endLine] as [number, number],
          signature: s.signature,
        })),
      };
    }

    // Workspace-wide RepoMap: top PageRank-ranked non-test symbols grouped by file
    const ranked = this.index
      .getAllSymbols()
      .filter((s) => s.kind !== "test" && !this.backend.isTestFile(s.file))
      .map((s) => ({ sym: s, pr: this.index.getPageRank(s.id) }))
      .sort((a, b) => b.pr - a.pr)
      .slice(offset, offset + limit);
    return {
      mode: "outline",
      scope: "workspace",
      total_symbols: this.index.getAllSymbols().length,
      offset,
      symbols: ranked.map(({ sym }) => ({
        id: sym.id,
        kind: sym.kind,
        file: sym.file,
        lines: [sym.startLine, sym.endLine] as [number, number],
        signature: sym.signature,
      })),
    };
  }

  async expand(req: ExpandRequest): Promise<unknown> {
    if (req.mode === "outline") {
      return this.buildOutline(req);
    }

    if (req.mode === "raw") {
      let targetFile = req.file;
      let anchorSym: IndexedSymbol | undefined;
      if (!targetFile && req.ids && req.ids.length > 0) {
        anchorSym = this.index.getSymbol(req.ids[0]);
        targetFile = anchorSym?.file ?? req.ids[0].split("::")[0];
      }
      if (!targetFile) return { error: "file is required for mode='raw'" };
      const abs = toAbsPath(this.backend.rootDir, targetFile);
      if (!fs.existsSync(abs)) return { error: `File not found: ${targetFile}` };
      const lines = fs.readFileSync(abs, "utf8").split("\n");
      const total = lines.length;
      let rawStart: number;
      let rawEnd: number;
      if (req.range) {
        rawStart = req.range[0] < 0 ? total + req.range[0] + 1 : req.range[0];
        rawEnd = req.range[1] < 0 ? total + req.range[1] + 1 : req.range[1];
      } else if (anchorSym) {
        rawStart = Math.max(1, anchorSym.startLine - 5);
        rawEnd = Math.min(total, anchorSym.endLine + 5);
      } else {
        rawStart = 1;
        rawEnd = Math.min(80, total);
      }
      const start = Math.max(rawStart - 1, 0);
      const end = Math.min(Math.max(rawEnd, start + 1), total);
      return {
        file: toPosixRel(this.backend.rootDir, abs),
        range: [start + 1, end],
        total_lines: total,
        content: lines.slice(start, end).join("\n"),
      };
    }

    if (req.mode === "grep") {
      if (!req.query) return { error: "query is required for mode='grep'" };
      return this.grepWorkspace(req.query, req.glob ?? req.file, req.limit ?? 30, req.context);
    }

    if (req.mode === "path") {
      if (!req.from || !req.to) {
        return { error: "from and to symbol IDs are required for mode='path'" };
      }
      const res = this.index.findShortestPath(req.from, req.to, req.max_depth ?? 6);
      return {
        ...res,
        nodes: res.path.map((id) => {
          const s = this.index.getSymbol(id);
          return s ? { id: s.id, kind: s.kind, signature: s.signature } : { id };
        }),
      };
    }

    const ids = req.ids ?? [];
    if (req.mode === "body") {
      const syms = ids
        .map((id) => this.index.getSymbol(id))
        .filter((s): s is IndexedSymbol => !!s);
      const omitSet = new Set(syms.map((s) => s.id));
      const rawItems = await Promise.all(syms.map((s) => this.toEditableItem(s, omitSet)));
      // Deduplicate enclosing_scope across items from the same file right at the source
      // so both compact and JSON consumers avoid N× repeated imports/class headers.
      const seenScopeByFile = new Map<string, { blocks: Set<string>; imports: Set<string> }>();
      let items = rawItems.map((it) => {
        if (!it.enclosing_scope) return it;
        let state = seenScopeByFile.get(it.file);
        if (!state) {
          state = { blocks: new Set<string>(), imports: new Set<string>() };
          seenScopeByFile.set(it.file, state);
        }
        const novel = deduplicateScopeBlocks(it.enclosing_scope, state.blocks, state.imports);
        return { ...it, enclosing_scope: novel.length > 0 ? novel : undefined };
      });
      // Prevent MCP spill-to-disk (>9.2KB) when expanding giant (>160L) methods alongside others
      const totalChars = items.reduce(
        (acc, it) => acc + it.code.length + (it.enclosing_scope?.length ?? 0) + 80,
        0
      );
      if (totalChars > 9200) {
        items = items.map((it) => {
          const lineCount = it.lines[1] - it.lines[0] + 1;
          if (lineCount <= 160) return it;
          const commentPrefix = this.backend.getLineCommentPrefix(it.file);
          return {
            ...it,
            code: foldLargeSymbolCode(it.code, it.lines[0], it.id, it.file, [], commentPrefix),
          };
        });
      }
      return { items };
    }

    if (req.mode === "contract") {
      return {
        items: ids
          .map((id) => this.index.getSymbol(id))
          .filter((s): s is IndexedSymbol => !!s)
          .map((s) => ({ id: s.id, kind: s.kind, signature: s.signature })),
      };
    }

    if (req.mode === "types") {
      return {
        items: ids
          .map((id) => this.index.getSymbol(id))
          .filter((s): s is IndexedSymbol => !!s)
          .map((s) => ({ id: s.id, code: s.code, sha: s.sha })),
      };
    }

    if (req.mode === "callers") {
      const limit = req.limit ?? 20;
      const offset = req.offset ?? 0;
      const results = await Promise.all(
        ids.map(async (id) => {
          const callers = await this.getMergedCallers(id);
          return {
            id,
            total: callers.length,
            offset,
            items: callers.slice(offset, offset + limit),
          };
        })
      );
      return { results };
    }

    return { error: `Unknown expand mode: ${req.mode}` };
  }

  

  async toEditableItem(
    sym: IndexedSymbol,
    omitLocalSymbolIds?: Set<string>
  ): Promise<EditableSliceItem> {
    const rawScope = await this.backend.extractEnclosingScope(
      sym,
      this.index,
      omitLocalSymbolIds
    );
    return {
      id: sym.id,
      kind: sym.kind,
      file: sym.file,
      lines: [sym.startLine, sym.endLine],
      sha: sym.sha,
      enclosing_scope: rawScope ? compactEnclosingScope(rawScope) : undefined,
      code: sym.code,
    };
  }

  private async getMergedCallers(
    id: string
  ): Promise<Array<{ id?: string; file: string; line: number }>> {
    const sym = this.index.getSymbol(id);
    if (!sym) return [];
    const seen = new Set<string>();
    const out: Array<{ id?: string; file: string; line: number }> = [];

    for (const r of this.index.getReferencedBy(id)) {
      const key = `${r.file}:${r.line}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ id: r.targetId, file: r.file, line: r.line });
      }
    }

    for (const extra of await this.backend.findAdditionalCallers(sym, this.index)) {
      const key = `${extra.file}:${extra.line}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(extra);
      }
    }

    out.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        (a.id ?? "").localeCompare(b.id ?? "")
    );
    return out;
  }

  private async computeConnectedTargets(
    seedIds: string[],
    explicitSeeds: Set<string> = new Set()
  ): Promise<string[]> {
    const ordered: string[] = [...seedIds];
    const seen = new Set<string>(seedIds);

    for (const sId of seedIds) {
      const sym = this.index.getSymbol(sId);
      if (!sym) continue;
      if (IMPLEMENTABLE_KINDS.has(sym.kind)) {
        for (const implId of await this.backend.findImplementations(sym, this.index, 3)) {
          if (!seen.has(implId)) {
            seen.add(implId);
            ordered.push(implId);
          }
        }
      }
      // Thin-wrapper callee promotion (query-discovered seeds only): if a seed is a tiny wrapper
      // (<=30 total lines and <=14 non-comment body lines, e.g. VisitAll -> All), promote up to 2
      // direct same-file callees immediately after the wrapper so they aren't starved by later seeds.
      const totalL = sym.endLine - sym.startLine + 1;
      const bodyL =
        totalL <= 30
          ? sym.code
              .split("\n")
              .filter((l) => {
                const t = l.trim();
                return t.length > 0 && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*");
              }).length
          : totalL;
      if (!explicitSeeds.has(sId) && totalL <= 30 && bodyL <= 14 && sym.kind !== "test") {
        let promoted = 0;
        let insertAt = ordered.indexOf(sId) + 1;
        for (const refId of this.index.getReferences(sId)) {
          if (promoted >= 2) break;
          if (seen.has(refId)) continue;
          const rSym = this.index.getSymbol(refId);
          if (
            rSym &&
            rSym.file === sym.file &&
            rSym.kind !== "test" &&
            !CONTAINER_KINDS.has(rSym.kind) &&
            this.index.getReferencedBy(refId).length <= 35
          ) {
            seen.add(refId);
            ordered.splice(insertAt, 0, refId);
            insertAt++;
            promoted++;
          }
        }
      }
    }

    for (let i = 0; i < seedIds.length; i++) {
      const a = seedIds[i];
      const aNeighbors = new Set([
        ...this.index.getReferences(a),
        ...this.index.getReferencedBy(a).map((r) => r.targetId),
      ]);
      for (let j = i + 1; j < seedIds.length; j++) {
        const b = seedIds[j];
        if (aNeighbors.has(b)) continue;
        const bNeighbors = new Set([
          ...this.index.getReferences(b),
          ...this.index.getReferencedBy(b).map((r) => r.targetId),
        ]);
        for (const bridge of aNeighbors) {
          if (bNeighbors.has(bridge) && !seen.has(bridge)) {
            const bSym = this.index.getSymbol(bridge);
            // Skip high-fan-in generic utility hubs (e.g. ForEach, Parse, logger) as bridges
            if (bSym && bSym.kind !== "test" && this.index.getReferencedBy(bridge).length <= 12) {
              seen.add(bridge);
              ordered.push(bridge);
              break;
            }
          }
        }
      }
    }

    // Personalized PageRank neighbor expansion: pull up to 2 tightly coupled non-test
    // architectural neighbors (e.g. dispatchers/readers of shared state) that have strong
    // bidirectional graph affinity to the seed set.
    if (seedIds.length >= 2) {
      const ppr = this.index.computePersonalizedPageRank(
        seedIds.map((id, idx) => ({ id, score: 1 / (idx + 1) })),
        8,
        0.35
      );
      const candidates = Array.from(ppr.entries())
        .filter(([id, score]) => {
          if (seen.has(id) || score < 0.08) return false;
          const s = this.index.getSymbol(id);
          if (!s || s.kind === "test" || this.backend.isTestFile(s.file)) return false;
          if (CONTAINER_KINDS.has(s.kind) && s.endLine - s.startLine > 70) return false;
          return true;
        })
        .sort((a, b) => b[1] - a[1]);
      let addedPpr = 0;
      for (const [candId] of candidates) {
        if (addedPpr >= 2) break;
        seen.add(candId);
        ordered.push(candId);
        addedPpr++;
      }
    }

    return ordered;
  }

  private grepWorkspace(
    query: string,
    globFilter?: string,
    limit = 30,
    contextLines?: number
  ): {
    query: string;
    matches: Array<{
      file: string;
      line: number;
      symbol?: string;
      text: string;
      before?: string[];
      after?: string[];
    }>;
    truncated: boolean;
  } {
    const rawMatches: Array<{
      file: string;
      line: number;
      symbol?: string;
      text: string;
      lines: string[];
      lineIdx: number;
    }> = [];
    const lowerQuery = query.toLowerCase();
    let queryRegex: RegExp | undefined;
    if (/[\\.*+?^${}()|[\]]/.test(query)) {
      try {
        queryRegex = new RegExp(query, "i");
      } catch {
        queryRegex = undefined;
      }
    }
    const globRegex = globFilter ? globToRegExp(globFilter) : undefined;
    const isIgnored = createWorkspaceIgnoreMatcher(this.backend.rootDir);

    const dirPriority = (name: string): number => {
      const n = name.toLowerCase();
      if (n === "src" || n === "crates" || n === "pkg" || n === "internal" || n === "cmd" || n === "app") return 0;
      if (n === "deno" || n === "docs" || n === "examples" || n === "benchmarks" || n === "fixtures" || n === "tests" || n === "__tests__") return 2;
      return 1;
    };

    let truncated = false;
    const walk = (dir: string) => {
      if (truncated) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? 1 : -1;
        return dirPriority(a.name) - dirPriority(b.name) || a.name.localeCompare(b.name);
      });
      for (const e of entries) {
        if (truncated) return;
        if (WORKSPACE_IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        const rel = toPosixRel(this.backend.rootDir, full);
        if (isIgnored(rel, e.isDirectory())) continue;
        if (e.isDirectory()) {
          if (fs.existsSync(path.join(full, ".git"))) continue;
          walk(full);
        } else if (e.isFile()) {
          if (globRegex && !globRegex.test(rel)) continue;
          try {
            let text = this.backend.isSourceFile(rel)
              ? this.backend.getFileText(full)
              : undefined;
            if (text === undefined) {
              const stat = fs.statSync(full);
              if (stat.size > 512 * 1024) continue;
              text = fs.readFileSync(full, "utf8");
            }
            if (text.includes("\0")) continue;
            const lines = text.split("\n");
            let offset = 0;
            const hasIndexedSyms = this.index.getFileSymbols(rel).length > 0;
            const isSingleFileGlob = !!globFilter && !globFilter.includes("*") && !globFilter.includes("?");
            const maxPerFile = isSingleFileGlob ? limit : Math.min(limit, 6);
            let fileHits = 0;
            for (let i = 0; i < lines.length; i++) {
              const lineText = lines[i];
              const hit = queryRegex
                ? queryRegex.test(lineText)
                : lineText.toLowerCase().includes(lowerQuery);
              if (hit) {
                const enc = hasIndexedSyms
                  ? this.index.findEnclosingSymbol(rel, offset)
                  : undefined;
                rawMatches.push({
                  file: rel,
                  line: i + 1,
                  symbol: enc?.id,
                  text: lineText.trimEnd().slice(0, 180),
                  lines,
                  lineIdx: i,
                });
                fileHits++;
                if (rawMatches.length >= limit) {
                  truncated = true;
                  return;
                }
                if (fileHits >= maxPerFile) {
                  break;
                }
              }
              offset += lineText.length + 1;
            }
          } catch {
            // ignore unreadable files
          }
        }
      }
    };

    walk(this.backend.rootDir);

    // Auto-include ±2 verbatim context lines when there are <=10 hits (or explicit context > 0)
    // while keeping total output well under ~7KB so MCP never spills to disk.
    const ctx =
      contextLines !== undefined
        ? Math.max(0, Math.min(5, Math.floor(contextLines)))
        : rawMatches.length <= 10
          ? 2
          : 0;

    let charBudget = 6800;
    const matches = rawMatches.map((m) => {
      if (ctx > 0 && charBudget > 300) {
        const beforeStart = Math.max(0, m.lineIdx - ctx);
        const afterEnd = Math.min(m.lines.length - 1, m.lineIdx + ctx);
        const before = m.lines.slice(beforeStart, m.lineIdx).map((l) => l.trimEnd().slice(0, 160));
        const after = m.lines.slice(m.lineIdx + 1, afterEnd + 1).map((l) => l.trimEnd().slice(0, 160));
        const cost =
          m.text.length +
          before.reduce((a, s) => a + s.length + 8, 0) +
          after.reduce((a, s) => a + s.length + 8, 0) +
          60;
        if (cost <= charBudget) {
          charBudget -= cost;
          return {
            file: m.file,
            line: m.line,
            symbol: m.symbol,
            text: m.text,
            before,
            after,
          };
        }
      }
      return {
        file: m.file,
        line: m.line,
        symbol: m.symbol,
        text: m.text.trim(),
      };
    });

    return { query, matches, truncated };
  }
}

function compactEnclosingScope(scope: string): string {
  const lines = scope.split("\n");
  if (lines.length <= 10) return scope;
  // Collapse multi-line import/use blocks so verbose Rust/TS/Go imports don't starve editable bodies
  const blocks = scope.split(/\n\n+/);
  const outBlocks: string[] = [];
  let totalLines = 0;
  for (const block of blocks) {
    const bLines = block.split("\n");
    const first = bLines[0]?.trim() ?? "";
    const isImportBlock =
      first.startsWith("use ") ||
      first.startsWith("import ") ||
      first.startsWith("from ") ||
      first.startsWith("#include");
    if (isImportBlock && bLines.length > 4) {
      // Collapse multi-line statement into compact lines (max 4 lines)
      const collapsed = block
        .replace(/\{\s*\n\s*/g, "{ ")
        .replace(/\n\s*\}/g, " }")
        .replace(/,\s*\n\s*/g, ", ")
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      const kept = collapsed.slice(0, 4).map((l) => (l.length > 140 ? l.slice(0, 137) + "..." : l));
      outBlocks.push(kept.join("\n"));
      totalLines += kept.length;
    } else if (totalLines + bLines.length <= 12) {
      outBlocks.push(block);
      totalLines += bLines.length;
    } else {
      const remain = Math.max(2, 12 - totalLines);
      outBlocks.push(bLines.slice(0, remain).join("\n"));
      totalLines += remain;
    }
  }
  return outBlocks.join("\n\n");
}

function stripLeadingDocComments(code: string): string {
  const trimmed = code.trimStart();
  if (trimmed.startsWith("/**") || trimmed.startsWith("/*")) {
    const endIdx = trimmed.indexOf("*/");
    if (endIdx >= 0) {
      const rest = trimmed.slice(endIdx + 2).trimStart();
      if (rest.length > 0) return rest;
    }
  }
  const lines = code.split("\n");
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === "" || t.startsWith("//")) i++;
    else break;
  }
  return i > 0 && i < lines.length ? lines.slice(i).join("\n") : code;
}

function truncateLines(
  code: string,
  maxLines: number,
  id: string,
  commentPrefix: string
): { code: string; truncated: boolean } {
  const lines = code.split("\n");
  if (lines.length <= maxLines) return { code, truncated: false };
  const remaining = lines.length - maxLines;
  return {
    code:
      lines.slice(0, maxLines).join("\n") +
      `\n${commentPrefix} +${remaining} lines; expand(["${id}"], "types")`,
    truncated: true,
  };
}

/**
 * Query-focused intra-symbol folding for giant functions/methods (>90 lines).
 * Preserves head (signature + setup), tail (final else/return), and ±4-line
 * windows around lines matching query terms, while folding irrelevant middle
 * branches so the symbol fits inside the slice budget and remains directly
 * patchable on all visible lines.
 */
function foldLargeSymbolCode(
  code: string,
  startLine: number,
  id: string,
  file: string,
  queryTerms: string[],
  commentPrefix: string
): string {
  const lines = code.split("\n");
  const n = lines.length;
  if (n <= 90) return code;

  const keep = new Uint8Array(n);
  const headEnd = Math.min(20, n);
  const tailStart = Math.max(headEnd, n - 18);
  for (let i = 0; i < headEnd; i++) keep[i] = 1;
  for (let i = tailStart; i < n; i++) keep[i] = 1;

  if (queryTerms.length > 0) {
    const scored: Array<{ idx: number; score: number }> = [];
    for (let i = headEnd; i < tailStart; i++) {
      const lower = lines[i].toLowerCase();
      let score = 0;
      for (const term of queryTerms) {
        if (lower.includes(term)) score++;
      }
      if (score > 0) scored.push({ idx: i, score });
    }
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const chosen: number[] = [];
    for (const cand of scored) {
      if (chosen.length >= 4) break;
      if (chosen.some((c) => Math.abs(c - cand.idx) < 12)) continue;
      chosen.push(cand.idx);
      const lo = Math.max(headEnd, cand.idx - 9);
      const hi = Math.min(tailStart - 1, cand.idx + 9);
      for (let j = lo; j <= hi; j++) keep[j] = 1;
    }
  }

  // Never fold tiny gaps (< 8 lines)
  let i = 0;
  while (i < n) {
    if (keep[i] === 1) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && keep[j] === 0) j++;
    if (j - i < 8) {
      for (let k = i; k < j; k++) keep[k] = 1;
    }
    i = j;
  }

  const out: string[] = [];
  i = 0;
  while (i < n) {
    if (keep[i] === 1) {
      out.push(lines[i]);
      i++;
    } else {
      let j = i;
      while (j < n && keep[j] === 0) j++;
      const lStart = startLine + i;
      const lEnd = startLine + j - 1;
      const hint =
        n > 150
          ? `expand(mode="raw", file="${file}", range=[${lStart}, ${lEnd}])`
          : `expand(["${id}"], "body")`;
      out.push(
        `  ${commentPrefix} ... L${lStart}-L${lEnd} folded (${j - i} lines; patch visible lines or ${hint})`
      );
      i = j;
    }
  }
  return out.join("\n");
}

/**
 * Structural Switch/Branch/Table Exemplar Compression:
 * Detects repetitive:
 *  - `if (...) { ... } else if (...) { ... }` chains (TS/JS/Go/Rust/C/Java)
 *  - `switch` / `case` chains (TS/JS/Go/C/Java)
 *  - Rust `match` arms
 *  - Long repetitive object/map/array literal tables (>25 entries)
 * ALWAYS keeps exact verbatim first 2 + query-matching + last entries/arms so
 * `edit_file` exact-match never fails, collapsing middle runs into a 1-line
 * summary listing collapsed labels and exact original line numbers.
 */
export function foldRepetitiveBranches(
  code: string,
  startLine: number,
  queryTerms: string[],
  commentPrefix: string,
  file = ""
): string {
  const lines = code.split("\n");
  if (lines.length < 35) return code;

  const isRust = file.endsWith(".rs");
  const lowerTerms = queryTerms.map((t) => t.toLowerCase()).filter((t) => t.length >= 2);

  interface Arm {
    idx: number;
    label: string;
  }
  interface ChainCandidate {
    kind: "branch" | "table";
    indent: string;
    arms: Arm[];
    endIdx: number; // exclusive end of the last arm's span (or lines.length)
  }

  const indentOf = (line: string): number => {
    let n = 0;
    while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
    return n;
  };
  const isIgnorableLine = (trimmed: string): boolean =>
    trimmed.length === 0 ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#");

  // Split raw arm hits at the same indent into contiguous chains (no line dedenting strictly below indent)
  const splitContiguous = (
    rawArms: Arm[],
    indentLen: number,
    minArms: number,
    kind: "branch" | "table",
    indent: string
  ): ChainCandidate[] => {
    if (rawArms.length < minArms) return [];
    const chains: ChainCandidate[] = [];
    let cur: Arm[] = [rawArms[0]];
    for (let k = 1; k < rawArms.length; k++) {
      const prev = rawArms[k - 1].idx;
      const next = rawArms[k].idx;
      let broken = false;
      for (let i = prev + 1; i < next; i++) {
        const trimmed = lines[i].trim();
        if (isIgnorableLine(trimmed)) continue;
        if (indentOf(lines[i]) < indentLen) {
          broken = true;
          break;
        }
      }
      if (broken) {
        if (cur.length >= minArms) {
          chains.push({ kind, indent, arms: cur, endIdx: lines.length });
        }
        cur = [rawArms[k]];
      } else {
        cur.push(rawArms[k]);
      }
    }
    if (cur.length >= minArms) {
      chains.push({ kind, indent, arms: cur, endIdx: lines.length });
    }
    return chains;
  };

  const candidates: ChainCandidate[] = [];

  // 1. `switch` / `case` chains
  const caseByIndent = new Map<string, Arm[]>();
  const caseRe = /^(\s*)case\s+([^:]+):/;
  for (let i = 0; i < lines.length; i++) {
    const m = caseRe.exec(lines[i]);
    if (!m) continue;
    const indent = m[1];
    const label = m[2].trim().slice(0, 32);
    if (!label) continue;
    let arr = caseByIndent.get(indent);
    if (!arr) {
      arr = [];
      caseByIndent.set(indent, arr);
    }
    arr.push({ idx: i, label });
  }
  for (const [indent, raw] of caseByIndent) {
    candidates.push(...splitContiguous(raw, indent.length, 5, "branch", indent));
  }

  // 2. `if (...) { ... } else if (...) { ... }` chains (supports `} else if`, `else if`, Go/Rust no-paren)
  const elseIfByIndent = new Map<string, Arm[]>();
  const elseIfRe = /^(\s*)(?:\}\s*)?else\s+if\b\s*(?:\(([^)]+)\)|([^{]+))/;
  for (let i = 0; i < lines.length; i++) {
    const m = elseIfRe.exec(lines[i]);
    if (!m) continue;
    const indent = m[1];
    const label = (m[2] ?? m[3] ?? "").trim().slice(0, 32);
    if (!label) continue;
    let arr = elseIfByIndent.get(indent);
    if (!arr) {
      arr = [];
      elseIfByIndent.set(indent, arr);
    }
    arr.push({ idx: i, label });
  }
  for (const [indent, raw] of elseIfByIndent) {
    candidates.push(...splitContiguous(raw, indent.length, 5, "branch", indent));
  }

  // 3. Rust `match` arms
  if (isRust) {
    const matchByIndent = new Map<string, Arm[]>();
    const matchArmRe = /^(\s*)([^/\s][^=]*?)\s*=>/;
    for (let i = 0; i < lines.length; i++) {
      const m = matchArmRe.exec(lines[i]);
      if (!m) continue;
      const indent = m[1];
      const pat = m[2].trim();
      if (!pat || pat.startsWith("//") || pat.startsWith("/*")) continue;
      let arr = matchByIndent.get(indent);
      if (!arr) {
        arr = [];
        matchByIndent.set(indent, arr);
      }
      arr.push({ idx: i, label: pat.slice(0, 32) });
    }
    for (const [indent, raw] of matchByIndent) {
      for (const ch of splitContiguous(raw, indent.length, 5, "branch", indent)) {
        // Verify a `match ` keyword appears above the first arm at a strictly smaller indent
        const firstIdx = ch.arms[0].idx;
        let hasMatch = false;
        for (let i = firstIdx - 1; i >= Math.max(0, firstIdx - 12); i--) {
          const trimmed = lines[i].trim();
          if (isIgnorableLine(trimmed)) continue;
          if (indentOf(lines[i]) < indent.length) {
            if (/\bmatch\b/.test(trimmed)) hasMatch = true;
            break;
          }
        }
        if (hasMatch) candidates.push(ch);
      }
    }
  }

  // 4. Long repetitive object/map/array literal tables (>25 entries)
  const tableByIndent = new Map<string, Arm[]>();
  const entryKeyRe = /^(\s*)(?:(["'`][^"'`]{1,36}["'`]|[A-Za-z0-9_.-]{1,32})\s*:|(\(&?\[["'`][^"'`]{1,32}["'`]|["'`][^"'`]{1,32}["'`]|\{[^}]{1,32}))/;
  const closerOnlyRe = /^\s*[\]})]+[,;]?\s*$/;
  const keywordStartRe = /^(?:if|else|for|while|switch|case|default|return|const|let|var|func|fn|type|struct|class|interface|pub|import|export|break|continue|goto)\b/;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (isIgnorableLine(trimmed) || closerOnlyRe.test(rawLine) || keywordStartRe.test(trimmed)) {
      continue;
    }
    const m = entryKeyRe.exec(rawLine);
    if (!m) continue;
    const indent = m[1];
    if (indent.length === 0) continue;
    const rawLabel = (m[2] ?? m[3] ?? "").replace(/^[(&\[{"'`]+/, "").replace(/["'`\]]+$/, "").trim();
    const label = rawLabel.slice(0, 28);
    if (!label) continue;
    let arr = tableByIndent.get(indent);
    if (!arr) {
      arr = [];
      tableByIndent.set(indent, arr);
    }
    arr.push({ idx: i, label });
  }
  for (const [indent, raw] of tableByIndent) {
    for (const ch of splitContiguous(raw, indent.length, 26, "table", indent)) {
      // Verify an opening bracket/brace/paren appears above the first entry at smaller indent
      const firstIdx = ch.arms[0].idx;
      let hasOpener = false;
      for (let i = firstIdx - 1; i >= Math.max(0, firstIdx - 6); i--) {
        const trimmed = lines[i].trim();
        if (isIgnorableLine(trimmed)) continue;
        if (indentOf(lines[i]) < indent.length) {
          if (/[\[{(=]\s*$/.test(trimmed) || /[\[{]/.test(trimmed)) hasOpener = true;
          break;
        }
      }
      if (hasOpener) candidates.push(ch);
    }
  }

  if (candidates.length === 0) return code;

  // Select non-overlapping chains covering the most lines (minimum span 10 lines)
  const sorted = candidates
    .map((c) => ({
      c,
      lo: c.arms[0].idx,
      hi: c.arms[c.arms.length - 1].idx,
    }))
    .filter((x) => x.hi - x.lo >= 10)
    .sort((a, b) => b.hi - b.lo - (a.hi - a.lo));

  const selected: Array<{ c: ChainCandidate; lo: number; hi: number }> = [];
  for (const cand of sorted) {
    if (selected.some((s) => !(cand.hi < s.lo || cand.lo > s.hi))) continue;
    selected.push(cand);
  }
  if (selected.length === 0) return code;
  selected.sort((a, b) => a.lo - b.lo);

  const out: string[] = [];
  let cursor = 0;

  for (const { c: best } of selected) {
    const arms = best.arms;
    // Keep arms: first 2, last 1, and any arm whose body matches a discriminating query term
    // (ignore query terms that appear in >=40% of middle arms, e.g. `ZodIssueCode` or `string`)
    const keepArm = new Set<number>([0, 1, arms.length - 1]);
    if (lowerTerms.length > 0 && arms.length > 3) {
      const midCount = arms.length - 3;
      const armTexts: string[] = [];
      for (let a = 2; a < arms.length - 1; a++) {
        armTexts.push(lines.slice(arms[a].idx, arms[a + 1].idx).join("\n").toLowerCase());
      }
      const maxHitArms = Math.max(2, Math.floor(midCount * 0.4));
      const discriminatingTerms = lowerTerms.filter((t) => {
        let hits = 0;
        for (const txt of armTexts) {
          if (txt.includes(t)) hits++;
        }
        return hits > 0 && hits <= maxHitArms;
      });
      if (discriminatingTerms.length > 0) {
        for (let idx = 0; idx < armTexts.length; idx++) {
          const txt = armTexts[idx];
          if (discriminatingTerms.some((t) => txt.includes(t))) {
            keepArm.add(idx + 2);
          }
        }
      }
    }

    // Don't split fallthrough `case A:\ncase B:` groups where a kept arm has 0 body lines
    if (best.kind === "branch") {
      for (let a = 0; a < arms.length - 1; a++) {
        if (keepArm.has(a) && arms[a + 1].idx === arms[a].idx + 1) {
          keepArm.add(a + 1);
        }
      }
    }

    let a = 0;
    const noun = best.kind === "table" ? "similar entries" : "similar branches";
    while (a < arms.length - 1) {
      if (keepArm.has(a)) {
        const nextStart = arms[a + 1].idx;
        for (let i = cursor; i < nextStart; i++) out.push(lines[i]);
        cursor = nextStart;
        a++;
      } else {
        // Collapse contiguous run of unkept arms (only if >= 2 arms to avoid pointless 1-arm folds)
        let b = a;
        const labels: string[] = [];
        while (b < arms.length - 1 && !keepArm.has(b)) {
          labels.push(arms[b].label);
          b++;
        }
        const runStart = arms[a].idx;
        const runEnd = arms[b].idx;
        if (labels.length < 2 || runEnd - runStart < 4) {
          for (let i = cursor; i < runEnd; i++) out.push(lines[i]);
        } else {
          for (let i = cursor; i < runStart; i++) out.push(lines[i]);
          const sample =
            labels.slice(0, 6).join(", ") + (labels.length > 6 ? `, +${labels.length - 6}` : "");
          out.push(
            `${best.indent}${commentPrefix} ... ${labels.length} ${noun} (${sample}) L${startLine + runStart}-L${startLine + runEnd - 1}`
          );
        }
        cursor = runEnd;
        a = b;
      }
    }
  }
  for (let i = cursor; i < lines.length; i++) out.push(lines[i]);
  return out.join("\n");
}
