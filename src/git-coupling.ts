import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CoChangeNeighbor {
  file: string;
  count: number;
  confidence: number; // P(fileB | fileA)
}

/**
 * Builds a lightweight temporal coupling graph from recent `git log` history
 * so `layers_slice` surfaces historically co-changed files (schemas, configs,
 * routes, migrations) that no static compiler/LSP can see.
 */
export class GitCouplingIndex {
  private fileCounts = new Map<string, number>();
  private pairCounts = new Map<string, Map<string, number>>();
  private ready = false;

  isReady(): boolean {
    return this.ready;
  }

  getCoChanged(relFile: string, limit = 4, minCount = 2): CoChangeNeighbor[] {
    const baseCount = this.fileCounts.get(relFile) ?? 0;
    if (baseCount === 0) return [];
    const neighbors = this.pairCounts.get(relFile);
    if (!neighbors) return [];

    const out: CoChangeNeighbor[] = [];
    for (const [other, count] of neighbors) {
      if (count < minCount) continue;
      const confidence = Number((count / baseCount).toFixed(2));
      if (confidence < 0.25) continue;
      out.push({ file: other, count, confidence });
    }
    return out
      .sort((a, b) => b.confidence - a.confidence || b.count - a.count)
      .slice(0, limit);
  }

  async build(rootDir: string, maxCommits = 300): Promise<void> {
    if (!fs.existsSync(path.join(rootDir, ".git"))) {
      this.ready = true;
      return;
    }
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["log", `--max-count=${maxCommits}`, "--name-only", "--pretty=format:---COMMIT---"],
        { cwd: rootDir, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }
      );

      const nextFileCounts = new Map<string, number>();
      const nextPairCounts = new Map<string, Map<string, number>>();

      const commits = stdout.split("---COMMIT---");
      for (const block of commits) {
        const files = Array.from(
          new Set(
            block
              .split("\n")
              .map((l) => l.trim())
              .filter((l) => l.length > 0 && !l.startsWith(".layers/"))
          )
        );
        // Skip mega-commits (e.g. initial import or formatting sweeps > 25 files)
        if (files.length < 2 || files.length > 25) continue;

        for (const f of files) {
          nextFileCounts.set(f, (nextFileCounts.get(f) ?? 0) + 1);
        }
        for (let i = 0; i < files.length; i++) {
          const a = files[i];
          let mapA = nextPairCounts.get(a);
          if (!mapA) {
            mapA = new Map();
            nextPairCounts.set(a, mapA);
          }
          for (let j = 0; j < files.length; j++) {
            if (i === j) continue;
            const b = files[j];
            mapA.set(b, (mapA.get(b) ?? 0) + 1);
          }
        }
      }

      this.fileCounts = nextFileCounts;
      this.pairCounts = nextPairCounts;
      this.ready = true;
    } catch {
      this.ready = true;
    }
  }
}
