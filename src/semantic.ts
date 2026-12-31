import { IndexedSymbol } from "./types.js";
import { tokenizeForSearch } from "./util.js";

const MIN_COSINE_THRESHOLD = 0.12;

/**
 * Lightweight, zero-dependency local semantic-lexical vector index using
 * character trigrams + stemmed identifier tokens with cosine similarity,
 * fused with BM25 via Reciprocal Rank Fusion (RRF).
 */
export class SubwordVectorIndex {
  private vectors = new Map<string, Map<string, number>>();
  private norms = new Map<string, number>();
  private isTest = new Map<string, boolean>();
  private isConstructor = new Map<string, boolean>();

  rebuild(symbols: IndexedSymbol[]): void {
    this.vectors.clear();
    this.norms.clear();
    this.isTest.clear();
    this.isConstructor.clear();
    this.upsertSymbols(symbols);
  }

  removeSymbols(ids: string[]): void {
    for (const id of ids) {
      this.vectors.delete(id);
      this.norms.delete(id);
      this.isTest.delete(id);
      this.isConstructor.delete(id);
    }
  }

  upsertSymbols(symbols: IndexedSymbol[]): void {
    for (const sym of symbols) {
      const text = `${sym.file} ${sym.name} ${sym.signature} ${sym.code.slice(0, 1200)}`;
      const vec = buildCharTrigramVector(text);
      this.vectors.set(sym.id, vec);
      this.norms.set(sym.id, vectorNorm(vec));
      this.isTest.set(sym.id, sym.kind === "test");
      this.isConstructor.set(sym.id, sym.name.endsWith(".constructor"));
    }
  }

  search(query: string, limit = 12): Array<{ id: string; score: number }> {
    const qVec = buildCharTrigramVector(query);
    const qNorm = vectorNorm(qVec);
    if (qNorm === 0) return [];
    const wantsConstructor = /\bconstructor\b/i.test(query);

    const out: Array<{ id: string; score: number }> = [];
    for (const [id, dVec] of this.vectors) {
      const dNorm = this.norms.get(id) ?? 0;
      if (dNorm === 0) continue;
      let dot = 0;
      for (const [k, qv] of qVec) {
        const dv = dVec.get(k);
        if (dv !== undefined) dot += qv * dv;
      }
      if (dot <= 0) continue;
      let score = dot / (qNorm * dNorm);
      if (score < MIN_COSINE_THRESHOLD) continue;
      if (this.isTest.get(id)) score *= 0.65;
      if (!wantsConstructor && this.isConstructor.get(id)) score *= 0.55;
      out.push({ id, score });
    }

    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

/**
 * Reciprocal Rank Fusion (RRF) combining BM25 rankings + subword cosine rankings.
 */
export function fuseRankingsRRF(
  lists: Array<Array<{ id: string; score: number }>>,
  limit = 10,
  k = 60
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const id = list[i].id;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1));
    }
  }
  return Array.from(scores.entries())
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function buildCharTrigramVector(text: string): Map<string, number> {
  const tokens = tokenizeForSearch(text);
  const vec = new Map<string, number>();
  for (const tok of tokens) {
    vec.set(`w:${tok}`, (vec.get(`w:${tok}`) ?? 0) + 2);
    // 5-char prefix stem catches "order"/"orders"/"ordered" and "refund"/"refunding"/"refundable"
    if (tok.length >= 5) {
      const stem = `s:${tok.slice(0, 5)}`;
      vec.set(stem, (vec.get(stem) ?? 0) + 1.5);
    }
    if (tok.length >= 3) {
      const padded = `^${tok}$`;
      for (let i = 0; i <= padded.length - 3; i++) {
        const g = padded.slice(i, i + 3);
        vec.set(g, (vec.get(g) ?? 0) + 1);
      }
    }
  }
  return vec;
}

function vectorNorm(vec: Map<string, number>): number {
  let sum = 0;
  for (const v of vec.values()) sum += v * v;
  return Math.sqrt(sum);
}
