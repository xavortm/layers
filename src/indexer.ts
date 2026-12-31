import path from "node:path";
import { ExtractedEdge, LanguageBackend } from "./backend.js";
import { fuseRankingsRRF, SubwordVectorIndex } from "./semantic.js";
import { IndexedSymbol } from "./types.js";
import { tokenizeForSearch, toPosixRel } from "./util.js";

export interface RefEdge {
  targetId: string;
  file: string;
  line: number;
}

export class SymbolIndex {
  private backend: LanguageBackend;
  private symbols = new Map<string, IndexedSymbol>();
  private byFile = new Map<string, string[]>(); // relFile -> symbolIds

  // Graph edges (symbolId -> Set<targetSymbolId>)
  private references = new Map<string, Set<string>>();
  private referencedBy = new Map<string, Map<string, RefEdge>>(); // targetId -> callerId -> RefEdge
  private usesTypes = new Map<string, Set<string>>();
  private testedBy = new Map<string, Set<string>>(); // targetId -> testSymbolId

  // BM25 inverted index
  private docTokens = new Map<string, Map<string, number>>();
  private postings = new Map<string, Map<string, number>>();
  private docLengths = new Map<string, number>();
  private totalDocLen = 0;
  private avgDocLen = 1;
  private subwordIndex = new SubwordVectorIndex();
  private pageRank = new Map<string, number>();
  private pageRankDirty = true;

  constructor(backend: LanguageBackend) {
    this.backend = backend;
  }

  getSymbol(id: string): IndexedSymbol | undefined {
    return this.symbols.get(id);
  }

  getAllSymbols(): IndexedSymbol[] {
    return Array.from(this.symbols.values());
  }

  getFileSymbols(relFile: string): IndexedSymbol[] {
    const ids = this.byFile.get(relFile) ?? [];
    return ids.map((id) => this.symbols.get(id)!).filter(Boolean);
  }

  getReferences(id: string): string[] {
    return Array.from(this.references.get(id) ?? []);
  }

  getReferencedBy(id: string): RefEdge[] {
    return Array.from(this.referencedBy.get(id)?.values() ?? []);
  }

  getUsedTypes(id: string): string[] {
    return Array.from(this.usesTypes.get(id) ?? []);
  }

  getTestedBy(id: string): string[] {
    return Array.from(this.testedBy.get(id) ?? []);
  }

  findEnclosingSymbol(relFile: string, offset: number): IndexedSymbol | undefined {
    const syms = this.getFileSymbols(relFile);
    let best: IndexedSymbol | undefined;
    for (const s of syms) {
      if (offset >= s.start && offset <= s.end) {
        if (!best || s.end - s.start < best.end - best.start) {
          best = s;
        }
      }
    }
    return best;
  }

  async rebuildAll(): Promise<void> {
    this.symbols.clear();
    this.byFile.clear();
    this.references.clear();
    this.referencedBy.clear();
    this.usesTypes.clear();
    this.testedBy.clear();
    this.docTokens.clear();
    this.postings.clear();
    this.docLengths.clear();
    this.totalDocLen = 0;
    this.avgDocLen = 1;

    const { symbolsByFile, edges } = await this.backend.extractAll();
    for (const syms of symbolsByFile.values()) {
      for (const sym of syms) {
        this.addSymbol(sym);
      }
    }
    this.ingestEdges(edges);

    this.rebuildBm25Stats();
    this.subwordIndex.rebuild(this.getAllSymbols());
    this.pageRankDirty = true;
  }

  getPageRank(id: string): number {
    if (this.pageRankDirty) {
      this.computePageRank();
    }
    return this.pageRank.get(id) ?? 0;
  }

