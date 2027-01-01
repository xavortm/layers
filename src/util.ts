import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WORKSPACE_IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".layers",
  "coverage",
  ".next",
  ".worktrees",
  "vendor",
  "testdata",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".gradle",
]);

interface GitIgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

/**
 * Lightweight `.gitignore` matcher for workspace directory/file traversal.
 * Always ignores `WORKSPACE_IGNORED_DIRS` and parses root `.gitignore` patterns
 * (including `!` negation, trailing `/` dir-only rules, and `*`/`**` globs).
 */
export function createWorkspaceIgnoreMatcher(
  rootDir: string
): (relPosixPath: string, isDir: boolean) => boolean {
  const rules: GitIgnoreRule[] = [];
  const giPath = path.join(rootDir, ".gitignore");
  if (fs.existsSync(giPath)) {
    try {
      const lines = fs.readFileSync(giPath, "utf8").split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        let pat = line;
        let negated = false;
        if (pat.startsWith("!")) {
          negated = true;
          pat = pat.slice(1);
        }
        let dirOnly = false;
        if (pat.endsWith("/")) {
          dirOnly = true;
          pat = pat.slice(0, -1);
        }
        let anchored = false;
        if (pat.startsWith("/")) {
          anchored = true;
          pat = pat.slice(1);
        } else if (pat.includes("/")) {
          anchored = true;
        }
        if (!pat) continue;
        const regex = globToRegExp(anchored ? pat : `**/${pat}`);
        rules.push({ negated, dirOnly, anchored, regex });
      }
    } catch {
      // Ignore unreadable .gitignore
    }
  }

  return (relPosixPath: string, isDir: boolean): boolean => {
    const clean = relPosixPath.replace(/^\/+|\/+$/g, "");
    if (!clean) return false;
    const parts = clean.split("/");
    for (const seg of parts) {
      if (WORKSPACE_IGNORED_DIRS.has(seg)) return true;
    }
    let ignored = false;
    for (const r of rules) {
      if (r.dirOnly && !isDir) {
        // Also ignore files inside ignored directories
        let prefix = "";
        let matchedAncestor = false;
        for (let i = 0; i < parts.length - 1; i++) {
          prefix = i === 0 ? parts[i] : `${prefix}/${parts[i]}`;
          if (r.regex.test(prefix)) {
            matchedAncestor = true;
            break;
          }
        }
        if (matchedAncestor) ignored = !r.negated;
        continue;
      }
      if (r.regex.test(clean) || (!r.anchored && r.regex.test(parts[parts.length - 1]))) {
        ignored = !r.negated;
      }
    }
    return ignored;
  };
}

