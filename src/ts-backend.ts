import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import {
  AutoImportPlan,
  DiagnosticsResult,
  ExtractedEdge,
  IndexExtractionResult,
  LanguageBackend,
  PlanEditResult,
  RenameEditSpan,
  RenamePlan,
  SyntaxCheckResult,
} from "./backend.js";
import type { CoverageIndexResult, DynamicCoverageMap } from "./coverage.js";
import type { SymbolIndex } from "./indexer.js";
import { HotTsHost } from "./ts-host.js";
import {
  CompactDiagnostic,
  IndexedSymbol,
  SymbolKind,
  TestRunResult,
} from "./types.js";
import {
  reindentReplacement,
  shortSha,
  toAbsPath,
  toPosixRel,
  WORKSPACE_IGNORED_DIRS,
} from "./util.js";

const execFileAsync = promisify(execFile);

export class TsBackend implements LanguageBackend {
  readonly language = "typescript";
  readonly languages = ["typescript"];
  readonly rootDir: string;
  private tsHost: HotTsHost;
  private declKeyToId = new Map<string, string>(); // "rel:start:end" -> symbolId
  private fileDeclKeys = new Map<string, string[]>(); // relFile -> declKeys

  constructor(rootDir: string) {
    this.tsHost = new HotTsHost(rootDir);
    this.rootDir = this.tsHost.rootDir;
  }

  get compilerOptions(): ts.CompilerOptions {
    return this.tsHost.compilerOptions;
  }

  async getProjectFiles(): Promise<string[]> {
    return this.tsHost.getProjectFiles();
  }

  async hasFile(absPath: string): Promise<boolean> {
    return this.tsHost.hasFile(absPath);
  }

  ownsFile(absPathOrRel: string): boolean {
    return /\.(ts|tsx|mts|cts)$/.test(absPathOrRel) && !absPathOrRel.endsWith(".d.ts");
  }

  getFileText(absPath: string): string | undefined {
    return this.tsHost.getFileText(absPath);
  }

  async notifyFileChanged(absPath: string, newContent?: string): Promise<void> {
    this.tsHost.notifyFileChanged(absPath, newContent);
  }

  async reloadConfig(): Promise<void> {
    this.tsHost.reloadConfig();
  }

  dispose(): void {
    this.tsHost.dispose();
  }

  isSourceFile(relPath: string): boolean {
    return /\.(ts|tsx|mts|cts)$/.test(relPath) && !relPath.endsWith(".d.ts");
  }

  isConfigFile(relPath: string): boolean {
    return (
      relPath === "tsconfig.json" ||
      relPath === "tsconfig.test.json" ||
      relPath === "tsconfig.vitest.json" ||
      relPath.endsWith("/tsconfig.json")
    );
  }

  isTestFile(relPath: string): boolean {
    return /\.(test|spec)\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(relPath);
  }

  discoverTestFiles(): string[] {
    return discoverWorkspaceTestFiles(this.rootDir);
  }

  getLineCommentPrefix(_relPath: string): string {
    return "//";
  }

  async extractAll(): Promise<IndexExtractionResult> {
    this.declKeyToId.clear();
    this.fileDeclKeys.clear();

    const program = this.tsHost.getProgram();
    const checker = program.getTypeChecker();
    const projectFiles = new Set(this.tsHost.getProjectFiles());

    const symbolsByFile = new Map<string, IndexedSymbol[]>();
    const allSymbols = new Map<string, IndexedSymbol>();
    const sourceFiles: ts.SourceFile[] = [];

    for (const sf of program.getSourceFiles()) {
      if (sf.isDeclarationFile) continue;
      const abs = path.resolve(sf.fileName);
      if (!projectFiles.has(abs)) continue;
      sourceFiles.push(sf);
      const rel = toPosixRel(this.rootDir, sf.fileName);
      const syms = this.extractFileSymbols(sf);
      symbolsByFile.set(rel, syms);
      for (const s of syms) allSymbols.set(s.id, s);
    }

    const edges: ExtractedEdge[] = [];
    for (const sf of sourceFiles) {
      this.extractFileEdges(sf, checker, symbolsByFile, allSymbols, edges);
    }

    return { symbolsByFile, edges };
  }

  async extractSymbolsForFiles(relFiles: string[]): Promise<Map<string, IndexedSymbol[]>> {
    const program = this.tsHost.getProgram();
    const symbolsByFile = new Map<string, IndexedSymbol[]>();

    for (const rel of relFiles) {
      // Evict old declKeys for this file
      for (const dk of this.fileDeclKeys.get(rel) ?? []) {
        this.declKeyToId.delete(dk);
      }
      this.fileDeclKeys.delete(rel);

      const abs = path.resolve(this.rootDir, rel);
      const sf = program.getSourceFile(abs);
      if (sf && !sf.isDeclarationFile) {
        symbolsByFile.set(rel, this.extractFileSymbols(sf));
      } else {
        symbolsByFile.set(rel, []);
      }
    }

    return symbolsByFile;
  }

  async extractEdgesForFiles(
    relFiles: string[],
    allSymbols: Map<string, IndexedSymbol>
  ): Promise<ExtractedEdge[]> {
    const program = this.tsHost.getProgram();
    const checker = program.getTypeChecker();

    const symbolsByFile = new Map<string, IndexedSymbol[]>();
    for (const s of allSymbols.values()) {
      let arr = symbolsByFile.get(s.file);
      if (!arr) {
        arr = [];
        symbolsByFile.set(s.file, arr);
      }
      arr.push(s);
    }

    const edges: ExtractedEdge[] = [];
    for (const rel of relFiles) {
      const abs = path.resolve(this.rootDir, rel);
      const sf = program.getSourceFile(abs);
      if (sf && !sf.isDeclarationFile) {
        this.extractFileEdges(sf, checker, symbolsByFile, allSymbols, edges);
      }
    }
    return edges;
  }

