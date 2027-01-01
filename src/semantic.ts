import { IndexedSymbol } from "./types.js";
import { tokenizeForSearch } from "./util.js";

const MIN_COSINE_THRESHOLD = 0.08;

/**
 * Zero-dependency IDF-weighted inverted subword index (character trigrams +
 * prefix stems + identifier tokens). Uses sparse posting lists instead of O(N)
 * full-corpus scans for fast, high-precision retrieval on large codebases.
 */
interface CompiledPosting {
  docIds: Int32Array;
  tfs: Float32Array;
  idf: number;
}

export class SubwordVectorIndex {
  private idToDoc = new Map<string, number>();
  private docToId: Array<string | undefined> = [];
  private docFeatureKeys: Array<string[] | undefined> = [];
  private postings = new Map<string, Map<number, number>>(); // feature -> (docId -> tf)
  private compiledPostings = new Map<string, CompiledPosting>();
  private docNorms = new Float64Array(0);
  private dotsBuf = new Float64Array(0);
  private touchedBuf = new Int32Array(0);
  private normsDirty = true;
  private isTest: boolean[] = [];
  private isConstructor: boolean[] = [];
  private freeSlots: number[] = [];
  private activeCount = 0;

  rebuild(symbols: IndexedSymbol[]): void {
    this.idToDoc.clear();
    this.docToId = [];
    this.docFeatureKeys = [];
    this.postings.clear();
    this.compiledPostings.clear();
    this.docNorms = new Float64Array(0);
    this.dotsBuf = new Float64Array(0);
    this.touchedBuf = new Int32Array(0);
    this.isTest = [];
    this.isConstructor = [];
    this.freeSlots = [];
    this.activeCount = 0;
    this.normsDirty = true;
    this.upsertSymbols(symbols);
  }

  prewarm(): void {
    this.ensureNorms();
  }

  removeSymbols(ids: string[]): void {
    for (const id of ids) {
      const docId = this.idToDoc.get(id);
      if (docId === undefined) continue;
      this.idToDoc.delete(id);
      this.docToId[docId] = undefined;
      const keys = this.docFeatureKeys[docId];
      if (keys) {
        for (let i = 0; i < keys.length; i++) {
          const feat = keys[i];
          const p = this.postings.get(feat);
          if (p) {
            p.delete(docId);
            if (p.size === 0) this.postings.delete(feat);
          }
        }
        this.docFeatureKeys[docId] = undefined;
      }
      if (docId < this.docNorms.length) this.docNorms[docId] = 0;
      this.isTest[docId] = false;
      this.isConstructor[docId] = false;
      this.freeSlots.push(docId);
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.normsDirty = true;
    }
  }

  upsertSymbols(symbols: IndexedSymbol[]): void {
    if (symbols.length === 0) return;
    // Remove any existing versions first so postings stay exact
    const existing = symbols.filter((s) => this.idToDoc.has(s.id)).map((s) => s.id);
    if (existing.length > 0) this.removeSymbols(existing);

    const vec = new Map<string, number>();
    for (const sym of symbols) {
      const reused = this.freeSlots.pop();
      const docId = reused !== undefined ? reused : this.docToId.length;
      if (reused !== undefined) {
        this.docToId[docId] = sym.id;
      } else {
        this.docToId.push(sym.id);
      }
      this.idToDoc.set(sym.id, docId);
      this.activeCount++;

      // Weight symbol name + signature higher than body for subword matching
      vec.clear();
      addSubwordFeatures(vec, sym.name, 2.5);
      addSubwordFeatures(vec, `${sym.file} ${sym.signature}`, 1.4);
      addSubwordFeatures(vec, sym.code.slice(0, 1200), 1.0);

      const keys: string[] = [];
      for (const [feat, rawTf] of vec) {
        const tf = 1 + Math.log(rawTf);
        keys.push(feat);
        let p = this.postings.get(feat);
        if (!p) {
          p = new Map();
          this.postings.set(feat, p);
        }
        p.set(docId, tf);
      }
      const isTestSym = sym.kind === "test";
      const isCtorSym = sym.name.endsWith(".constructor") || sym.name.endsWith(".__init__");
      if (reused !== undefined) {
        this.docFeatureKeys[docId] = keys;
        this.isTest[docId] = isTestSym;
        this.isConstructor[docId] = isCtorSym;
      } else {
        this.docFeatureKeys.push(keys);
        this.isTest.push(isTestSym);
        this.isConstructor.push(isCtorSym);
      }
    }
    this.normsDirty = true;
  }