  /**
   * Shortest directed (or undirected fallback) path between two symbols in the in-memory graph (<1ms).
   */
  findShortestPath(
    fromId: string,
    toId: string,
    maxDepth = 6
  ): { found: boolean; directed: boolean; path: string[] } {
    if (!this.symbols.has(fromId) || !this.symbols.has(toId)) {
      return { found: false, directed: true, path: [] };
    }
    if (fromId === toId) return { found: true, directed: true, path: [fromId] };

    const bfs = (undirected: boolean): string[] | null => {
      const visited = new Set<string>([fromId]);
      const parent = new Map<string, string>();
      const queue: Array<{ id: string; depth: number }> = [{ id: fromId, depth: 0 }];

      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (cur.depth >= maxDepth) continue;
        const neighbors = new Set<string>(this.references.get(cur.id) ?? []);
        if (undirected) {
          for (const r of this.referencedBy.get(cur.id)?.keys() ?? []) neighbors.add(r);
        }
        for (const next of neighbors) {
          if (visited.has(next)) continue;
          visited.add(next);
          parent.set(next, cur.id);
          if (next === toId) {
            const pathIds: string[] = [toId];
            let p: string | undefined = cur.id;
            while (p) {
              pathIds.push(p);
              p = parent.get(p);
            }
            return pathIds.reverse();
          }
          queue.push({ id: next, depth: cur.depth + 1 });
        }
      }
      return null;
    };