export function shortSha(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

export function fullSha(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

const BUILD_STAMP_FILES = [
  "daemon.js",
  "slicer.js",
  "editor.js",
  "indexer.js",
  "router.js",
  "ts-backend.js",
  "go-backend.js",
  "rust-backend.js",
  "layers-go",
  "layers-rs",
];

/**
 * Computes a lightweight build stamp from mtime/size of compiled dist artifacts
 * so clients automatically restart stale daemons after `npm run build`.
 */
export function getBuildStamp(distDir: string): string {
  const parts: string[] = [];
  for (const name of BUILD_STAMP_FILES) {
    const p = path.join(distDir, name);
    try {
      const st = fs.statSync(p);
      parts.push(`${name}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      // Optional binary not built yet
    }
  }
  return parts.length > 0 ? shortSha(parts.join("|")) : "dev";
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Resolves symlinks even when the leaf/subpath does not exist yet by walking up
 * to the nearest existing ancestor, resolving its realpath, and re-appending the suffix.
 */
export function canonicalRoot(rootDir: string): string {
  const resolved = path.resolve(rootDir);
  let cur = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    const realAncestor = fs.realpathSync(cur);
    return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
  } catch {
    return resolved;
  }
}

export function toPosixRel(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).split(path.sep).join("/");
}

/**
 * Resolves a path strictly inside `rootDir`, preventing path traversal and
 * symlink escapes even for non-existent target files.
 */
export function toAbsPath(rootDir: string, relOrAbs: string): string {
  const root = canonicalRoot(rootDir);
  const raw = path.isAbsolute(relOrAbs)
    ? path.normalize(relOrAbs)
    : path.resolve(root, relOrAbs);
  const checkPath = canonicalRoot(raw);
  if (checkPath !== root && !checkPath.startsWith(root + path.sep)) {
    throw new Error(`Path escapes workspace root: ${relOrAbs}`);
  }
  return checkPath;
}

/**
 * Re-indents replacement lines 2..N to match `targetColumn` using `indentChar` (" " or "\t")
 * without corrupting already-aligned blocks or multi-line template literals.
 */
export function reindentReplacement(
  code: string,
  targetColumn: number,
  indentChar = " "
): string {
  const lines = code.split("\n");
  if (lines.length <= 1) return code.trimStart();

  const firstLeading = lines[0].match(/^[ \t]*/)?.[0].length ?? 0;
  lines[0] = lines[0].slice(firstLeading);

  if (targetColumn <= 0) {
    return lines.join("\n");
  }

  let lastNonEmpty = "";
  for (let i = lines.length - 1; i >= 1; i--) {
    if (lines[i].trim().length > 0) {
      lastNonEmpty = lines[i];
      break;
    }
  }
  const lastLeading = lastNonEmpty.match(/^[ \t]*/)?.[0].length ?? 0;

  if (firstLeading > 0) {
    const delta = targetColumn - firstLeading;
    if (delta === 0) return lines.join("\n");
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim().length === 0) continue;
      if (delta > 0) {
        lines[i] = indentChar.repeat(delta) + lines[i];
      } else {
        const remove = Math.min(-delta, lines[i].match(/^[ \t]*/)?.[0].length ?? 0);
        lines[i] = lines[i].slice(remove);
      }
    }
    return lines.join("\n");
  }

  if (lastLeading >= targetColumn) {
    return lines.join("\n");
  }

  const pad = indentChar.repeat(targetColumn);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim().length === 0) continue;
    lines[i] = pad + lines[i];
  }
  return lines.join("\n");
}

/**
 * Fast single-pass splitter for camelCase, PascalCase, snake_case, and path segments
 * into lowercase search tokens (zero regexes / intermediate allocations).
 */
export function tokenizeForSearch(text: string): string[] {
  const out: string[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    // Skip non-identifier chars
    while (i < len) {
      const c = text.charCodeAt(i);
      if (
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95
      ) {
        break;
      }
      i++;
    }
    if (i >= len) break;

    const tokStart = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95
      ) {
        i++;
      } else {
        break;
      }
    }
    const tokEnd = i;
    let partsCount = 0;
    let segStart = tokStart;

    for (let j = tokStart; j <= tokEnd; j++) {
      let split = false;
      if (j === tokEnd) {
        split = true;
      } else {
        const c = text.charCodeAt(j);
        if (c === 95) {
          split = true;
        } else if (j > segStart && c >= 65 && c <= 90) {
          const prev = text.charCodeAt(j - 1);
          const prevLowerOrDigit =
            (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
          const nextLower =
            j + 1 < tokEnd &&
            text.charCodeAt(j + 1) >= 97 &&
            text.charCodeAt(j + 1) <= 122;
          if (prevLowerOrDigit || (prev >= 65 && prev <= 90 && nextLower)) {
            split = true;
          }
        }
      }

      if (split) {
        const segLen = j - segStart;
        if (segLen >= 2) {
          out.push(text.slice(segStart, j).toLowerCase());
        }
        if (segLen > 0) partsCount++;
        segStart = j < tokEnd && text.charCodeAt(j) === 95 ? j + 1 : j;
      }
    }

    if (partsCount > 1 && tokEnd - tokStart >= 2) {
      out.push(text.slice(tokStart, tokEnd).toLowerCase());
    }
  }

  return out;
}

export function globToRegExp(glob: string): RegExp {
  const DOUBLE_STAR_SLASH = "\u0000";
  const DOUBLE_STAR = "\u0001";
  const pattern = glob
    .replace(/\*\*\//g, DOUBLE_STAR_SLASH)
    .replace(/\*\*/g, DOUBLE_STAR)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(new RegExp(DOUBLE_STAR_SLASH, "g"), "(?:.*/)?")
    .replace(new RegExp(DOUBLE_STAR, "g"), ".*");
  return new RegExp(`^${pattern}$`);
}

const IMPORT_BLOCK_RE = /^(?:import\s|from\s+\S+\s+import\s|use\s|#include\s)/;
const IMPORT_SPLIT_RE = /\n(?=(?:import\s|from\s+\S+\s+import\s|use\s|#include\s))/;

export function deduplicateScopeBlocks(
  scope: string,
  seenBlocks: Set<string>,
  seenImports: Set<string>
): string {
  const novelBlocks: string[] = [];
  for (const block of scope.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (IMPORT_BLOCK_RE.test(trimmed)) {
      const stmts = trimmed.split(IMPORT_SPLIT_RE);
      const novelStmts: string[] = [];
      for (const s of stmts) {
        const key = s.trim();
        if (!seenImports.has(key)) {
          seenImports.add(key);
          novelStmts.push(s);
        }
      }
      if (novelStmts.length > 0) {
        novelBlocks.push(novelStmts.join("\n"));
      }
    } else if (!seenBlocks.has(trimmed)) {
      seenBlocks.add(trimmed);
      novelBlocks.push(block);
    }
  }
  return novelBlocks.join("\n\n");
}

export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const SUPPORTED_GATE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".go", ".rs"]);

export interface WorkspaceGateOptions {
  minFileLines?: number;
  minTotalLines?: number;
  maxFilesToScan?: number;
  maxDirsToVisit?: number;
}

/**
 * Fast, bounded workspace check used by `--auto-gate` to decide whether exposing
 * `layers` MCP tools is worthwhile for the given root(s).
 * Returns `true` as soon as any supported TS/Go/Rust file has >= `minFileLines`
 * (default 400), total supported LOC >= `minTotalLines` (default `minFileLines * 4`),
 * or the scan hits its traversal budget (fail-open on large/multi-project roots).
 */
export function shouldEnableLayersForRoots(
  roots: Iterable<string>,
  opts: WorkspaceGateOptions = {}
): boolean {
  const minFileLines = Math.max(1, Math.floor(opts.minFileLines ?? 400));
  const minTotalLines = Math.max(minFileLines, Math.floor(opts.minTotalLines ?? minFileLines * 4));
  const maxFilesToScan = Math.max(10, Math.floor(opts.maxFilesToScan ?? 250));
  const maxDirsToVisit = Math.max(10, Math.floor(opts.maxDirsToVisit ?? 150));

  let totalLines = 0;
  let scannedFiles = 0;
  let visitedDirs = 0;

  for (const rootDir of roots) {
    if (!rootDir || !fs.existsSync(rootDir)) continue;
    let isIgnored: (rel: string, isDir: boolean) => boolean;
    try {
      isIgnored = createWorkspaceIgnoreMatcher(rootDir);
    } catch {
      isIgnored = () => false;
    }

    const queue: string[] = [""];
    while (queue.length > 0) {
      if (visitedDirs >= maxDirsToVisit || scannedFiles >= maxFilesToScan) {
        return true; // Fail-open for large or multi-project workspaces
      }
      const relDir = queue.shift()!;
      visitedDirs++;
      const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (WORKSPACE_IGNORED_DIRS.has(entry.name) || isIgnored(relPath, true)) continue;
          queue.push(relPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!SUPPORTED_GATE_EXTS.has(ext)) continue;
          if (isIgnored(relPath, false)) continue;

          scannedFiles++;
          if (scannedFiles > maxFilesToScan) return true;

          const absFile = path.join(absDir, entry.name);
          try {
            const stat = fs.statSync(absFile);
            if (stat.size === 0) continue;
            if (stat.size >= 512_000) return true;
            const buf = fs.readFileSync(absFile);
            let newlines = 0;
            for (let i = 0; i < buf.length; i++) {
              if (buf[i] === 0x0a) newlines++;
            }
            const lines = newlines + (buf[buf.length - 1] === 0x0a ? 0 : 1);
            if (lines >= minFileLines) return true;
            totalLines += lines;
            if (totalLines >= minTotalLines) return true;
          } catch {
            // ignore unreadable file
          }
        }
      }
    }
  }

  return false;
}