  private ensureNorms(): void {
    if (!this.normsDirty) return;
    this.normsDirty = false;
    const totalSlots = this.docToId.length;
    const norms = new Float64Array(totalSlots);
    if (this.dotsBuf.length < totalSlots) {
      this.dotsBuf = new Float64Array(totalSlots);
      this.touchedBuf = new Int32Array(totalSlots);
    }
    this.compiledPostings.clear();
    const N = Math.max(this.activeCount, 1);

    // Single pass over postings: compile flat typed arrays, compute IDF once per feature,
    // and accumulate squared doc norms for ultra-fast cache-friendly search.
    for (const [feat, posting] of this.postings) {
      const df = posting.size;
      if (df === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const idfSq = idf * idf;
      const docIds = new Int32Array(df);
      const tfs = new Float32Array(df);
      let idx = 0;
      for (const [docId, tf] of posting) {
        docIds[idx] = docId;
        tfs[idx] = tf;
        idx++;
        norms[docId] += tf * tf * idfSq;
      }
      this.compiledPostings.set(feat, { docIds, tfs, idf });
    }
    for (let i = 0; i < totalSlots; i++) {
      if (norms[i] > 0) norms[i] = Math.sqrt(norms[i]);
    }
    this.docNorms = norms;
  }

  search(
    query: string,
    limit = 12,
    idFilter?: (id: string) => boolean
  ): Array<{ id: string; score: number }> {
    if (this.activeCount === 0) return [];
    const qRaw = buildCharTrigramVector(query, 1.0);
    if (qRaw.size === 0) return [];
    this.ensureNorms();

    const dots = this.dotsBuf;
    const touched = this.touchedBuf;
    let touchedCount = 0;
    let qNormSq = 0;

    for (const [feat, qtf] of qRaw) {
      const cp = this.compiledPostings.get(feat);
      if (!cp) continue;
      const idf = cp.idf;
      const qw = qtf * idf;
      qNormSq += qw * qw;
      const qwIdf = qw * idf;
      const docIds = cp.docIds;
      const tfs = cp.tfs;
      const len = docIds.length;
      for (let i = 0; i < len; i++) {
        const docId = docIds[i];
        const prev = dots[docId];
        if (prev === 0) {
          touched[touchedCount++] = docId;
        }
        dots[docId] = prev + qwIdf * tfs[i];
      }
    }

    const qNorm = Math.sqrt(qNormSq);
    if (qNorm === 0) {
      for (let i = 0; i < touchedCount; i++) dots[touched[i]] = 0;
      return [];
    }
    const wantsConstructor = /\bconstructor\b/i.test(query);

    const out: Array<{ id: string; score: number }> = [];
    for (let i = 0; i < touchedCount; i++) {
      const docId = touched[i];
      const dot = dots[docId];
      dots[docId] = 0; // reset in-place for next query
      if (dot <= 0) continue;
      const dNorm = this.docNorms[docId];
      if (!dNorm) continue;
      let score = dot / (qNorm * dNorm);
      if (score < MIN_COSINE_THRESHOLD) continue;
      if (this.isTest[docId]) score *= 0.65;
      if (!wantsConstructor && this.isConstructor[docId]) score *= 0.55;
      const symId = this.docToId[docId];
      if (symId && (!idFilter || idFilter(symId))) out.push({ id: symId, score });
    }

    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

/**
 * Weighted Reciprocal Rank Fusion (RRF) combining multiple ranked retrieval lists.
 */
export function fuseRankingsRRF(
  lists: Array<Array<{ id: string; score: number }>>,
  limit = 10,
  k = 60,
  weights?: number[]
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>();
  for (let li = 0; li < lists.length; li++) {
    const list = lists[li];
    const w = weights?.[li] ?? 1.0;
    for (let i = 0; i < list.length; i++) {
      const id = list[i].id;
      scores.set(id, (scores.get(id) ?? 0) + w / (k + i + 1));
    }
  }
  return Array.from(scores.entries())
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function addSubwordFeatures(vec: Map<string, number>, text: string, fieldWeight: number): void {
  const tokens = tokenizeForSearch(text);
  for (const tok of tokens) {
    vec.set(`w:${tok}`, (vec.get(`w:${tok}`) ?? 0) + 2.0 * fieldWeight);
    // 5-char prefix stem catches "order"/"orders"/"ordered" and "refund"/"refunding"/"refundable"
    if (tok.length >= 5) {
      const stem = `s:${tok.slice(0, 5)}`;
      vec.set(stem, (vec.get(stem) ?? 0) + 1.5 * fieldWeight);
    }
    if (tok.length >= 3) {
      const padded = `^${tok}$`;
      for (let i = 0; i <= padded.length - 3; i++) {
        const g = padded.slice(i, i + 3);
        vec.set(g, (vec.get(g) ?? 0) + 1.0 * fieldWeight);
      }
    }
  }
}

function buildCharTrigramVector(text: string, weight: number): Map<string, number> {
  const vec = new Map<string, number>();
  addSubwordFeatures(vec, text, weight);
  return vec;
}