    const directed = bfs(false);
    if (directed) return { found: true, directed: true, path: directed };
    const undirected = bfs(true);
    if (undirected) return { found: true, directed: false, path: undirected };
    return { found: false, directed: false, path: [] };
  }

  private computePageRank(iterations = 15, damping = 0.85): void {
    this.pageRankDirty = false;
    this.pageRank.clear();
    const ids = Array.from(this.symbols.keys());
    const n = ids.length;
    if (n === 0) return;

    let scores = new Map<string, number>();
    const init = 1 / n;
    for (const id of ids) scores.set(id, init);

    for (let iter = 0; iter < iterations; iter++) {
      const next = new Map<string, number>();
      const base = (1 - damping) / n;
      for (const id of ids) next.set(id, base);

      for (const id of ids) {
        const outs = this.references.get(id);
        if (!outs || outs.size === 0) continue;
        const share = (damping * (scores.get(id) ?? 0)) / outs.size;
        for (const target of outs) {
          if (next.has(target)) {
            next.set(target, (next.get(target) ?? base) + share);
          }
        }
      }
      scores = next;
    }

    let maxVal = 0;
    for (const v of scores.values()) if (v > maxVal) maxVal = v;
    for (const [id, v] of scores) {
      this.pageRank.set(id, maxVal > 0 ? v / maxVal : 0);
    }
  }

  /**
   * File-incremental refresh after edits: only re-parses and re-indexes touched files
   * + updates edges for touched files and their 1-hop reverse-dependent files.
   */
  async refreshAfterEdit(touchedAbsFiles: string[]): Promise<void> {
    if (touchedAbsFiles.length === 0) return;
    if (touchedAbsFiles.length > 20) {
      await this.rebuildAll();
      return;
    }

    const dirtyRelFiles = new Set<string>();
    const reverseDepRelFiles = new Set<string>();

    for (const abs of touchedAbsFiles) {
      const rel = toPosixRel(this.backend.rootDir, path.resolve(abs));
      dirtyRelFiles.add(rel);
      for (const oldId of this.byFile.get(rel) ?? []) {
        for (const rev of this.referencedBy.get(oldId)?.values() ?? []) {
          reverseDepRelFiles.add(rev.file);
        }
      }
    }

    // 1. Evict old symbols & outgoing edges for dirty files
    const removedIds: string[] = [];
    for (const rel of dirtyRelFiles) {
      const oldIds = this.byFile.get(rel) ?? [];
      for (const id of oldIds) {
        removedIds.push(id);
        this.clearOutgoingEdges(id);
        this.referencedBy.delete(id);
        this.testedBy.delete(id);
        this.symbols.delete(id);
        this.removeDocFromBm25(id);
      }
      this.byFile.delete(rel);
    }
    if (removedIds.length > 0) {
      this.subwordIndex.removeSymbols(removedIds);
    }

    // 2. Re-extract symbols for dirty files & upsert into subword index
    const oldIdSet = new Set(removedIds);
    const extractedSyms = await this.backend.extractSymbolsForFiles(Array.from(dirtyRelFiles));
    const newSyms: IndexedSymbol[] = [];
    const addedNames = new Set<string>();

    for (const syms of extractedSyms.values()) {
      for (const s of syms) {
        this.addSymbol(s);
        newSyms.push(s);
        if (!oldIdSet.has(s.id)) {
          const shortName = s.name.split(".").pop() ?? s.name;
          if (shortName.length >= 2) addedNames.add(shortName);
        }
      }
    }
    if (newSyms.length > 0) {
      this.subwordIndex.upsertSymbols(newSyms);
    }

    // If any symbols were newly created or restored (e.g. after delete -> undo),
    // also re-scan workspace files that mention those symbol names so reverse edges are restored.
    if (addedNames.size > 0) {
      const nameList = Array.from(addedNames);
      const projectFiles = await this.backend.getProjectFiles();
      for (const projAbs of projectFiles) {
        const rel = toPosixRel(this.backend.rootDir, projAbs);
        if (dirtyRelFiles.has(rel) || reverseDepRelFiles.has(rel)) continue;
        const text = this.backend.getFileText(projAbs);
        if (text && nameList.some((n) => text.includes(n))) {
          reverseDepRelFiles.add(rel);
        }
      }
    }

    // 3. Re-extract edges for dirty files + 1-hop reverse-dep files
    const edgeFiles = new Set<string>([...dirtyRelFiles, ...reverseDepRelFiles]);
    for (const rel of edgeFiles) {
      if (!dirtyRelFiles.has(rel)) {
        for (const id of this.byFile.get(rel) ?? []) {
          this.clearOutgoingEdges(id);
        }
      }
    }
    const newEdges = await this.backend.extractEdgesForFiles(Array.from(edgeFiles), this.symbols);
    this.ingestEdges(newEdges);

    this.rebuildBm25Stats();
    this.pageRankDirty = true;
  }

  private ingestEdges(edges: ExtractedEdge[]): void {
    for (const e of edges) {
      if (e.fromId === e.toId) continue;
      const fromSym = this.symbols.get(e.fromId);
      const toSym = this.symbols.get(e.toId);
      if (!fromSym || !toSym) continue;
      if (fromSym.parentId === e.toId) continue;

      if (e.isTypeRef) {
        let set = this.usesTypes.get(e.fromId);
        if (!set) {
          set = new Set();
          this.usesTypes.set(e.fromId, set);
        }
        set.add(e.toId);
      }

      let refSet = this.references.get(e.fromId);
      if (!refSet) {
        refSet = new Set();
        this.references.set(e.fromId, refSet);
      }
      refSet.add(e.toId);

      let revMap = this.referencedBy.get(e.toId);
      if (!revMap) {
        revMap = new Map();
        this.referencedBy.set(e.toId, revMap);
      }
      if (!revMap.has(e.fromId)) {
        revMap.set(e.fromId, {
          targetId: e.fromId,
          file: e.file,
          line: e.line,
        });
      }

      if (fromSym.kind === "test" && toSym.kind !== "test") {
        let tSet = this.testedBy.get(e.toId);
        if (!tSet) {
          tSet = new Set();
          this.testedBy.set(e.toId, tSet);
        }
        tSet.add(e.fromId);
      }
    }
  }

  private clearOutgoingEdges(symbolId: string): void {
    const oldRefs = this.references.get(symbolId);
    if (oldRefs) {
      for (const targetId of oldRefs) {
        this.referencedBy.get(targetId)?.delete(symbolId);
        this.testedBy.get(targetId)?.delete(symbolId);
      }
      this.references.delete(symbolId);
    }
    this.usesTypes.delete(symbolId);
  }

  searchHybrid(query: string, limit = 10): Array<{ id: string; score: number }> {
    const bm25 = this.searchBM25(query, limit * 2);
    const subword = this.subwordIndex.search(query, limit * 2);
    let fused =
      bm25.length === 0
        ? subword.slice(0, limit * 2)
        : subword.length === 0
          ? bm25.slice(0, limit * 2)
          : fuseRankingsRRF([bm25, subword], limit * 2);

    fused = fused
      .map((item) => ({
        id: item.id,
        score: item.score * (1 + 0.25 * this.getPageRank(item.id)),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return fused;
  }

  searchBM25(query: string, limit = 10): Array<{ id: string; score: number }> {
    const terms = Array.from(new Set(tokenizeForSearch(query)));
    if (terms.length === 0) return [];

    const N = Math.max(this.symbols.size, 1);
    const k1 = 1.5;
    const b = 0.75;
    const scores = new Map<string, number>();

    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting || posting.size === 0) continue;
      const docFreq = posting.size;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));

      for (const [id, tf] of posting) {
        const dl = this.docLengths.get(id) ?? 1;
        const num = tf * (k1 + 1);
        const den = tf + k1 * (1 - b + b * (dl / this.avgDocLen));
        scores.set(id, (scores.get(id) ?? 0) + idf * (num / den));
      }
    }

    const wantsConstructor = terms.includes("constructor") || terms.includes("init");

    for (const [id, score] of scores) {
      const sym = this.symbols.get(id);
      if (!sym) continue;
      let mult = 1.0;
      const nameLower = sym.name.toLowerCase();
      const shortName = (sym.name.split(".").pop() ?? sym.name).toLowerCase();
      for (const t of terms) {
        if (shortName === t || nameLower === t) mult += 0.75;
        else if (nameLower.includes(t)) mult += 0.25;
      }
      if (sym.kind === "test") mult *= 0.65;
      if (!wantsConstructor && (sym.name.endsWith(".constructor") || sym.name.endsWith(".__init__"))) {
        mult *= 0.55;
      }
      scores.set(id, score * mult);
    }

    return Array.from(scores.entries())
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  private removeDocFromBm25(id: string): void {
    const tfMap = this.docTokens.get(id);
    if (tfMap) {
      for (const term of tfMap.keys()) {
        const posting = this.postings.get(term);
        if (posting) {
          posting.delete(id);
          if (posting.size === 0) this.postings.delete(term);
        }
      }
      this.docTokens.delete(id);
    }
    const len = this.docLengths.get(id);
    if (len !== undefined) {
      this.totalDocLen = Math.max(0, this.totalDocLen - len);
      this.docLengths.delete(id);
    }
  }

  private addSymbol(sym: IndexedSymbol): void {
    this.symbols.set(sym.id, sym);
    const list = this.byFile.get(sym.file) ?? [];
    list.push(sym.id);
    this.byFile.set(sym.file, list);

    const tokens = tokenizeForSearch(
      `${sym.file} ${sym.name} ${sym.signature} ${sym.code}`
    );
    const tfMap = new Map<string, number>();
    for (const t of tokens) {
      tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
    }
    this.docTokens.set(sym.id, tfMap);
    const docLen = Math.max(tokens.length, 1);
    this.docLengths.set(sym.id, docLen);
    this.totalDocLen += docLen;
    for (const [term, tf] of tfMap) {
      let posting = this.postings.get(term);
      if (!posting) {
        posting = new Map();
        this.postings.set(term, posting);
      }
      posting.set(sym.id, tf);
    }
  }

  private rebuildBm25Stats(): void {
    this.avgDocLen = Math.max(this.totalDocLen / Math.max(this.docTokens.size, 1), 1);
  }
}
