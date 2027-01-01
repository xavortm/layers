import path from "node:path";
import { ExtractedEdge, LanguageBackend } from "./backend.js";
import { fuseRankingsRRF, SubwordVectorIndex } from "./semantic.js";
import { IndexedSymbol } from "./types.js";
import { tokenizeForSearch, toPosixRel } from "./util.js";

const NON_PROD_DIR_RE =
  /(?:^|\/)(?:tests?|__tests__|examples?|benchmarks?|fixtures?|snapshots?)\//i;

function queryWantsNonProd(terms: string[]): boolean {
  return terms.some(
    (t) =>
      t === "test" ||
      t === "tests" ||
      t === "spec" ||
      t === "example" ||
      t === "examples" ||
      t === "bench" ||
      t === "benchmark" ||
      t === "benchmarks" ||
      t === "fixture" ||
      t === "fixtures" ||
      t === "snapshot" ||
      t === "snapshots"
  );
}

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
  private childrenByParent = new Map<string, string[]>(); // parentId -> childSymbolIds

  // Fast exact-name lookup (lowercase name/shortName -> symbolIds)
  private byLowerName = new Map<string, Set<string>>();
  private byLowerShortName = new Map<string, Set<string>>();

  // BM25F inverted index (weighted term frequencies across name/sig/file/body)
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

  getChildren(parentId: string): IndexedSymbol[] {
    const ids = this.childrenByParent.get(parentId) ?? [];
    return ids.map((id) => this.symbols.get(id)!).filter(Boolean);
  }

  findEnclosingSymbol(relFile: string, offset: number): IndexedSymbol | undefined {
    const syms = this.getFileSymbols(relFile);
    let best: IndexedSymbol | undefined;
    for (const s of syms) {
      if (s.start > offset) break;
      if (offset <= s.end) {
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
    this.childrenByParent.clear();
    this.byLowerName.clear();
    this.byLowerShortName.clear();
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
    for (const [file, ids] of this.byFile) {
      ids.sort((a, b) => (this.symbols.get(a)?.start ?? 0) - (this.symbols.get(b)?.start ?? 0));
      this.byFile.set(file, ids);
    }
    this.ingestEdges(edges);

    this.rebuildBm25Stats();
    this.subwordIndex.rebuild(this.getAllSymbols());
    this.pageRankDirty = true;
    this.schedulePrewarm();
  }

  private schedulePrewarm(): void {
    const timer = setImmediate(() => {
      this.subwordIndex.prewarm();
      if (this.pageRankDirty) this.computePageRank();
    });
    timer.unref?.();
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

    // 1. Evict old symbols & outgoing edges for dirty files (preserve incoming reverse edges
    // temporarily so pure body edits with unchanged symbol IDs/kinds skip reverse-dep re-extraction)
    const removedIds: string[] = [];
    const oldKinds = new Map<string, string>();
    for (const rel of dirtyRelFiles) {
      const oldIds = this.byFile.get(rel) ?? [];
      for (const id of oldIds) {
        removedIds.push(id);
        const oldSym = this.symbols.get(id);
        if (oldSym) {
          oldKinds.set(id, oldSym.kind);
          this.removeSymbolFromLookups(oldSym);
        }
        this.clearOutgoingEdges(id);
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
    const newIdSet = new Set<string>();
    const addedNames = new Set<string>();
    let structureChanged = false;

    for (const [rel, syms] of extractedSyms) {
      for (const s of syms) {
        this.addSymbol(s);
        newSyms.push(s);
        newIdSet.add(s.id);
        if (!oldIdSet.has(s.id)) {
          structureChanged = true;
          const shortName = s.name.split(".").pop() ?? s.name;
          if (shortName.length >= 2) addedNames.add(shortName);
        } else if (oldKinds.get(s.id) !== s.kind) {
          structureChanged = true;
        }
      }
      const ids = this.byFile.get(rel);
      if (ids) {
        ids.sort((a, b) => (this.symbols.get(a)?.start ?? 0) - (this.symbols.get(b)?.start ?? 0));
      }
    }
    for (const oldId of removedIds) {
      if (!newIdSet.has(oldId)) {
        structureChanged = true;
        this.referencedBy.delete(oldId);
        this.testedBy.delete(oldId);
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

    // 3. Re-extract edges: only include 1-hop reverse-dep files if symbols were added, removed, or changed kind
    const edgeFiles = structureChanged
      ? new Set<string>([...dirtyRelFiles, ...reverseDepRelFiles])
      : dirtyRelFiles;
    if (structureChanged) {
      for (const id of newIdSet) {
        this.referencedBy.delete(id);
        this.testedBy.delete(id);
      }
      for (const rel of edgeFiles) {
        if (!dirtyRelFiles.has(rel)) {
          for (const id of this.byFile.get(rel) ?? []) {
            this.clearOutgoingEdges(id);
          }
        }
      }
    }
    const newEdges = await this.backend.extractEdgesForFiles(Array.from(edgeFiles), this.symbols);
    this.ingestEdges(newEdges);

    this.rebuildBm25Stats();
    this.pageRankDirty = true;
    this.schedulePrewarm();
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

  /**
   * Exact & qualified identifier matcher: extracts explicit symbol names
   * (e.g. "ZodStringCheck", "ZodString._parse", or paired "ZodString _parse")
   * from a query so explicitly named symbols never get buried by BM25 length bias.
   */
  searchExactIdentifiers(
    query: string,
    limit = 12,
    fileFilter?: (relFile: string) => boolean
  ): Array<{ id: string; score: number }> {
    const rawIdents = query.match(/[A-Za-z_$][A-Za-z0-9_$.]*/g) ?? [];
    if (rawIdents.length === 0) return [];

    const scores = new Map<string, number>();
    const addScore = (id: string, delta: number) => {
      const sym = this.symbols.get(id);
      if (!sym) return;
      if (fileFilter && !fileFilter(sym.file)) return;
      let mult = 1.0;
      if (sym.kind === "test") mult *= 0.55;
      else if (sym.kind === "const" && !sym.exported && this.backend.isTestFile(sym.file)) {
        mult *= 0.25;
      }
      scores.set(id, (scores.get(id) ?? 0) + delta * mult);
    };

    const lowerIdents = rawIdents.map((r) => r.toLowerCase());
    for (const ident of lowerIdents) {
      if (ident.length < 2) continue;
      // Full name match (e.g. "zodstring._parse" or "zodstringcheck")
      const fullHits = this.byLowerName.get(ident);
      if (fullHits) {
        for (const id of fullHits) addScore(id, 3.0);
      }
      // Short name match (e.g. "_parse" or "trim" or "startswith")
      const shortHits = this.byLowerShortName.get(ident);
      if (shortHits && shortHits.size <= 40) {
        const specificity = 1 / Math.log2(shortHits.size + 1);
        for (const id of shortHits) addScore(id, 1.8 * specificity);
      }
    }

    // Paired container + member resolution: e.g. "ZodString _parse" -> "ZodString._parse"
    for (let i = 0; i < lowerIdents.length; i++) {
      const a = lowerIdents[i];
      if (a.includes(".") || a.length < 2) continue;
      for (let j = 0; j < lowerIdents.length; j++) {
        if (i === j) continue;
        const b = lowerIdents[j];
        if (b.includes(".") || b.length < 2) continue;
        const pairHits = this.byLowerName.get(`${a}.${b}`);
        if (pairHits) {
          for (const id of pairHits) addScore(id, 4.5);
        }
      }
    }

    return Array.from(scores.entries())
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Query-seeded Personalized PageRank (PPR) over the bidirectional symbol graph
   * (inspired by HippoRAG / RepoGraph). Diffuses relevance from lexical seeds to
   * tightly coupled callees, callers, types, and parent/child members in <1ms.
   */
  computePersonalizedPageRank(
    seedScores: Array<{ id: string; score: number }>,
    iterations = 8,
    alpha = 0.35
  ): Map<string, number> {
    const teleport = new Map<string, number>();
    let totalSeed = 0;
    for (const s of seedScores.slice(0, 15)) {
      if (s.score > 0 && this.symbols.has(s.id)) {
        teleport.set(s.id, (teleport.get(s.id) ?? 0) + s.score);
        totalSeed += s.score;
      }
    }
    if (totalSeed <= 0) return new Map();
    for (const [id, v] of teleport) teleport.set(id, v / totalSeed);

    let scores = new Map<string, number>(teleport);

    for (let iter = 0; iter < iterations; iter++) {
      const next = new Map<string, number>();
      for (const [id, tv] of teleport) {
        next.set(id, alpha * tv);
      }

      for (const [id, mass] of scores) {
        if (mass < 1e-6) continue;
        const sym = this.symbols.get(id);
        if (!sym) continue;

        const neighbors: Array<[string, number]> = [];
        const refs = this.references.get(id);
        if (refs) {
          for (const t of refs) neighbors.push([t, 1.0]);
        }
        const types = this.usesTypes.get(id);
        if (types) {
          for (const t of types) neighbors.push([t, 0.8]);
        }
        const rev = this.referencedBy.get(id);
        if (rev && rev.size <= 30) {
          for (const callerId of rev.keys()) neighbors.push([callerId, 0.55]);
        }
        if (sym.parentId && this.symbols.has(sym.parentId)) {
          neighbors.push([sym.parentId, 0.4]);
        }
        const children = this.childrenByParent.get(id);
        if (children && children.length <= 40) {
          for (const c of children) neighbors.push([c, 0.35]);
        }

        if (neighbors.length === 0) continue;
        // Hub-discounted transition weights: divide by sqrt(inDegree + 1) so PPR mass
        // flows to specific architectural neighbors (e.g. execModifier/getModifier)
        // rather than leaking into generic high-fan-in utilities (e.g. ForEach/Parse/logger).
        let wSum = 0;
        const discounted: Array<[string, number]> = [];
        for (const [nId, w] of neighbors) {
          const inDeg = this.referencedBy.get(nId)?.size ?? 0;
          const dw = w / Math.sqrt(inDeg + 1);
          discounted.push([nId, dw]);
          wSum += dw;
        }
        if (wSum <= 0) continue;
        const spread = (1 - alpha) * mass;
        for (const [nId, dw] of discounted) {
          next.set(nId, (next.get(nId) ?? 0) + spread * (dw / wSum));
        }
      }
      scores = next;
    }

    let maxVal = 0;
    for (const v of scores.values()) if (v > maxVal) maxVal = v;
    if (maxVal > 0) {
      for (const [id, v] of scores) scores.set(id, v / maxVal);
    }
    return scores;
  }

  searchHybrid(
    query: string,
    limit = 10,
    fileFilter?: (relFile: string) => boolean
  ): Array<{ id: string; score: number }> {
    const fetchLimit = limit * 2;
    const idFilter = fileFilter
      ? (id: string) => {
          const s = this.symbols.get(id);
          return s ? fileFilter(s.file) : false;
        }
      : undefined;
    const fExact = this.searchExactIdentifiers(query, fetchLimit, fileFilter);
    const fBm25 = this.searchBM25(query, fetchLimit, fileFilter);
    const fSubword = this.subwordIndex.search(query, fetchLimit, idFilter);

    const lists: Array<Array<{ id: string; score: number }>> = [];
    const weights: number[] = [];
    if (fExact.length > 0) {
      lists.push(fExact);
      weights.push(1.8);
    }
    if (fBm25.length > 0) {
      lists.push(fBm25);
      weights.push(1.2);
    }
    if (fSubword.length > 0) {
      lists.push(fSubword);
      weights.push(1.0);
    }
    if (lists.length === 0) return [];

    // Detect explicit file mentions in the query (e.g. "header.go", "src/types.ts", "HttpUrl.kt") to boost matching files
    const mentionedFiles = (
      query.match(
        /[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|go|py|rs|js|jsx|mjs|cjs|c|h|cpp|cc|cxx|hpp|hh|hxx|java|cs|rb|rake|php|swift|kt|kts|zig|lua|sh|bash)\b/gi
      ) ?? []
    ).map((f) => f.toLowerCase());

    const fused = fuseRankingsRRF(lists, limit * 2, 60, weights);
    const ppr = this.computePersonalizedPageRank(fused, 8, 0.35);
    const wantsNonProd = queryWantsNonProd(tokenizeForSearch(query));

    return fused
      .map((item) => {
        let score = item.score * (1 + 0.35 * (ppr.get(item.id) ?? 0));
        const sym = this.symbols.get(item.id);
        if (sym) {
          if (mentionedFiles.length > 0) {
            const fLower = sym.file.toLowerCase();
            if (mentionedFiles.some((mf) => fLower === mf || fLower.endsWith("/" + mf))) {
              score *= 1.45;
            }
          }
          if (!wantsNonProd && (this.backend.isTestFile(sym.file) || NON_PROD_DIR_RE.test(sym.file))) {
            score *= 0.6;
          }
        }
        return { id: item.id, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  searchBM25(
    query: string,
    limit = 10,
    fileFilter?: (relFile: string) => boolean
  ): Array<{ id: string; score: number }> {
    const terms = Array.from(new Set(tokenizeForSearch(query)));
    if (terms.length === 0) return [];

    const N = Math.max(this.symbols.size, 1);
    const k1 = 1.5;
    // Softer length normalization (b=0.35 vs prose 0.75) so real 100-200 line methods
    // are not crushed by 1-line const aliases or tiny test helpers.
    const b = 0.35;
    const scores = new Map<string, number>();

    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting || posting.size === 0) continue;
      const docFreq = posting.size;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));

      for (const [id, tf] of posting) {
        if (fileFilter) {
          const sym = this.symbols.get(id);
          if (!sym || !fileFilter(sym.file)) continue;
        }
        const dl = this.docLengths.get(id) ?? 1;
        const num = tf * (k1 + 1);
        const den = tf + k1 * (1 - b + b * (dl / this.avgDocLen));
        scores.set(id, (scores.get(id) ?? 0) + idf * (num / den));
      }
    }

    const wantsConstructor = terms.includes("constructor") || terms.includes("init");
    const wantsNonProd = queryWantsNonProd(terms);

    for (const [id, score] of scores) {
      const sym = this.symbols.get(id);
      if (!sym) continue;
      let mult = 1.0;
      const nameLower = sym.name.toLowerCase();
      const shortName = (sym.name.split(".").pop() ?? sym.name).toLowerCase();
      for (const t of terms) {
        if (shortName === t || nameLower === t) mult += 0.85;
        else if (nameLower.includes(t)) mult += 0.25;
      }
      if (sym.kind === "test") mult *= 0.6;
      else if (sym.kind === "const" && !sym.exported && this.backend.isTestFile(sym.file)) {
        mult *= 0.3;
      }
      if (!wantsNonProd && (this.backend.isTestFile(sym.file) || NON_PROD_DIR_RE.test(sym.file))) {
        mult *= 0.55;
      }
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

  private removeSymbolFromLookups(sym: IndexedSymbol): void {
    const nameLower = sym.name.toLowerCase();
    const shortLower = (sym.name.split(".").pop() ?? sym.name).toLowerCase();
    const fnSet = this.byLowerName.get(nameLower);
    if (fnSet) {
      fnSet.delete(sym.id);
      if (fnSet.size === 0) this.byLowerName.delete(nameLower);
    }
    const snSet = this.byLowerShortName.get(shortLower);
    if (snSet) {
      snSet.delete(sym.id);
      if (snSet.size === 0) this.byLowerShortName.delete(shortLower);
    }
    if (sym.parentId) {
      const kids = this.childrenByParent.get(sym.parentId);
      if (kids) {
        const idx = kids.indexOf(sym.id);
        if (idx >= 0) kids.splice(idx, 1);
        if (kids.length === 0) this.childrenByParent.delete(sym.parentId);
      }
    }
    this.childrenByParent.delete(sym.id);
  }

  private addSymbol(sym: IndexedSymbol): void {
    this.symbols.set(sym.id, sym);
    const list = this.byFile.get(sym.file) ?? [];
    list.push(sym.id);
    this.byFile.set(sym.file, list);

    if (sym.parentId) {
      let kids = this.childrenByParent.get(sym.parentId);
      if (!kids) {
        kids = [];
        this.childrenByParent.set(sym.parentId, kids);
      }
      kids.push(sym.id);
    }

    const nameLower = sym.name.toLowerCase();
    const shortLower = (sym.name.split(".").pop() ?? sym.name).toLowerCase();
    let fnSet = this.byLowerName.get(nameLower);
    if (!fnSet) {
      fnSet = new Set();
      this.byLowerName.set(nameLower, fnSet);
    }
    fnSet.add(sym.id);
    let snSet = this.byLowerShortName.get(shortLower);
    if (!snSet) {
      snSet = new Set();
      this.byLowerShortName.set(shortLower, snSet);
    }
    snSet.add(sym.id);

    // Fielded BM25F term weights: name (4x) > signature (2x) > file (1.5x) > body (1x)
    const tfMap = new Map<string, number>();
    const addField = (text: string, weight: number): number => {
      const toks = tokenizeForSearch(text);
      for (const t of toks) {
        tfMap.set(t, (tfMap.get(t) ?? 0) + weight);
      }
      return toks.length;
    };
    let rawLen = 0;
    rawLen += addField(sym.name, 4.0);
    rawLen += addField(sym.signature, 2.0);
    rawLen += addField(sym.file, 1.5);
    rawLen += addField(sym.code, 1.0);

    this.docTokens.set(sym.id, tfMap);
    const docLen = Math.max(rawLen, 1);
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
