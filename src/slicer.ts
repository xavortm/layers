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
  ReadSymbolRequest,
  SliceRequest,
  SliceResponse,
  SymbolKind,
  TypeSliceItem,
} from "./types.js";
import {
  deduplicateScopeBlocks,
  estimateTokens,
  globToRegExp,
  toAbsPath,
  toPosixRel,
  WORKSPACE_IGNORED_DIRS,
} from "./util.js";

const TYPE_KINDS = new Set<SymbolKind>(["interface", "trait", "type", "enum", "struct", "class"]);
const IMPLEMENTABLE_KINDS = new Set<SymbolKind>(["interface", "trait"]);

export class Slicer {
  constructor(
    private backend: LanguageBackend,
    private index: SymbolIndex,
    private gitCoupling?: GitCouplingIndex
  ) {}

  async buildSlice(req: SliceRequest): Promise<SliceResponse> {
    const budget = Math.max(req.budget ?? 2200, 400);
    const seedIds: string[] = [];
    const seenSeeds = new Set<string>();

    if (req.seeds) {
      for (const s of req.seeds) {
        if (this.index.getSymbol(s) && !seenSeeds.has(s)) {
          seedIds.push(s);
          seenSeeds.add(s);
        }
      }
    }

    if (req.query) {
      const hits = this.index.searchHybrid(req.query, 8);
      for (const h of hits) {
        if (!seenSeeds.has(h.id) && seedIds.length < 6) {
          seedIds.push(h.id);
          seenSeeds.add(h.id);
        }
      }
    }

    let targetIds = await this.computeConnectedTargets(seedIds);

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

    if (req.include_callers) {
      const seenT = new Set(targetIds);
      let addedCallers = 0;
      for (const sId of seedIds) {
        for (const r of this.index.getReferencedBy(sId)) {
          if (addedCallers >= 6) break;
          if (targetedParents.has(r.targetId)) continue;
          if (!seenT.has(r.targetId)) {
            seenT.add(r.targetId);
            targetIds.push(r.targetId);
            const addedSym = this.index.getSymbol(r.targetId);
            if (addedSym?.parentId) targetedParents.add(addedSym.parentId);
            addedCallers++;
          }
        }
      }
      targetedParents = collectTargetedParents(targetIds);
      if (targetedParents.size > 0) {
        targetIds = targetIds.filter((id) => explicitSeeds.has(id) || !targetedParents.has(id));
      }
    }

    const editableBudget = Math.floor(budget * 0.6);

    const editable: EditableSliceItem[] = [];
    const editableSet = new Set<string>();
    const plannedTargetSet = new Set<string>(targetIds);
    const shownScopeStateByFile = new Map<
      string,
      { blocks: Set<string>; imports: Set<string> }
    >();
    let usedTokens = 0;

    // Tier 1: Editable targets
    let tier1Used = 0;
    for (const id of targetIds) {
      const sym = this.index.getSymbol(id);
      if (!sym) continue;
      const item = await this.toEditableItem(sym, plannedTargetSet);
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
      const cost = estimateTokens(item.code) + estimateTokens(effectiveScope) + 20;
      if (editable.length > 0 && tier1Used + cost > editableBudget) break;
      if (item.enclosing_scope) {
        let state = shownScopeStateByFile.get(item.file);
        if (!state) {
          state = { blocks: new Set<string>(), imports: new Set<string>() };
          shownScopeStateByFile.set(item.file, state);
        }
        deduplicateScopeBlocks(item.enclosing_scope, state.blocks, state.imports);
      }
      editable.push(item);
      editableSet.add(id);
      tier1Used += cost;
    }
    usedTokens += tier1Used;

    // Tier 2: Referenced types (depth 1, 25-line cap)
    const typesBudget = Math.max(
      Math.floor(budget * 0.15),
      Math.floor(Math.max(0, budget - usedTokens) * 0.4)
    );
    const types: TypeSliceItem[] = [];
    const seenTypes = new Set<string>();
    let tier2Used = 0;
    for (const id of editableSet) {
      for (const tId of this.index.getUsedTypes(id)) {
        if (seenTypes.has(tId) || editableSet.has(tId)) continue;
        const tSym = this.index.getSymbol(tId);
        if (!tSym || !TYPE_KINDS.has(tSym.kind)) continue;
        seenTypes.add(tId);
        const commentPrefix = this.backend.getLineCommentPrefix(tSym.file);
        const { code, truncated } = truncateLines(tSym.code, 25, tSym.id, commentPrefix);
        const cost = estimateTokens(code) + 10;
        if (tier2Used + cost > typesBudget || usedTokens + tier2Used + cost > budget) continue;
        types.push({ id: tSym.id, code, truncated });
        tier2Used += cost;
      }
    }
    usedTokens += tier2Used;

    // Tier 3: 1-hop callee contracts (signatures only)
    const calleesBudget = Math.max(
      Math.floor(budget * 0.12),
      Math.floor(Math.max(0, budget - usedTokens) * 0.45)
    );
    const callees: ContractSliceItem[] = [];
    const seenCallees = new Set<string>();
    let tier3Used = 0;
    for (const id of editableSet) {
      for (const refId of this.index.getReferences(id)) {
        if (seenCallees.has(refId) || editableSet.has(refId) || seenTypes.has(refId)) continue;
        const rSym = this.index.getSymbol(refId);
        if (!rSym || rSym.kind === "test") continue;
        seenCallees.add(refId);
        const cost = estimateTokens(rSym.signature) + 10;
        if (tier3Used + cost > calleesBudget || usedTokens + tier3Used + cost > budget) continue;
        callees.push({ id: rSym.id, kind: rSym.kind, signature: rSym.signature });
        tier3Used += cost;
      }
    }
    usedTokens += tier3Used;

    // Tier 4: Linked tests (up to 2 most-specific)
    const testsBudget = Math.max(
      Math.floor(budget * 0.08),
      Math.floor(Math.max(0, budget - usedTokens) * 0.5)
    );
    const tests: EditableSliceItem[] = [];
    const seenTests = new Set<string>();
    let tier4Used = 0;
    for (const id of editableSet) {
      for (const testId of this.index.getTestedBy(id)) {
        if (seenTests.has(testId) || editableSet.has(testId) || tests.length >= 2) continue;
        const testSym = this.index.getSymbol(testId);
        if (!testSym) continue;
        seenTests.add(testId);
        const item = await this.toEditableItem(testSym);
        const cost = estimateTokens(item.code) + estimateTokens(item.enclosing_scope ?? "") + 20;
        if (
          usedTokens + tier4Used + cost > budget ||
          (tests.length > 0 && tier4Used + cost > testsBudget)
        ) {
          continue;
        }
        tests.push(item);
        tier4Used += cost;
      }
    }
    usedTokens += tier4Used;

    // Tier 5: Callers summary (capped at 5 per editable symbol)
    const callersBudget = Math.max(Math.floor(budget * 0.05), Math.max(0, budget - usedTokens));
    const callers: CallerSummaryItem[] = [];
    let tier5Used = 0;
    for (const id of editableSet) {
      const sym = this.index.getSymbol(id);
      if (!sym || sym.kind === "test") continue;
      const refs = this.index
        .getReferencedBy(id)
        .filter((r) => !editableSet.has(r.targetId) && this.index.getSymbol(r.targetId)?.kind !== "test");
      if (refs.length === 0) continue;
      const sample = refs.slice(0, 5).map((r) => ({
        id: r.targetId,
        file: r.file,
        line: r.line,
      }));
      const item: CallerSummaryItem = {
        id,
        callers_count: refs.length,
        sample,
        truncated: refs.length > 5,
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
      types,
      callees,
      tests,
      callers,
      co_changed: coChanged.length > 0 ? coChanged : undefined,
    };
  }

  async expand(req: ExpandRequest): Promise<unknown> {
    if (req.mode === "raw") {
      if (!req.file) return { error: "file is required for mode='raw'" };
      const abs = toAbsPath(this.backend.rootDir, req.file);
      if (!fs.existsSync(abs)) return { error: `File not found: ${req.file}` };
      const lines = fs.readFileSync(abs, "utf8").split("\n");
      const start = Math.max((req.range?.[0] ?? 1) - 1, 0);
      const end = Math.min(req.range?.[1] ?? Math.min(start + 80, lines.length), lines.length);
      return {
        file: toPosixRel(this.backend.rootDir, abs),
        range: [start + 1, end],
        total_lines: lines.length,
        content: lines.slice(start, end).join("\n"),
      };
    }

    if (req.mode === "grep") {
      if (!req.query) return { error: "query is required for mode='grep'" };
      return this.grepWorkspace(req.query, req.glob, req.limit ?? 30);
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
      const items = await Promise.all(syms.map((s) => this.toEditableItem(s)));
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

  readSymbol(req: ReadSymbolRequest): unknown {
    if (req.ids && req.ids.length > 0) {
      return {
        items: req.ids
          .map((id) => this.index.getSymbol(id))
          .filter((s): s is IndexedSymbol => !!s)
          .map((s) => ({
            id: s.id,
            kind: s.kind,
            file: s.file,
            lines: [s.startLine, s.endLine],
            sha: s.sha,
            code: s.code,
          })),
      };
    }
    if (req.query) {
      const hits = this.index.searchBM25(req.query, req.limit ?? 10);
      return {
        matches: hits.map((h) => {
          const s = this.index.getSymbol(h.id)!;
          return {
            id: s.id,
            kind: s.kind,
            file: s.file,
            lines: [s.startLine, s.endLine],
            signature: s.signature,
          };
        }),
      };
    }
    return {
      symbols: this.index.getAllSymbols().map((s) => ({
        id: s.id,
        kind: s.kind,
        file: s.file,
        lines: [s.startLine, s.endLine],
      })),
    };
  }

  async toEditableItem(
    sym: IndexedSymbol,
    omitLocalSymbolIds?: Set<string>
  ): Promise<EditableSliceItem> {
    return {
      id: sym.id,
      kind: sym.kind,
      file: sym.file,
      lines: [sym.startLine, sym.endLine],
      sha: sym.sha,
      enclosing_scope: await this.backend.extractEnclosingScope(
        sym,
        this.index,
        omitLocalSymbolIds
      ),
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

    return out;
  }

  private async computeConnectedTargets(seedIds: string[]): Promise<string[]> {
    const ordered: string[] = [...seedIds];
    const seen = new Set<string>(seedIds);

    for (const sId of seedIds) {
      const sym = this.index.getSymbol(sId);
      if (!sym || !IMPLEMENTABLE_KINDS.has(sym.kind)) continue;
      for (const implId of await this.backend.findImplementations(sym, this.index, 3)) {
        if (!seen.has(implId)) {
          seen.add(implId);
          ordered.push(implId);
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
            if (bSym && bSym.kind !== "test") {
              seen.add(bridge);
              ordered.push(bridge);
              break;
            }
          }
        }
      }
    }

    return ordered;
  }

  private grepWorkspace(
    query: string,
    globFilter?: string,
    limit = 30
  ): {
    query: string;
    matches: Array<{ file: string; line: number; text: string }>;
    truncated: boolean;
  } {
    const matches: Array<{ file: string; line: number; text: string }> = [];
    const lowerQuery = query.toLowerCase();
    const globRegex = globFilter ? globToRegExp(globFilter) : undefined;

    let truncated = false;
    const walk = (dir: string) => {
      if (truncated) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (truncated) return;
        if (WORKSPACE_IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (fs.existsSync(path.join(full, ".git"))) continue;
          walk(full);
        } else if (e.isFile()) {
          const rel = toPosixRel(this.backend.rootDir, full);
          if (globRegex && !globRegex.test(rel)) continue;
          try {
            const stat = fs.statSync(full);
            if (stat.size > 512 * 1024) continue;
            const text = fs.readFileSync(full, "utf8");
            if (text.includes("\0")) continue;
            const lines = text.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(lowerQuery)) {
                matches.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 180) });
                if (matches.length >= limit) {
                  truncated = true;
                  return;
                }
              }
            }
          } catch {
            // ignore unreadable files
          }
        }
      }
    };

    walk(this.backend.rootDir);
    return { query, matches, truncated };
  }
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
