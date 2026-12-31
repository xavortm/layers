import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { canonicalRoot, globToRegExp } from "./util.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".layers",
  "coverage",
  ".next",
  ".worktrees",
]);

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    if (IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      // Skip nested git repos / worktrees (e.g. fixture repos or submodules)
      if (fs.existsSync(path.join(full, ".git"))) continue;
      walkTsFiles(full, out);
    } else if (
      e.isFile() &&
      /\.(ts|tsx|mts|cts)$/.test(e.name) &&
      !e.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

export class HotTsHost {
  readonly rootDir: string;
  private _compilerOptions!: ts.CompilerOptions;
  private fileNames!: Set<string>;
  private versions = new Map<string, number>();
  private snapshots = new Map<string, ts.IScriptSnapshot>();
  private service!: ts.LanguageService;

  constructor(rootDir: string) {
    this.rootDir = canonicalRoot(rootDir);
    this.initService();
  }

  get compilerOptions(): ts.CompilerOptions {
    return this._compilerOptions;
  }

  /**
   * Reloads tsconfig.json / project references and recreates the LanguageService.
   * Called automatically when tsconfig*.json changes on disk.
   */
  reloadConfig(): void {
    try {
      this.service?.dispose();
    } catch {
      // ignore
    }
    this.versions.clear();
    this.snapshots.clear();
    this.initService();
  }

  private initService(): void {
    const { options, files } = this.loadProjectConfig();
    this._compilerOptions = options;
    this.fileNames = new Set(files);

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => Array.from(this.fileNames),
      getScriptVersion: (fileName) => String(this.versions.get(path.resolve(fileName)) ?? 0),
      getScriptSnapshot: (fileName) => {
        const abs = path.resolve(fileName);
        const cached = this.snapshots.get(abs);
        if (cached) return cached;
        if (!fs.existsSync(abs)) return undefined;
        try {
          const text = fs.readFileSync(abs, "utf8");
          const snap = ts.ScriptSnapshot.fromString(text);
          this.snapshots.set(abs, snap);
          return snap;
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => this.rootDir,
      getCompilationSettings: () => this._compilerOptions,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
    };

    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  private loadProjectConfig(): { options: ts.CompilerOptions; files: string[] } {
    const foundCfg = ts.findConfigFile(this.rootDir, ts.sys.fileExists, "tsconfig.json");
    // Only use tsconfig.json if it lives inside rootDir (never walk up to a parent workspace)
    const configPath =
      foundCfg &&
      (path.resolve(foundCfg).startsWith(this.rootDir + path.sep) ||
        path.dirname(path.resolve(foundCfg)) === this.rootDir)
        ? foundCfg
        : undefined;
    let options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      allowJs: false,
      noEmit: true,
    };
    const fileSet = new Set<string>();
    const mergedPaths: ts.MapLike<string[]> = {};
    const visitedConfigs = new Set<string>();
    const excludeRegexes: RegExp[] = [];

    const loadConfigRecursive = (cfgPath: string, depth: number, isRoot: boolean) => {
      const absCfg = path.resolve(cfgPath);
      if (depth > 3 || visitedConfigs.has(absCfg) || !fs.existsSync(absCfg)) return;
      visitedConfigs.add(absCfg);

      const readRes = ts.readConfigFile(absCfg, ts.sys.readFile);
      if (readRes.error) return;
      const cfgDir = path.dirname(absCfg);
      const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, cfgDir);

      if (isRoot && Array.isArray(readRes.config?.exclude)) {
        for (const pat of readRes.config.exclude as unknown[]) {
          if (typeof pat !== "string" || !pat.trim()) continue;
          const norm = pat.replace(/^\.\//, "").replace(/\/+$/, "");
          // Never exclude test patterns — we explicitly merge workspace tests
          if (/\b(test|spec)\b/i.test(norm)) continue;
          const relFromRoot = path.relative(this.rootDir, path.resolve(cfgDir, norm)).split(path.sep).join("/");
          if (!relFromRoot || relFromRoot.startsWith("..")) continue;
          excludeRegexes.push(globToRegExp(relFromRoot));
          excludeRegexes.push(globToRegExp(`${relFromRoot}/**`));
        }
      }

      if (isRoot) {
        options = { ...parsed.options, noEmit: true };
      } else {
        // Inherit permissive syntax flags from sub-configs (e.g. JSX, decorators)
        if (parsed.options.jsx && !options.jsx) options.jsx = parsed.options.jsx;
        if (parsed.options.experimentalDecorators) options.experimentalDecorators = true;
      }

      if (parsed.options.paths) {
        const base = parsed.options.baseUrl
          ? path.resolve(cfgDir, parsed.options.baseUrl)
          : cfgDir;
        for (const [alias, targets] of Object.entries(parsed.options.paths)) {
          if (!mergedPaths[alias]) {
            mergedPaths[alias] = targets.map((t) =>
              path.relative(this.rootDir, path.resolve(base, t))
            );
          }
        }
      }

      for (const f of parsed.fileNames) {
        fileSet.add(path.resolve(f));
      }

      // Follow TypeScript project references (solution-style monorepos)
      if (parsed.projectReferences) {
        for (const ref of parsed.projectReferences) {
          const refPath = path.resolve(cfgDir, ref.path);
          const subCfg = fs.existsSync(refPath) && fs.statSync(refPath).isDirectory()
            ? path.join(refPath, "tsconfig.json")
            : refPath;
          loadConfigRecursive(subCfg, depth + 1, false);
        }
      }
    };

    if (configPath) {
      loadConfigRecursive(configPath, 0, true);
    }

    // Merge tsconfig.test.json / tsconfig.vitest.json if present
    for (const testCfg of ["tsconfig.test.json", "tsconfig.vitest.json"]) {
      loadConfigRecursive(path.join(this.rootDir, testCfg), 1, false);
    }

    if (Object.keys(mergedPaths).length > 0) {
      const targetBase = options.baseUrl
        ? path.resolve(this.rootDir, options.baseUrl)
        : this.rootDir;
      options.baseUrl = targetBase;
      const rebased: ts.MapLike<string[]> = {};
      for (const [alias, targets] of Object.entries(mergedPaths)) {
        rebased[alias] = targets.map((t) =>
          path.relative(targetBase, path.resolve(this.rootDir, t)).split(path.sep).join("/")
        );
      }
      options.paths = { ...rebased, ...(options.paths ?? {}) };
    }

    // Always include workspace *.test.ts / *.spec.ts files (respecting non-test tsconfig excludes like deno/ or examples/)
    const discovered = walkTsFiles(this.rootDir);
    const includeAllDiscovered = fileSet.size === 0;
    for (const f of discovered) {
      const abs = path.resolve(f);
      const rel = path.relative(this.rootDir, abs).split(path.sep).join("/");
      if (excludeRegexes.some((re) => re.test(rel))) continue;
      if (includeAllDiscovered || /\.(test|spec)\.(ts|tsx|mts|cts)$/.test(abs)) {
        fileSet.add(abs);
      }
    }

    return { options, files: Array.from(fileSet) };
  }

  getLanguageService(): ts.LanguageService {
    return this.service;
  }

  getProgram(): ts.Program {
    const program = this.service.getProgram();
    if (!program) {
      throw new Error("TypeScript LanguageService failed to produce a Program");
    }
    return program;
  }

  getProjectFiles(): string[] {
    return Array.from(this.fileNames);
  }

  hasFile(absPath: string): boolean {
    return this.fileNames.has(path.resolve(absPath));
  }

  /**
   * Bumps version & refreshes snapshot for an updated or newly created file.
   */
  notifyFileChanged(absPath: string, newContent?: string): void {
    const abs = path.resolve(absPath);
    if (!fs.existsSync(abs) && newContent === undefined) {
      this.fileNames.delete(abs);
      this.snapshots.delete(abs);
      this.versions.set(abs, (this.versions.get(abs) ?? 0) + 1);
      return;
    }

    if (/\.(ts|tsx|mts|cts)$/.test(abs) && !abs.endsWith(".d.ts")) {
      this.fileNames.add(abs);
    }

    const text = newContent ?? fs.readFileSync(abs, "utf8");
    this.snapshots.set(abs, ts.ScriptSnapshot.fromString(text));
    this.versions.set(abs, (this.versions.get(abs) ?? 0) + 1);
  }

  getFileText(absPath: string): string | undefined {
    const abs = path.resolve(absPath);
    const snap = this.snapshots.get(abs);
    if (snap) return snap.getText(0, snap.getLength());
    if (!fs.existsSync(abs)) return undefined;
    const text = fs.readFileSync(abs, "utf8");
    this.snapshots.set(abs, ts.ScriptSnapshot.fromString(text));
    return text;
  }

  dispose(): void {
    this.service.dispose();
  }
}
