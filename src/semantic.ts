import { IndexedSymbol } from "./types.js";
import { tokenizeForSearch } from "./util.js";

const MIN_COSINE_THRESHOLD = 0.08;

/**
 * Zero-dependency IDF-weighted inverted subword index (character trigrams +
 * prefix stems + identifier tokens). Uses sparse posting lists instead of O(N)
 * full-corpus scans for fast, high-precision retrieval on large codebases.
 */
export class SubwordVectorIndex {
  private idToDoc = new Map<string, number>();
  private docToId: Array<string | undefined> = [];
  private docFeatures = new Map<number, Map<string, number>>();
  private postings = new Map<string, Map<number, number>>(); // feature -> (docId -> tf)
  private docNorms = new Map<number, number>();
  private normsDirty = true;
  private isTest = new Map<number, boolean>();
  private isConstructor = new Map<number, boolean>();
  private activeCount = 0;

  rebuild(symbols: IndexedSymbol[]): void {
    this.idToDoc.clear();
    this.docToId = [];
    this.docFeatures.clear();
    this.postings.clear();
    this.docNorms.clear();
    this.isTest.clear();
    this.isConstructor.clear();
    this.activeCount = 0;
    this.normsDirty = true;
    this.upsertSymbols(symbols);
  }

  removeSymbols(ids: string[]): void {
    for (const id of ids) {
      const docId = this.idToDoc.get(id);
      if (docId === undefined) continue;
      this.idToDoc.delete(id);
      this.docToId[docId] = undefined;
      const feats = this.docFeatures.get(docId);
      if (feats) {
        for (const feat of feats.keys()) {
          const p = this.postings.get(feat);
          if (p) {
            p.delete(docId);
            if (p.size === 0) this.postings.delete(feat);
          }
        }
        this.docFeatures.delete(docId);
      }
      this.docNorms.delete(docId);
      this.isTest.delete(docId);
      this.isConstructor.delete(docId);
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.normsDirty = true;
    }
  }

  upsertSymbols(symbols: IndexedSymbol[]): void {
    if (symbols.length === 0) return;
    // Remove any existing versions first so postings stay exact
    const existing = symbols.filter((s) => this.idToDoc.has(s.id)).map((s) => s.id);
    if (existing.length > 0) this.removeSymbols(existing);

    for (const sym of symbols) {
      const docId = this.docToId.length;
      this.docToId.push(sym.id);
      this.idToDoc.set(sym.id, docId);
      this.activeCount++;

      // Weight symbol name + signature higher than body for subword matching
      const vec = buildFieldedSubwordVector(
        sym.name,
        `${sym.file} ${sym.signature}`,
        sym.code.slice(0, 1200)
      );
      this.docFeatures.set(docId, vec);
      for (const [feat, tf] of vec) {
        let p = this.postings.get(feat);
        if (!p) {
          p = new Map();
          this.postings.set(feat, p);
        }
        p.set(docId, tf);
      }
      this.isTest.set(docId, sym.kind === "test");
      this.isConstructor.set(
        docId,
        sym.name.endsWith(".constructor") || sym.name.endsWith(".__init__")
      );
    }
    this.normsDirty = true;
  }

  private ensureNorms(): void {
    if (!this.normsDirty) return;
    this.normsDirty = false;
    this.docNorms.clear();
    const N = Math.max(this.activeCount, 1);

    for (const [docId, feats] of this.docFeatures) {
      let sumSq = 0;
      for (const [feat, tf] of feats) {
        const df = this.postings.get(feat)?.size ?? 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const w = tf * idf;
        sumSq += w * w;
      }
      this.docNorms.set(docId, Math.sqrt(sumSq));
    }
  }

  search(query: string, limit = 12): Array<{ id: string; score: number }> {
    if (this.activeCount === 0) return [];
    const qRaw = buildCharTrigramVector(query, 1.0);
    if (qRaw.size === 0) return [];
    this.ensureNorms();

    const N = Math.max(this.activeCount, 1);
    const dots = new Map<number, number>();
    let qNormSq = 0;

    for (const [feat, qtf] of qRaw) {
      const posting = this.postings.get(feat);
      if (!posting || posting.size === 0) continue;
      const df = posting.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const qw = qtf * idf;
      qNormSq += qw * qw;
      const qwIdf = qw * idf;
      for (const [docId, dtf] of posting) {
        dots.set(docId, (dots.get(docId) ?? 0) + qwIdf * dtf);
      }
    }

    const qNorm = Math.sqrt(qNormSq);
    if (qNorm === 0) return [];
    const wantsConstructor = /\bconstructor\b/i.test(query);

    const out: Array<{ id: string; score: number }> = [];
    for (const [docId, dot] of dots) {
      if (dot <= 0) continue;
      const dNorm = this.docNorms.get(docId) ?? 0;
      if (dNorm === 0) continue;
      let score = dot / (qNorm * dNorm);
      if (score < MIN_COSINE_THRESHOLD) continue;
      if (this.isTest.get(docId)) score *= 0.65;
      if (!wantsConstructor && this.isConstructor.get(docId)) score *= 0.55;
      const symId = this.docToId[docId];
      if (symId) out.push({ id: symId, score });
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

function buildFieldedSubwordVector(
  name: string,
  header: string,
  body: string
): Map<string, number> {
  const vec = new Map<string, number>();
  addSubwordFeatures(vec, name, 2.5);
  addSubwordFeatures(vec, header, 1.4);
  addSubwordFeatures(vec, body, 1.0);
  // Sublinear TF damping: 1 + ln(tf) keeps long bodies from overwhelming names
  for (const [k, v] of vec) {
    vec.set(k, 1 + Math.log(v));
  }
  return vec;
}

function buildCharTrigramVector(text: string, weight: number): Map<string, number> {
  const vec = new Map<string, number>();
  addSubwordFeatures(vec, text, weight);
  return vec;
}