  async extractEnclosingScope(
    sym: IndexedSymbol,
    index: SymbolIndex,
    omitLocalSymbolIds?: Set<string>
  ): Promise<string | undefined> {
    const abs = toAbsPath(this.rootDir, sym.file);
    const sf = this.tsHost.getProgram().getSourceFile(abs);
    if (!sf) return undefined;

    const parts: string[] = [];
    const codeTokens = new Set(sym.code.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []);

    // 1. Imports (count actual lines, not just ImportDeclaration nodes)
    const importStmts: string[] = [];
    let totalImportLines = 0;
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt)) {
        const txt = stmt.getText(sf);
        importStmts.push(txt);
        totalImportLines += txt.split("\n").length;
      }
    }
    if (importStmts.length > 0) {
      if (totalImportLines <= 15) {
        parts.push(importStmts.join("\n"));
      } else {
        const filtered = importStmts.filter((stmtTxt) => {
          const ids = stmtTxt.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
          return ids.some((id) => codeTokens.has(id));
        });
        if (filtered.length > 0) parts.push(filtered.join("\n"));
      }
    }

    // 2. Module-local referenced consts (use actual semantic references, not naive text collisions)
    const localConsts: string[] = [];
    let constLines = 0;
    const semanticRefs = new Set(index.getReferences(sym.id));
    const isTypeOnlyDecl = sym.kind === "interface" || sym.kind === "type" || sym.kind === "enum";
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if (stmt.getStart(sf) >= sym.start && stmt.getEnd() <= sym.end) continue;
      const decls = stmt.declarationList.declarations;
      const declIds = decls
        .filter((d) => ts.isIdentifier(d.name))
        .map((d) => `${sym.file}::${(d.name as ts.Identifier).text}`);
      if (omitLocalSymbolIds && declIds.some((id) => omitLocalSymbolIds.has(id))) {
        continue;
      }
      const isIndexedLocal = declIds.some((id) => index.getSymbol(id) !== undefined);
      const referenced = isIndexedLocal
        ? declIds.some((id) => semanticRefs.has(id))
        : !isTypeOnlyDecl &&
          decls.some((d) => ts.isIdentifier(d.name) && codeTokens.has(d.name.text));
      if (!referenced) continue;
      const txt = stmt.getText(sf);
      const lineCount = txt.split("\n").length;
      if (constLines + lineCount <= 20) {
        localConsts.push(txt);
        constLines += lineCount;
      }
    }
    if (localConsts.length > 0) {
      parts.push(localConsts.join("\n"));
    }

    // 3. Class fields & constructor header (for methods)
    if (sym.kind === "method" && sym.parentId) {
      const clsSym = index.getSymbol(sym.parentId);
      if (clsSym) {
        const clsNode = findNodeAtSpan(sf, clsSym.start, clsSym.end, ts.isClassDeclaration);
        if (clsNode) {
          const firstMemberStart =
            clsNode.members.length > 0 ? clsNode.members[0].getFullStart() : clsNode.getEnd() - 1;
          const openBrace = sf.text.lastIndexOf("{", firstMemberStart);
          const header = (
            openBrace > clsNode.getStart(sf)
              ? sf.text.slice(clsNode.getStart(sf), openBrace)
              : `class ${clsSym.name}`
          ).trim();
          const isSelfCtor = sym.name.endsWith(".constructor");
          const fields: string[] = [];
          for (const m of clsNode.members) {
            if (ts.isPropertyDeclaration(m)) {
              if (
                m.initializer &&
                (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer)) &&
                m.initializer.body &&
                ts.isBlock(m.initializer.body)
              ) {
                const head = sf.text.slice(m.getStart(sf), m.initializer.body.getStart(sf)).trim();
                fields.push("  " + head + " { ... };");
              } else {
                const txt = m.getText(sf);
                fields.push("  " + (txt.split("\n").length > 4 ? txt.split("\n")[0] + " /* ... */" : txt));
              }
            } else if (ts.isConstructorDeclaration(m) && !isSelfCtor) {
              const cEnd = m.body ? m.body.getStart(sf) : m.getEnd();
              fields.push("  " + sf.text.slice(m.getStart(sf), cEnd).trim() + " { ... }");
            }
          }
          if (fields.length > 0) {
            parts.push(`${header} {\n${fields.slice(0, 15).join("\n")}\n}`);
          }
        }
      }
    }

    // 4. Test enclosing describe / beforeEach / vi.mock / let setup
    if (sym.kind === "test") {
      const testSetup: string[] = [];
      for (const stmt of sf.statements) {
        const txt = stmt.getText(sf);
        if (/^(vi|jest)\.mock\(/.test(txt)) {
          testSetup.push(txt);
        }
      }
      const walkDescribe = (node: ts.Node) => {
        const isDesc =
          ts.isCallExpression(node) &&
          (/^describe(\.(only|skip|concurrent|todo))?$/.test(node.expression.getText(sf)) ||
            (ts.isCallExpression(node.expression) &&
              /^describe(\.(only|skip|concurrent))?\.each$/.test(
                node.expression.expression.getText(sf)
              )) ||
            (ts.isTaggedTemplateExpression(node.expression) &&
              /^describe(\.(only|skip|concurrent))?\.each$/.test(
                node.expression.tag.getText(sf)
              )));
        if (isDesc && node.getStart(sf) <= sym.start && node.getEnd() >= sym.end) {
          const firstArg = node.arguments[0]?.getText(sf) ?? "";
          testSetup.push(`// inside describe(${firstArg})`);
          for (const arg of node.arguments) {
            if ((ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && ts.isBlock(arg.body)) {
              for (const child of arg.body.statements) {
                if (child.getStart(sf) === sym.start && child.getEnd() === sym.end) continue;
                const cText = child.getText(sf);
                if (
                  ts.isVariableStatement(child) ||
                  /^(beforeEach|beforeAll|afterEach|afterAll)\(/.test(cText)
                ) {
                  testSetup.push(cText);
                } else {
                  walkDescribe(child);
                }
              }
            }
          }
          return;
        }
        ts.forEachChild(node, walkDescribe);
      };
      ts.forEachChild(sf, walkDescribe);

      if (testSetup.length > 0) {
        parts.push(testSetup.join("\n"));
      }
    }

    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  async findAdditionalCallers(
    sym: IndexedSymbol,
    index: SymbolIndex
  ): Promise<Array<{ id?: string; file: string; line: number }>> {
    const out: Array<{ id?: string; file: string; line: number }> = [];
    try {
      const abs = toAbsPath(this.rootDir, sym.file);
      const ls = this.tsHost.getLanguageService();
      const refs = ls.findReferences(abs, sym.nameStart);
      if (refs) {
        const program = this.tsHost.getProgram();
        for (const group of refs) {
          for (const ref of group.references) {
            if (ref.isDefinition) continue;
            const refRel = toPosixRel(this.rootDir, ref.fileName);
            const sf = program.getSourceFile(ref.fileName);
            if (!sf) continue;
            const line = sf.getLineAndCharacterOfPosition(ref.textSpan.start).line + 1;
            const enc = index.findEnclosingSymbol(refRel, ref.textSpan.start);
            if (enc?.id === sym.id) continue;
            out.push({ id: enc?.id, file: refRel, line });
          }
        }
      }
    } catch {
      // Fall back silently to static edges
    }
    return out;
  }

  async findImplementations(
    sym: IndexedSymbol,
    index: SymbolIndex,
    limit: number
  ): Promise<string[]> {
    if (sym.kind !== "interface") return [];
    const out: string[] = [];
    const seen = new Set<string>();
    try {
      const abs = toAbsPath(this.rootDir, sym.file);
      const ls = this.tsHost.getLanguageService();
      const impls = ls.getImplementationAtPosition(abs, sym.nameStart) ?? [];
      for (const imp of impls) {
        if (out.length >= limit) break;
        const rel = toPosixRel(this.rootDir, imp.fileName);
        const enc = index.findEnclosingSymbol(rel, imp.textSpan.start);
        if (enc && !seen.has(enc.id)) {
          seen.add(enc.id);
          out.push(enc.id);
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  async validateSyntax(absPath: string, content: string): Promise<SyntaxCheckResult> {
    const sf = ts.createSourceFile(
      absPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      absPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const parseDiags =
      (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
    if (parseDiags.length > 0) {
      const d = parseDiags[0];
      const lc = d.start !== undefined ? getLineAndColumn(sf, d.start) : { line: 1, column: 0 };
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
      return { ok: false, line: lc.line, message: msg };
    }
    return { ok: true };
  }

  postProcessFileContent(_absPath: string, content: string): string {
    return mergeDuplicateNamedImports(content);
  }

  async planImport(_absPath: string, text: string, statement: string): Promise<PlanEditResult> {
    const insertAt = this.findTopInsertOffset(text);
    const stmt = statement.trim();
    return {
      ok: true,
      edits: [
        {
          start: insertAt,
          end: insertAt,
          replacement: insertAt > 0 ? `\n${stmt}` : `${stmt}\n`,
        },
      ],
    };
  }

  async planCreate(
    absPath: string,
    text: string,
    position: string,
    anchorSym: IndexedSymbol | undefined,
    code: string
  ): Promise<PlanEditResult> {
    if (position === "top") {
      const insertAt = this.findTopInsertOffset(text);
      return {
        ok: true,
        edits: [{ start: insertAt, end: insertAt, replacement: `\n${code}\n` }],
      };
    }
    if (position === "bottom") {
      const end = text.length;
      const prefix = end > 0 && !text.endsWith("\n") ? "\n\n" : end > 0 ? "\n" : "";
      return {
        ok: true,
        edits: [{ start: end, end, replacement: `${prefix}${code}\n` }],
      };
    }
    if (position.startsWith("after:")) {
      if (!anchorSym) return { ok: false, error: `Missing anchor for ${position}`, edits: [] };
      const indented = reindentReplacement(code, anchorSym.column);
      const pad = " ".repeat(anchorSym.column);
      return {
        ok: true,
        edits: [{ start: anchorSym.end, end: anchorSym.end, replacement: `\n\n${pad}${indented}` }],
      };
    }
    if (position.startsWith("inside:")) {
      if (!anchorSym) return { ok: false, error: `Missing anchor for ${position}`, edits: [] };
      const closeBrace = this.findContainerCloseBrace(text, absPath, anchorSym.start, anchorSym.end);
      if (closeBrace < anchorSym.start) {
        return { ok: false, error: `Container ${anchorSym.id} has no closing brace`, edits: [] };
      }
      const indentStep = this.detectIndentUnit(text);
      const indentCol = anchorSym.column + indentStep;
      const indented = reindentReplacement(code, indentCol);
      const pad = " ".repeat(indentCol);
      return {
        ok: true,
        edits: [
          {
            start: closeBrace,
            end: closeBrace,
            replacement: `\n${pad}${indented}\n${" ".repeat(anchorSym.column)}`,
          },
        ],
      };
    }
    return { ok: false, error: `Unsupported create position: ${position}`, edits: [] };
  }

  private findTopInsertOffset(text: string): number {
    let offset = 0;
    if (text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      offset = nl >= 0 ? nl + 1 : text.length;
    }
    const sf = ts.createSourceFile("tmp.ts", text, ts.ScriptTarget.Latest, true);
    let lastHeaderEnd = offset;
    for (const stmt of sf.statements) {
      const isUseStrict =
        ts.isExpressionStatement(stmt) &&
        ts.isStringLiteral(stmt.expression) &&
        stmt.expression.text === "use strict";
      if (ts.isImportDeclaration(stmt) || isUseStrict) {
        let end = stmt.getEnd();
        const nl = text.indexOf("\n", end);
        if (nl >= 0 && text.slice(end, nl).trim().startsWith("//")) {
          end = nl;
        }
        lastHeaderEnd = Math.max(lastHeaderEnd, end);
      } else {
        break;
      }
    }
    return lastHeaderEnd;
  }

  private findContainerCloseBrace(
    text: string,
    absPath: string,
    start: number,
    end: number
  ): number {
    const sf = ts.createSourceFile(
      absPath,
      text,
      ts.ScriptTarget.Latest,
      true,
      absPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const lastCloseBraceIn = (node: ts.Node): number => {
      const children = node.getChildren(sf);
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i].kind === ts.SyntaxKind.CloseBraceToken) {
          return children[i].getStart(sf);
        }
      }
      return -1;
    };
    let found = -1;
    const visit = (node: ts.Node) => {
      if (found >= 0) return;
      const nStart = node.getStart(sf);
      const nEnd = node.getEnd();
      if (nStart >= start && nEnd === end) {
        if (
          ts.isClassDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isEnumDeclaration(node) ||
          ts.isObjectLiteralExpression(node) ||
          ts.isModuleBlock(node)
        ) {
          found = lastCloseBraceIn(node);
          return;
        }
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isConstructorDeclaration(node)) &&
          node.body
        ) {
          found = lastCloseBraceIn(node.body);
          return;
        }
        if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
          found = lastCloseBraceIn(node.body);
          return;
        }
        if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
          const init = node.declarationList.declarations[0].initializer;
          if (init && ts.isObjectLiteralExpression(init)) {
            found = lastCloseBraceIn(init);
            return;
          }
          if (
            init &&
            (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
            ts.isBlock(init.body)
          ) {
            found = lastCloseBraceIn(init.body);
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return found;
  }

  private detectIndentUnit(text: string): number {
    let c2 = 0;
    let c4 = 0;
    for (const line of text.split("\n")) {
      const m = line.match(/^( +)\S/);
      if (!m) continue;
      if (m[1].length === 2) c2++;
      else if (m[1].length === 4) c4++;
    }
    return c4 >= 2 && (c2 === 0 || (c2 <= 1 && c4 > c2 * 4)) ? 4 : 2;
  }

  isValidIdentifier(name: string): boolean {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
  }

  async planAutoImports(touchedAbs: string[]): Promise<AutoImportPlan> {
    const ls = this.tsHost.getLanguageService();
    const applied: string[] = [];
    const ambiguous: Array<{ identifier: string; file: string; candidates: string[] }> = [];
    const seenAmbiguous = new Set<string>();
    const rootPrefix = this.rootDir + path.sep;
    const mutatedMap = new Map<string, string>(); // absPath -> final text

    for (const abs of touchedAbs) {
      if (!this.ownsFile(abs)) continue;
      const rel = toPosixRel(this.rootDir, abs);
      for (let iter = 0; iter < 10; iter++) {
        const diags = ls
          .getSemanticDiagnostics(abs)
          .filter((d) => (d.code === 2304 || d.code === 2552) && d.start !== undefined);
        if (diags.length === 0) break;

        let appliedOne = false;
        for (const d of diags) {
          const start = d.start!;
          const end = start + (d.length ?? 1);
          const sf = this.tsHost.getProgram().getSourceFile(abs);
          const ident = sf ? sf.text.slice(start, end) : "";
          const ambKey = `${rel}:${ident}`;
          if (seenAmbiguous.has(ambKey)) continue;

          const fixes = ls.getCodeFixesAtPosition(
            abs,
            start,
            end,
            [d.code],
            {},
            { importModuleSpecifierPreference: "relative" }
          );
          let importFixes = fixes.filter((f) => f.fixName === "import");
          if (importFixes.length > 1) {
            const directFixes = importFixes.filter(
              (f) => !/\/index(\.(ts|tsx|js|mjs|cjs))?["'`]/.test(f.description)
            );
            if (directFixes.length === 1) {
              importFixes = directFixes;
            }
          }
          if (importFixes.length === 1) {
            const fix = importFixes[0];
            let changed = false;
            for (const fileChange of fix.changes) {
              const targetAbs = path.resolve(fileChange.fileName);
              if (targetAbs !== this.rootDir && !targetAbs.startsWith(rootPrefix)) continue;
              const origText = mutatedMap.get(targetAbs) ?? this.tsHost.getFileText(targetAbs);
              if (origText === undefined) continue;
              let text = origText;
              const sorted = [...fileChange.textChanges].sort((a, b) => b.span.start - a.span.start);
              for (const tc of sorted) {
                text =
                  text.slice(0, tc.span.start) +
                  tc.newText +
                  text.slice(tc.span.start + tc.span.length);
              }
              text = mergeDuplicateNamedImports(text);
              mutatedMap.set(targetAbs, text);
              // Update in-memory snapshot for iterative fix resolution (Editor commits to disk)
              this.tsHost.notifyFileChanged(targetAbs, text);
              changed = true;
            }
            if (changed) {
              applied.push(`${rel}: ${fix.description}`);
              appliedOne = true;
              break;
            }
          } else if (importFixes.length > 1) {
            seenAmbiguous.add(ambKey);
            ambiguous.push({
              identifier: ident,
              file: rel,
              candidates: importFixes.slice(0, 5).map((f) => f.description),
            });
          }
        }
        if (!appliedOne) break;
      }
    }

    const edits = Array.from(mutatedMap.entries()).map(([absPath, newText]) => ({
      absPath,
      newText,
    }));
    return { applied, ambiguous, edits };
  }

  async collectDiagnostics(absFiles: string[], index: SymbolIndex): Promise<DiagnosticsResult> {
    const ls = this.tsHost.getLanguageService();
    const program = this.tsHost.getProgram();
    const out: CompactDiagnostic[] = [];

    for (const abs of absFiles) {
      if (!this.tsHost.hasFile(abs)) continue;
      const diags = ls.getSemanticDiagnostics(abs);
      const rel = toPosixRel(this.rootDir, abs);
      const sf = program.getSourceFile(abs);
      for (const d of diags) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        if (out.length >= 40) return { diagnostics: out, truncated: true };
        const line =
          sf && d.start !== undefined
            ? sf.getLineAndCharacterOfPosition(d.start).line + 1
            : 1;
        const sym =
          d.start !== undefined ? index.findEnclosingSymbol(rel, d.start) : undefined;
        out.push({
          file: rel,
          symbol: sym?.id,
          line,
          code: `TS${d.code}`,
          message: ts.flattenDiagnosticMessageText(d.messageText, " "),
        });
      }
    }
    return { diagnostics: out, truncated: false };
  }

  async computeRename(sym: IndexedSymbol, newName: string): Promise<RenamePlan> {
    const abs = toAbsPath(this.rootDir, sym.file);
    const ls = this.tsHost.getLanguageService();
    const info = ls.getRenameInfo(abs, sym.nameStart, {});
    if (!info.canRename) {
      return {
        ok: false,
        error: `Cannot rename ${sym.id}: ${info.localizedErrorMessage}`,
        totalLocations: 0,
        editsByFile: new Map(),
      };
    }

    const locations = ls.findRenameLocations(abs, sym.nameStart, false, false, {});
    if (!locations || locations.length === 0) {
      return {
        ok: false,
        error: `No rename locations found for ${sym.id}`,
        totalLocations: 0,
        editsByFile: new Map(),
      };
    }

    const editsByFile = new Map<string, RenameEditSpan[]>();
    const rootPrefix = this.rootDir + path.sep;
    for (const loc of locations) {
      const f = path.resolve(loc.fileName);
      if (f !== this.rootDir && !f.startsWith(rootPrefix)) continue;
      const list = editsByFile.get(f) ?? [];
      list.push({
        start: loc.textSpan.start,
        end: loc.textSpan.start + loc.textSpan.length,
        replacement: `${loc.prefixText ?? ""}${newName}${loc.suffixText ?? ""}`,
      });
      editsByFile.set(f, list);
    }

    return {
      ok: true,
      totalLocations: locations.length,
      editsByFile,
    };
  }

  async runTests(
    mode: "tests" | "tests_all",
    touchedAbs: string[],
    editedSymbolIds: Set<string>,
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<TestRunResult> {
    const allTestFiles = this.discoverTestFiles();

    if (allTestFiles.length === 0) {
      return {
        test_scope: "none (0 test files)",
        passed: true,
        summary: "No test files found",
        failures: [],
      };
    }

    let targetFiles: string[];
    let scopeLabel: string;

    if (mode === "tests_all") {
      targetFiles = allTestFiles;
      scopeLabel = `all (${allTestFiles.length} files)`;
    } else {
      const selected = new Set<string>();
      for (const abs of touchedAbs) {
        if (this.isTestFile(abs)) {
          selected.add(abs);
        }
        const base = path.basename(abs).replace(/\.(ts|tsx|mts|cts|js|mjs|cjs)$/, "");
        for (const tf of allTestFiles) {
          const tfBase = path.basename(tf);
          if (tfBase.startsWith(`${base}.test.`) || tfBase.startsWith(`${base}.spec.`)) {
            selected.add(tf);
          }
        }
      }
      for (const id of editedSymbolIds) {
        for (const testId of index.getTestedBy(id)) {
          const tSym = index.getSymbol(testId);
          if (tSym && this.isTestFile(tSym.file)) {
            selected.add(toAbsPath(this.rootDir, tSym.file));
          }
        }
        for (const relTest of coverage.getTestFilesForSymbol(id)) {
          if (!this.isTestFile(relTest)) continue;
          try {
            const absTest = toAbsPath(this.rootDir, relTest);
            if (fs.existsSync(absTest)) selected.add(absTest);
          } catch {
            // ignore
          }
        }
      }
      targetFiles = Array.from(selected);
      const covTag = coverage.isIndexed("typescript") ? ", v8-coverage" : "";
      if (targetFiles.length === 0) {
        return {
          test_scope: `targeted (0/${allTestFiles.length} files${covTag})`,
          passed: true,
          summary: "No directly linked test files; run verify='tests_all' for full suite",
          failures: [],
        };
      }
      scopeLabel = `targeted (${targetFiles.length}/${allTestFiles.length} files${covTag})`;
    }

    const relTargets = targetFiles.map((f) => toPosixRel(this.rootDir, f));
    const runner = detectTestRunner(this.rootDir, relTargets);
    if (!runner) {
      return {
        test_scope: scopeLabel,
        passed: false,
        summary: "No supported test runner (vitest, jest, or node --test) detected",
        failures: ["Install vitest/jest locally or configure package.json scripts.test"],
      };
    }

    try {
      const childEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;
      const { stdout } = await execFileAsync(runner.cmd, runner.args, {
        cwd: this.rootDir,
        env: childEnv,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const summaryLine =
        stdout
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /Tests\s+\d+|Test Files\s+\d+|ℹ pass|Tests:\s+\d+/.test(l))
          .join(" | ") || "Passed";
      return { test_scope: scopeLabel, passed: true, summary: summaryLine, failures: [] };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
      const lines = combined.split("\n").map((l) => l.trimEnd());
      const failureLines = lines
        .filter((l) => /FAIL|AssertionError|Expected|Received|Error:|×|✖|❯/.test(l))
        .slice(0, 25);
      const summaryLine =
        lines
          .map((l) => l.trim())
          .filter((l) => /Tests\s+\d+|Test Files\s+\d+|ℹ fail|Tests:\s+\d+/.test(l))
          .join(" | ") || "Test run failed";
      return {
        test_scope: scopeLabel,
        passed: false,
        summary: summaryLine,
        failures: failureLines.length > 0 ? failureLines : [e.message ?? "Unknown test error"],
      };
    }
  }

  async indexTestCoverage(
    index: SymbolIndex,
    coverage: DynamicCoverageMap
  ): Promise<CoverageIndexResult> {
    const allTestFiles = this.discoverTestFiles();
    return coverage.indexWorkspace(this.rootDir, index, allTestFiles);
  }

  // --- Internal TS AST symbol & edge extraction ---

  private recordDeclKeys(sym: IndexedSymbol, declNodes: ts.Node[]): void {
    const dKeys = this.fileDeclKeys.get(sym.file) ?? [];
    for (const n of declNodes) {
      const sf = n.getSourceFile();
      const key = `${sym.file}:${n.getStart(sf)}:${n.getEnd()}`;
      this.declKeyToId.set(key, sym.id);
      dKeys.push(key);
    }
    this.fileDeclKeys.set(sym.file, dKeys);
  }

  private extractFileSymbols(sf: ts.SourceFile): IndexedSymbol[] {
    const rel = toPosixRel(this.rootDir, sf.fileName);
    const out: IndexedSymbol[] = [];
    const usedIds = new Set<string>();
    const uniqueId = (base: string): string => {
      if (!usedIds.has(base)) {
        usedIds.add(base);
        return base;
      }
      let n = 2;
      while (usedIds.has(`${base}#${n}`)) n++;
      const res = `${base}#${n}`;
      usedIds.add(res);
      return res;
    };

    const push = (sym: IndexedSymbol, declNodes: ts.Node[]) => {
      out.push(sym);
      this.recordDeclKeys(sym, declNodes);
    };

    const stmts = sf.statements;
    let i = 0;
    while (i < stmts.length) {
      const stmt = stmts[i];

      // 1. FunctionDeclaration
      if (ts.isFunctionDeclaration(stmt)) {
        if (!stmt.name) {
          const span = getNodeSpanWithJsDoc(stmt, sf);
          const code = sf.text.slice(span.start, span.end);
          const lcStart = getLineAndColumn(sf, span.start);
          const lcEnd = getLineAndColumn(sf, span.end);
          const id = uniqueId(`${rel}::default`);
          push(
            {
              id,
              kind: "default",
              name: "default",
              file: rel,
              start: span.start,
              end: span.end,
              nameStart: stmt.getStart(sf),
              startLine: lcStart.line,
              endLine: lcEnd.line,
              column: lcStart.column,
              sha: shortSha(code),
              signature: buildFunctionSignature([stmt], sf),
              code,
              exported: hasExportModifier(stmt),
            },
            [stmt]
          );
          i++;
          continue;
        }
        const fnName = stmt.name.text;
        const group: ts.FunctionDeclaration[] = [stmt];
        let j = i + 1;
        while (j < stmts.length) {
          const next = stmts[j];
          if (ts.isFunctionDeclaration(next) && next.name?.text === fnName) {
            group.push(next);
            j++;
          } else {
            break;
          }
        }
        const firstSpan = getNodeSpanWithJsDoc(group[0], sf);
        const lastEnd = group[group.length - 1].getEnd();
        const code = sf.text.slice(firstSpan.start, lastEnd);
        const lcStart = getLineAndColumn(sf, firstSpan.start);
        const lcEnd = getLineAndColumn(sf, lastEnd);
        const lastDecl = group[group.length - 1];
        const sig = buildFunctionSignature(group, sf);
        const id = uniqueId(`${rel}::${fnName}`);
        push(
          {
            id,
            kind: "function",
            name: fnName,
            file: rel,
            start: firstSpan.start,
            end: lastEnd,
            nameStart: (lastDecl.name ?? stmt.name).getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: sig,
            code,
            exported: hasExportModifier(lastDecl),
          },
          group
        );
        i = j;
        continue;
      }

      // 2. ClassDeclaration + members
      if (ts.isClassDeclaration(stmt)) {
        const className = stmt.name?.text ?? "default";
        const span = getNodeSpanWithJsDoc(stmt, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const classId = uniqueId(`${rel}::${className}`);
        push(
          {
            id: classId,
            kind: stmt.name ? "class" : "default",
            name: className,
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: (stmt.name ?? stmt).getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: buildClassSignature(stmt, sf),
            code,
            exported: hasExportModifier(stmt),
          },
          [stmt]
        );

        let m = 0;
        while (m < stmt.members.length) {
          const member = stmt.members[m];
          if (ts.isConstructorDeclaration(member)) {
            const cSpan = getNodeSpanWithJsDoc(member, sf);
            const cCode = sf.text.slice(cSpan.start, cSpan.end);
            const cStart = getLineAndColumn(sf, cSpan.start);
            const cEnd = getLineAndColumn(sf, cSpan.end);
            const cId = uniqueId(`${rel}::${className}.constructor`);
            const cBodyEnd = member.body ? member.body.getStart(sf) : member.getEnd();
            push(
              {
                id: cId,
                kind: "method",
                name: `${className}.constructor`,
                file: rel,
                start: cSpan.start,
                end: cSpan.end,
                nameStart: member.getStart(sf),
                startLine: cStart.line,
                endLine: cEnd.line,
                column: cStart.column,
                sha: shortSha(cCode),
                signature: `${className}.${sf.text.slice(member.getStart(sf), cBodyEnd).trim().replace(/\s+/g, " ")};`,
                code: cCode,
                exported: hasExportModifier(stmt),
                parentId: classId,
              },
              [member]
            );
            m++;
            continue;
          }
          if (
            ts.isPropertyDeclaration(member) &&
            member.name &&
            member.initializer &&
            (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
          ) {
            const pName = member.name.getText(sf);
            const pSpan = getNodeSpanWithJsDoc(member, sf);
            const pCode = sf.text.slice(pSpan.start, pSpan.end);
            const pStart = getLineAndColumn(sf, pSpan.start);
            const pEnd = getLineAndColumn(sf, pSpan.end);
            const pId = uniqueId(`${rel}::${className}.${pName}`);
            push(
              {
                id: pId,
                kind: "method",
                name: `${className}.${pName}`,
                file: rel,
                start: pSpan.start,
                end: pSpan.end,
                nameStart: member.name.getStart(sf),
                startLine: pStart.line,
                endLine: pEnd.line,
                column: pStart.column,
                sha: shortSha(pCode),
                signature: `${className}.${pCode.split("\n")[0].slice(0, 120)}`,
                code: pCode,
                exported: hasExportModifier(stmt),
                parentId: classId,
              },
              [member]
            );
            m++;
            continue;
          }
          if (
            (ts.isMethodDeclaration(member) ||
              ts.isGetAccessorDeclaration(member) ||
              ts.isSetAccessorDeclaration(member)) &&
            member.name
          ) {
            const mName = member.name.getText(sf);
            const mGroup: ts.ClassElement[] = [member];
            let k = m + 1;
            if (ts.isMethodDeclaration(member)) {
              while (k < stmt.members.length) {
                const nm = stmt.members[k];
                if (ts.isMethodDeclaration(nm) && nm.name.getText(sf) === mName) {
                  mGroup.push(nm);
                  k++;
                } else {
                  break;
                }
              }
            }
            const mFirstSpan = getNodeSpanWithJsDoc(mGroup[0], sf);
            const mLastEnd = mGroup[mGroup.length - 1].getEnd();
            const mCode = sf.text.slice(mFirstSpan.start, mLastEnd);
            const mStart = getLineAndColumn(sf, mFirstSpan.start);
            const mEnd = getLineAndColumn(sf, mLastEnd);
            const mLast = mGroup[mGroup.length - 1] as ts.MethodDeclaration;
            const mId = uniqueId(`${rel}::${className}.${mName}`);
            push(
              {
                id: mId,
                kind: "method",
                name: `${className}.${mName}`,
                file: rel,
                start: mFirstSpan.start,
                end: mLastEnd,
                nameStart: (mLast.name ?? member.name).getStart(sf),
                startLine: mStart.line,
                endLine: mEnd.line,
                column: mStart.column,
                sha: shortSha(mCode),
                signature: buildMethodSignature(className, mGroup, sf),
                code: mCode,
                exported: hasExportModifier(stmt),
                parentId: classId,
              },
              mGroup
            );
            m = k;
            continue;
          }
          m++;
        }
        i++;
        continue;
      }

      // 3. Interface / TypeAlias / Enum
      if (
        (ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name
      ) {
        const kind: SymbolKind = ts.isInterfaceDeclaration(stmt)
          ? "interface"
          : ts.isTypeAliasDeclaration(stmt)
            ? "type"
            : "enum";
        const span = getNodeSpanWithJsDoc(stmt, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const id = uniqueId(`${rel}::${stmt.name.text}`);
        push(
          {
            id,
            kind,
            name: stmt.name.text,
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: stmt.name.getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: code.split("\n").slice(0, 6).join("\n"),
            code,
            exported: hasExportModifier(stmt),
          },
          [stmt]
        );
        i++;
        continue;
      }

      // 4. VariableStatement
      if (ts.isVariableStatement(stmt)) {
        const decls = stmt.declarationList.declarations;
        const span = getNodeSpanWithJsDoc(stmt, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const singleIdent =
          decls.length === 1 && ts.isIdentifier(decls[0].name)
            ? decls[0].name
            : undefined;
        const name = singleIdent ? singleIdent.text : `const@L${lcStart.line}`;
        const id = uniqueId(`${rel}::${name}`);
        const init = decls.length === 1 ? decls[0].initializer : undefined;
        const isArrowFn =
          init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        push(
          {
            id,
            kind: isArrowFn ? "function" : "const",
            name,
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: singleIdent ? singleIdent.getStart(sf) : stmt.getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: buildVarSignature(stmt, sf),
            code,
            exported: hasExportModifier(stmt),
          },
          [stmt, ...decls]
        );

        if (singleIdent && init && ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            const isMethodProp = ts.isMethodDeclaration(prop) && prop.name;
            const isFnProp =
              ts.isPropertyAssignment(prop) &&
              prop.name &&
              (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer));
            if (!isMethodProp && !isFnProp) continue;
            const propName = prop.name!.getText(sf).replace(/^["']|["']$/g, "");
            const pSpan = getNodeSpanWithJsDoc(prop, sf);
            const pCode = sf.text.slice(pSpan.start, pSpan.end);
            const pStart = getLineAndColumn(sf, pSpan.start);
            const pEnd = getLineAndColumn(sf, pSpan.end);
            const pId = uniqueId(`${rel}::${name}.${propName}`);
            push(
              {
                id: pId,
                kind: "method",
                name: `${name}.${propName}`,
                file: rel,
                start: pSpan.start,
                end: pSpan.end,
                nameStart: prop.name!.getStart(sf),
                startLine: pStart.line,
                endLine: pEnd.line,
                column: pStart.column,
                sha: shortSha(pCode),
                signature: `${name}.${pCode.split("\n")[0].slice(0, 120)}`,
                code: pCode,
                exported: hasExportModifier(stmt),
                parentId: id,
              },
              [prop]
            );
          }
        }
        i++;
        continue;
      }

      // 5. Namespace / ModuleDeclaration
      if (ts.isModuleDeclaration(stmt) && stmt.name) {
        const nsName = stmt.name.getText(sf).replace(/^["']|["']$/g, "");
        const span = getNodeSpanWithJsDoc(stmt, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const id = uniqueId(`${rel}::${nsName}`);
        push(
          {
            id,
            kind: "namespace",
            name: nsName,
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: stmt.name.getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: code.split("\n")[0],
            code,
            exported: hasExportModifier(stmt),
          },
          [stmt]
        );
        i++;
        continue;
      }

      // 6. Default export
      if (ts.isExportAssignment(stmt)) {
        const span = getNodeSpanWithJsDoc(stmt, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const id = uniqueId(`${rel}::default`);
        push(
          {
            id,
            kind: "default",
            name: "default",
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: stmt.expression.getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: code.split("\n")[0],
            code,
            exported: true,
          },
          [stmt]
        );
        i++;
        continue;
      }

      // 7. Test blocks
      this.extractTestBlocks(stmt, sf, rel, [], uniqueId, push);
      i++;
    }

    return out;
  }

  private extractTestBlocks(
    node: ts.Node,
    sf: ts.SourceFile,
    rel: string,
    describePath: string[],
    uniqueId: (base: string) => string,
    push: (sym: IndexedSymbol, declNodes: ts.Node[]) => void
  ): void {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression;
      const calleeText = call.expression.getText(sf);

      const isDescribeCall =
        /^describe(\.(only|skip|concurrent|todo))?$/.test(calleeText) ||
        (ts.isCallExpression(call.expression) &&
          /^describe(\.(only|skip|concurrent))?\.each$/.test(
            call.expression.expression.getText(sf)
          )) ||
        (ts.isTaggedTemplateExpression(call.expression) &&
          /^describe(\.(only|skip|concurrent))?\.each$/.test(
            call.expression.tag.getText(sf)
          ));

      if (isDescribeCall) {
        const title = extractFirstStringArg(call) ?? "describe";
        const bodyFn = findCallbackArg(call);
        if (bodyFn && ts.isBlock(bodyFn.body)) {
          const nextPath = [...describePath, title];
          for (const child of bodyFn.body.statements) {
            this.extractTestBlocks(child, sf, rel, nextPath, uniqueId, push);
          }
        }
        return;
      }

      const isTestCall =
        /^(test|it)(\.(only|skip|concurrent|todo))?$/.test(calleeText) ||
        (ts.isCallExpression(call.expression) &&
          /^(test|it)(\.(only|skip|concurrent))?\.each$/.test(
            call.expression.expression.getText(sf)
          )) ||
        (ts.isTaggedTemplateExpression(call.expression) &&
          /^(test|it)(\.(only|skip|concurrent))?\.each$/.test(
            call.expression.tag.getText(sf)
          ));

      if (isTestCall) {
        const title =
          extractFirstStringArg(call) ??
          `test@L${getLineAndColumn(sf, node.getStart(sf)).line}`;
        const fullTitle = [...describePath, title].join(" > ");
        const span = getNodeSpanWithJsDoc(node, sf);
        const code = sf.text.slice(span.start, span.end);
        const lcStart = getLineAndColumn(sf, span.start);
        const lcEnd = getLineAndColumn(sf, span.end);
        const id = uniqueId(`${rel}::${fullTitle}`);
        push(
          {
            id,
            kind: "test",
            name: fullTitle,
            file: rel,
            start: span.start,
            end: span.end,
            nameStart: call.getStart(sf),
            startLine: lcStart.line,
            endLine: lcEnd.line,
            column: lcStart.column,
            sha: shortSha(code),
            signature: `test(${JSON.stringify(fullTitle)})`,
            code,
            exported: false,
          },
          [node]
        );
        return;
      }
    }
  }

  private extractFileEdges(
    sf: ts.SourceFile,
    checker: ts.TypeChecker,
    symbolsByFile: Map<string, IndexedSymbol[]>,
    allSymbols: Map<string, IndexedSymbol>,
    outEdges: ExtractedEdge[]
  ): void {
    const rel = toPosixRel(this.rootDir, sf.fileName);
    const fileSyms = symbolsByFile.get(rel) ?? [];
    if (fileSyms.length === 0) return;

    const findEnclosing = (offset: number): IndexedSymbol | undefined => {
      let best: IndexedSymbol | undefined;
      for (const s of fileSyms) {
        if (offset >= s.start && offset <= s.end) {
          if (!best || s.end - s.start < best.end - best.start) {
            best = s;
          }
        }
      }
      return best;
    };

    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        if (
          (ts.isFunctionDeclaration(parent) ||
            ts.isClassDeclaration(parent) ||
            ts.isInterfaceDeclaration(parent) ||
            ts.isTypeAliasDeclaration(parent) ||
            ts.isEnumDeclaration(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isParameter(parent) ||
            ts.isImportSpecifier(parent) ||
            ts.isImportClause(parent)) &&
          parent.name === node
        ) {
          return;
        }

        const enclosing = findEnclosing(node.getStart(sf));
        if (!enclosing) return;

        let tsSym = checker.getSymbolAtLocation(node);
        if (!tsSym) return;
        if (tsSym.flags & ts.SymbolFlags.Alias) {
          try {
            tsSym = checker.getAliasedSymbol(tsSym);
          } catch {
            return;
          }
        }
        const decls = tsSym.getDeclarations();
        if (!decls || decls.length === 0) return;

        for (const d of decls) {
          if (ts.isParameter(d)) continue;
          const dSf = d.getSourceFile();
          const dRel = toPosixRel(this.rootDir, dSf.fileName);
          const key1 = `${dRel}:${d.getStart(dSf)}:${d.getEnd()}`;
          const parentIsCallable =
            d.parent &&
            (ts.isConstructorDeclaration(d.parent) ||
              ts.isMethodDeclaration(d.parent) ||
              ts.isFunctionDeclaration(d.parent) ||
              ts.isArrowFunction(d.parent) ||
              ts.isFunctionExpression(d.parent));
          const key2 =
            d.parent && !parentIsCallable
              ? `${dRel}:${d.parent.getStart(dSf)}:${d.parent.getEnd()}`
              : "";
          const targetId =
            this.declKeyToId.get(key1) ?? (key2 ? this.declKeyToId.get(key2) : undefined);
          if (!targetId || targetId === enclosing.id || enclosing.parentId === targetId) continue;
          const targetSym = allSymbols.get(targetId);
          if (!targetSym) continue;

          const isTypeKind =
            targetSym.kind === "interface" ||
            targetSym.kind === "type" ||
            targetSym.kind === "enum";
          const inTypeNode = isInsideTypeNode(node);
          const lc = getLineAndColumn(sf, node.getStart(sf));

          outEdges.push({
            fromId: enclosing.id,
            toId: targetId,
            file: rel,
            line: lc.line,
            isTypeRef: isTypeKind || inTypeNode,
          });
        }
      }

      ts.forEachChild(node, visit);
    };

    ts.forEachChild(sf, visit);
  }
}

// --- Helper functions ---

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function extractFirstStringArg(call: ts.CallExpression): string | undefined {
  const first = call.arguments[0];
  if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
    return first.text;
  }
  return undefined;
}

function findCallbackArg(
  call: ts.CallExpression
): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (const arg of call.arguments) {
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return arg;
  }
  return undefined;
}

function isInsideTypeNode(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isTypeReferenceNode(cur) || ts.isHeritageClause(cur)) return true;
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function buildFunctionSignature(group: ts.FunctionDeclaration[], sf: ts.SourceFile): string {
  const lines: string[] = [];
  for (const fn of group) {
    const start = fn.getStart(sf);
    const end = fn.body ? fn.body.getStart(sf) : fn.getEnd();
    const header = sf.text.slice(start, end).trim().replace(/\s+/g, " ");
    lines.push(header.endsWith(";") ? header : `${header};`);
  }
  return lines.join("\n");
}

function buildMethodSignature(
  className: string,
  group: ts.ClassElement[],
  sf: ts.SourceFile
): string {
  const lines: string[] = [];
  for (const m of group) {
    const start = m.getStart(sf);
    const body = (m as ts.MethodDeclaration).body;
    const end = body ? body.getStart(sf) : m.getEnd();
    const header = sf.text.slice(start, end).trim().replace(/\s+/g, " ");
    lines.push(`${className}.${header};`);
  }
  return lines.join("\n");
}

function buildClassSignature(cls: ts.ClassDeclaration, sf: ts.SourceFile): string {
  const start = cls.getStart(sf);
  const firstMemberStart =
    cls.members.length > 0 ? cls.members[0].getFullStart() : cls.getEnd() - 1;
  const openBrace = sf.text.lastIndexOf("{", firstMemberStart);
  const header = (openBrace > start ? sf.text.slice(start, openBrace) : cls.getText(sf)).trim();
  const memberSigs: string[] = [];
  for (const m of cls.members) {
    if (ts.isPropertyDeclaration(m) || ts.isConstructorDeclaration(m)) {
      const mStart = m.getStart(sf);
      const body = ts.isConstructorDeclaration(m) ? m.body : undefined;
      const mEnd = body ? body.getStart(sf) : m.getEnd();
      memberSigs.push("  " + sf.text.slice(mStart, mEnd).trim().replace(/\s+/g, " "));
    } else if (ts.isMethodDeclaration(m) && m.name) {
      const mStart = m.getStart(sf);
      const mEnd = m.body ? m.body.getStart(sf) : m.getEnd();
      memberSigs.push("  " + sf.text.slice(mStart, mEnd).trim().replace(/\s+/g, " ") + ";");
    }
  }
  return `${header} {\n${memberSigs.slice(0, 15).join("\n")}\n}`;
}

function buildVarSignature(stmt: ts.VariableStatement, sf: ts.SourceFile): string {
  const text = stmt.getText(sf);
  const firstLine = text.split("\n")[0];
  return firstLine.length > 140 ? firstLine.slice(0, 140) + " ..." : firstLine;
}

function findNodeAtSpan<T extends ts.Node>(
  sf: ts.SourceFile,
  start: number,
  end: number,
  guard: (n: ts.Node) => n is T
): T | undefined {
  let found: T | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (guard(n) && n.getStart(sf) >= start && n.getEnd() <= end) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

function getNodeSpanWithJsDoc(
  node: ts.Node,
  sourceFile: ts.SourceFile
): { start: number; end: number } {
  const text = sourceFile.text;
  let start = node.getStart(sourceFile, false);
  const end = node.getEnd();

  const comments = ts.getLeadingCommentRanges(text, node.getFullStart());
  if (comments && comments.length > 0) {
    let anchor = start;
    for (let i = comments.length - 1; i >= 0; i--) {
      const c = comments[i];
      const commentText = text.slice(c.pos, c.end);
      const between = text.slice(c.end, anchor);
      const hasBlankLine = /\n\s*\n/.test(between);
      const isJsDoc = commentText.startsWith("/**") && commentText.length > 4;
      if (isJsDoc && !hasBlankLine) {
        start = c.pos;
        anchor = c.pos;
      } else {
        break;
      }
    }
  }

  return { start, end };
}

function getLineAndColumn(
  sourceFile: ts.SourceFile,
  pos: number
): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character };
}

function discoverWorkspaceTestFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const e of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (WORKSPACE_IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(rootDir, e.name);
    if (e.isDirectory()) {
      if (fs.existsSync(path.join(full, ".git"))) continue;
      discoverWorkspaceTestFiles(full, out);
    } else if (e.isFile() && /\.(test|spec)\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

function detectTestRunner(
  rootDir: string,
  relTargets: string[]
): { cmd: string; args: string[] } | undefined {
  let testScript = "";
  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: { test?: string };
      };
      testScript = pkg.scripts?.test ?? "";
    } catch {
      // ignore
    }
  }

  if (testScript.includes("node --test")) {
    return { cmd: process.execPath, args: ["--test", ...relTargets] };
  }

  const localTsx = path.join(rootDir, "node_modules", ".bin", "tsx");
  if (testScript.includes("tsx") && fs.existsSync(localTsx)) {
    return { cmd: localTsx, args: ["--test", ...relTargets] };
  }

  const localJest = path.join(rootDir, "node_modules", ".bin", "jest");
  if (testScript.includes("jest") && fs.existsSync(localJest)) {
    return { cmd: localJest, args: [...relTargets, "--no-color"] };
  }

  const localVitest = path.join(rootDir, "node_modules", ".bin", "vitest");
  if (fs.existsSync(localVitest)) {
    return { cmd: localVitest, args: ["run", ...relTargets, "--reporter=dot", "--no-color"] };
  }

  if (fs.existsSync(localJest)) {
    return { cmd: localJest, args: [...relTargets, "--no-color"] };
  }

  return { cmd: process.execPath, args: ["--test", ...relTargets] };
}

function mergeDuplicateNamedImports(text: string): string {
  const sf = ts.createSourceFile("tmp.ts", text, ts.ScriptTarget.Latest, true);
  const byKey = new Map<string, ts.ImportDeclaration[]>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.getText(sf);
    const key = `${clause.isTypeOnly ? "type:" : "val:"}${spec}`;
    const list = byKey.get(key) ?? [];
    list.push(stmt);
    byKey.set(key, list);
  }

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  for (const decls of byKey.values()) {
    if (decls.length < 2) continue;
    const first = decls[0];
    const isTypeOnly = !!first.importClause?.isTypeOnly;
    const spec = first.moduleSpecifier.getText(sf);
    const seenNames = new Set<string>();
    const specs: string[] = [];
    for (const d of decls) {
      const nb = d.importClause!.namedBindings as ts.NamedImports;
      for (const el of nb.elements) {
        const t = el.getText(sf);
        if (!seenNames.has(t)) {
          seenNames.add(t);
          specs.push(t);
        }
      }
    }
    const merged = `import ${isTypeOnly ? "type " : ""}{ ${specs.join(", ")} } from ${spec};`;
    edits.push({ start: first.getStart(sf), end: first.getEnd(), replacement: merged });
    for (let i = 1; i < decls.length; i++) {
      let end = decls[i].getEnd();
      if (text[end] === "\n") end++;
      edits.push({ start: decls[i].getStart(sf), end, replacement: "" });
    }
  }

  if (edits.length === 0) return text;
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}
