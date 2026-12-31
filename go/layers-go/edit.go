package main

import (
	"go/ast"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type SyntaxCheckResult struct {
	OK      bool   `json:"ok"`
	Line    int    `json:"line,omitempty"`
	Message string `json:"message,omitempty"`
}

func validateGoSyntax(absPath, content string) SyntaxCheckResult {
	fset := token.NewFileSet()
	_, err := parser.ParseFile(fset, absPath, content, parser.AllErrors)
	if err != nil {
		if el, ok := err.(scanner.ErrorList); ok && len(el) > 0 {
			return SyntaxCheckResult{
				OK:      false,
				Line:    el[0].Pos.Line,
				Message: el[0].Msg,
			}
		}
		return SyntaxCheckResult{
			OK:      false,
			Line:    1,
			Message: err.Error(),
		}
	}
	return SyntaxCheckResult{OK: true}
}

// --- Semantic Edit Planners (plan_import & plan_create) ---

type PlannedEdit struct {
	Start       int    `json:"start"`
	End         int    `json:"end"`
	Replacement string `json:"replacement"`
}

type PlanEditResult struct {
	OK    bool          `json:"ok"`
	Error string        `json:"error,omitempty"`
	Edits []PlannedEdit `json:"edits"`
}

func planGoImport(text, statement string) PlanEditResult {
	stmt := strings.TrimSpace(statement)
	if stmt == "" {
		return PlanEditResult{OK: false, Error: "import statement is empty"}
	}

	// Accept either a raw import path ("fmt" or fmt) or full `import "fmt"` / `import alias "pkg"`
	spec := stmt
	if strings.HasPrefix(spec, "import ") {
		spec = strings.TrimSpace(strings.TrimPrefix(spec, "import "))
	}
	if !strings.Contains(spec, `"`) {
		spec = `"` + spec + `"`
	}

	fset := token.NewFileSet()
	af, err := parser.ParseFile(fset, "tmp.go", text, parser.ImportsOnly|parser.ParseComments)
	if af == nil || err != nil {
		// Fallback: insert after first newline (package line)
		insertAt := len(text)
		if nl := strings.IndexByte(text, '\n'); nl >= 0 {
			insertAt = nl + 1
		}
		u := byteToUTF16Text(text, insertAt)
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: u, End: u, Replacement: "\nimport " + spec + "\n"}},
		}
	}
	f := fset.File(af.Pos())
	if f == nil {
		return PlanEditResult{OK: false, Error: "could not determine token file"}
	}

	// Check if already imported
	unquoted := strings.Trim(spec, `"`)
	for _, imp := range af.Imports {
		if strings.Trim(imp.Path.Value, `"`) == unquoted {
			return PlanEditResult{OK: true, Edits: []PlannedEdit{}}
		}
	}

	// Case 1: existing `import ( ... )` block -> insert before `)`
	for _, decl := range af.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.IMPORT {
			continue
		}
		if gd.Rparen.IsValid() {
			insertByte := f.Offset(gd.Rparen)
			u := byteToUTF16Text(text, insertByte)
			return PlanEditResult{
				OK:    true,
				Edits: []PlannedEdit{{Start: u, End: u, Replacement: "\t" + spec + "\n"}},
			}
		}
		// Case 2: single `import "a"` -> expand to `import (\n\t"a"\n\t"b"\n)`
		if len(gd.Specs) == 1 {
			startByte := f.Offset(gd.Pos())
			endByte := f.Offset(gd.End())
			existingSpec := strings.TrimSpace(text[f.Offset(gd.Specs[0].Pos()):f.Offset(gd.Specs[0].End())])
			repl := "import (\n\t" + existingSpec + "\n\t" + spec + "\n)"
			return PlanEditResult{
				OK: true,
				Edits: []PlannedEdit{{
					Start:       byteToUTF16Text(text, startByte),
					End:         byteToUTF16Text(text, endByte),
					Replacement: repl,
				}},
			}
		}
	}

	// Case 3: no import decl -> insert right after `package <name>` line
	pkgEnd := f.Offset(af.Name.End())
	if nl := strings.IndexByte(text[pkgEnd:], '\n'); nl >= 0 {
		pkgEnd += nl + 1
	} else {
		u := byteToUTF16Text(text, len(text))
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: u, End: u, Replacement: "\n\nimport " + spec + "\n"}},
		}
	}
	u := byteToUTF16Text(text, pkgEnd)
	return PlanEditResult{
		OK:    true,
		Edits: []PlannedEdit{{Start: u, End: u, Replacement: "\nimport " + spec + "\n"}},
	}
}

func indentGoBlock(code string, tabs int) string {
	lines := strings.Split(code, "\n")
	if len(lines) == 0 {
		return code
	}
	pad := strings.Repeat("\t", tabs)
	out := make([]string, len(lines))
	for i, line := range lines {
		if strings.TrimSpace(line) == "" {
			out[i] = ""
			continue
		}
		if i == 0 {
			out[i] = pad + strings.TrimLeft(line, " \t")
		} else {
			out[i] = pad + line
		}
	}
	return strings.Join(out, "\n")
}

func findGoTopInsertOffset(text string) int {
	fset := token.NewFileSet()
	af, err := parser.ParseFile(fset, "tmp.go", text, parser.ImportsOnly|parser.ParseComments)
	if af == nil || err != nil {
		if idx := strings.Index(text, "\n"); idx >= 0 {
			return byteToUTF16Text(text, idx)
		}
		return byteToUTF16Text(text, len(text))
	}
	f := fset.File(af.Pos())
	if f == nil {
		return 0
	}
	lastByte := f.Offset(af.Name.End())
	for _, decl := range af.Decls {
		if gd, ok := decl.(*ast.GenDecl); ok && gd.Tok == token.IMPORT {
			end := f.Offset(gd.End())
			if end > lastByte {
				lastByte = end
			}
		}
	}
	if nl := strings.IndexByte(text[lastByte:], '\n'); nl >= 0 {
		rest := strings.TrimSpace(text[lastByte : lastByte+nl])
		if strings.HasPrefix(rest, "//") {
			lastByte += nl
		}
	}
	return byteToUTF16Text(text, lastByte)
}

func findGoContainerCloseBrace(text, absPath string, startUTF16, endUTF16 int) int {
	fset := token.NewFileSet()
	af, err := parser.ParseFile(fset, absPath, text, 0)
	if af == nil || err != nil {
		return -1
	}
	f := fset.File(af.Pos())
	if f == nil {
		return -1
	}
	ascii := isASCII(text)
	var prefix []int
	if !ascii {
		prefix = buildUTF16Prefix(text)
	}
	toU16 := func(b int) int {
		if ascii {
			return b
		}
		if b <= 0 {
			return 0
		}
		if b >= len(text) {
			return prefix[len(text)]
		}
		return prefix[b]
	}

	found := -1
	ast.Inspect(af, func(n ast.Node) bool {
		if found >= 0 || n == nil {
			return false
		}
		nStart := toU16(f.Offset(n.Pos()))
		nEnd := toU16(f.Offset(n.End()))
		if nStart >= startUTF16 && nEnd == endUTF16 {
			switch node := n.(type) {
			case *ast.FuncDecl:
				if node.Body != nil {
					found = toU16(f.Offset(node.Body.Rbrace))
					return false
				}
			case *ast.TypeSpec:
				if st, ok := node.Type.(*ast.StructType); ok && st.Fields != nil {
					found = toU16(f.Offset(st.Fields.Closing))
					return false
				}
				if it, ok := node.Type.(*ast.InterfaceType); ok && it.Methods != nil {
					found = toU16(f.Offset(it.Methods.Closing))
					return false
				}
			case *ast.GenDecl:
				if node.Tok == token.TYPE && len(node.Specs) == 1 {
					if ts, ok := node.Specs[0].(*ast.TypeSpec); ok {
						if st, ok := ts.Type.(*ast.StructType); ok && st.Fields != nil {
							found = toU16(f.Offset(st.Fields.Closing))
							return false
						}
						if it, ok := ts.Type.(*ast.InterfaceType); ok && it.Methods != nil {
							found = toU16(f.Offset(it.Methods.Closing))
							return false
						}
					}
				}
			}
		}
		return true
	})

	return found
}

func planGoCreate(
	absPath, text, position string,
	hasAnchor bool,
	anchorStart, anchorEnd, anchorColumn int,
	code string,
) PlanEditResult {
	switch {
	case position == "top":
		insertAt := findGoTopInsertOffset(text)
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: insertAt, End: insertAt, Replacement: "\n\n" + code + "\n"}},
		}

	case position == "bottom":
		end := byteToUTF16Text(text, len(text))
		prefix := ""
		if len(text) > 0 {
			if !strings.HasSuffix(text, "\n") {
				prefix = "\n\n"
			} else {
				prefix = "\n"
			}
		}
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: end, End: end, Replacement: prefix + code + "\n"}},
		}

	case strings.HasPrefix(position, "after:"):
		if !hasAnchor {
			return PlanEditResult{OK: false, Error: "missing anchor for " + position}
		}
		tabs := anchorColumn
		if tabs < 0 {
			tabs = 0
		}
		indented := indentGoBlock(code, tabs)
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: anchorEnd, End: anchorEnd, Replacement: "\n\n" + indented}},
		}

	case strings.HasPrefix(position, "inside:"):
		if !hasAnchor {
			return PlanEditResult{OK: false, Error: "missing anchor for " + position}
		}
		closeBrace := findGoContainerCloseBrace(text, absPath, anchorStart, anchorEnd)
		if closeBrace < anchorStart {
			return PlanEditResult{OK: false, Error: "container has no closing brace"}
		}
		tabs := anchorColumn + 1
		indented := indentGoBlock(code, tabs)
		closePad := strings.Repeat("\t", anchorColumn)
		return PlanEditResult{
			OK:    true,
			Edits: []PlannedEdit{{Start: closeBrace, End: closeBrace, Replacement: "\n" + indented + "\n" + closePad}},
		}

	default:
		return PlanEditResult{OK: false, Error: "unsupported create position: " + position}
	}
}

// --- Auto-Imports (pure: returns edits without mutating disk or workspace) ---

type AmbiguousImportItem struct {
	Identifier string   `json:"identifier"`
	File       string   `json:"file"`
	Candidates []string `json:"candidates"`
}

type AutoImportFileEdit struct {
	AbsPath string `json:"absPath"`
	NewText string `json:"newText"`
}

type AutoImportRPCResult struct {
	Applied   []string              `json:"applied"`
	Ambiguous []AmbiguousImportItem `json:"ambiguous"`
	Edits     []AutoImportFileEdit  `json:"edits"`
}

var stdlibPkgMap = map[string]string{
	"bufio":    "bufio",
	"bytes":    "bytes",
	"cmp":      "cmp",
	"context":  "context",
	"csv":      "encoding/csv",
	"base64":   "encoding/base64",
	"binary":   "encoding/binary",
	"hex":      "encoding/hex",
	"json":     "encoding/json",
	"xml":      "encoding/xml",
	"errors":   "errors",
	"filepath": "path/filepath",
	"flag":     "flag",
	"fmt":      "fmt",
	"html":     "html",
	"http":     "net/http",
	"httptest": "net/http/httptest",
	"io":       "io",
	"fs":       "io/fs",
	"log":      "log",
	"maps":     "maps",
	"math":     "math",
	"net":      "net",
	"os":       "os",
	"exec":     "os/exec",
	"path":     "path",
	"reflect":  "reflect",
	"regexp":   "regexp",
	"runtime":  "runtime",
	"sha256":   "crypto/sha256",
	"sha512":   "crypto/sha512",
	"slices":   "slices",
	"slog":     "log/slog",
	"sort":     "sort",
	"sql":      "database/sql",
	"strconv":  "strconv",
	"strings":  "strings",
	"sync":     "sync",
	"atomic":   "sync/atomic",
	"testing":  "testing",
	"time":     "time",
	"unicode":  "unicode",
	"url":      "net/url",
	"utf8":     "unicode/utf8",
}

var undeclaredNameRe = regexp.MustCompile(`^(?:undeclared name|undefined): ([A-Za-z_][A-Za-z0-9_]*)$`)

func (ws *Workspace) computeAutoImports(touchedAbs []string) AutoImportRPCResult {
	res := AutoImportRPCResult{
		Applied:   []string{},
		Ambiguous: []AmbiguousImportItem{},
		Edits:     []AutoImportFileEdit{},
	}

	dirs := make(map[string]bool)
	relByAbs := make(map[string]string)
	for _, abs := range touchedAbs {
		rel, err := filepath.Rel(ws.RootDir, abs)
		if err != nil {
			continue
		}
		relPosix := filepath.ToSlash(rel)
		relByAbs[abs] = relPosix
		if fe, ok := ws.Files[relPosix]; ok {
			dirs[fe.PkgDir] = true
		}
	}
	dirList := make([]string, 0, len(dirs))
	for d := range dirs {
		dirList = append(dirList, d)
	}
	ws.ensureExportMap()
	ws.ensurePackagesChecked(dirList)

	for _, abs := range touchedAbs {
		rel := relByAbs[abs]
		fe, ok := ws.Files[rel]
		if !ok || fe.AST == nil {
			continue
		}
		ps := ws.Packages[fe.PkgDir]
		if ps == nil {
			continue
		}

		undeclared := make(map[string]bool)
		var diags []RawDiag
		diags = append(diags, ps.ProdDiags...)
		diags = append(diags, ps.TestDiags...)
		diags = append(diags, ps.XTestDiags...)
		for _, d := range diags {
			if d.File != rel {
				continue
			}
			if m := undeclaredNameRe.FindStringSubmatch(d.Message); len(m) == 2 {
				undeclared[m[1]] = true
			}
		}
		if len(undeclared) == 0 {
			continue
		}

		selectorPkgs := make(map[string]bool)
		ast.Inspect(fe.AST, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if id, ok := sel.X.(*ast.Ident); ok && undeclared[id.Name] {
					selectorPkgs[id.Name] = true
				}
			}
			return true
		})
		if len(selectorPkgs) == 0 {
			continue
		}

		existingImports := make(map[string]bool)
		for _, imp := range fe.AST.Imports {
			existingImports[strings.Trim(imp.Path.Value, `"`)] = true
		}

		var toInsert []string
		pkgNames := make([]string, 0, len(selectorPkgs))
		for p := range selectorPkgs {
			pkgNames = append(pkgNames, p)
		}
		sort.Strings(pkgNames)

		for _, pkgName := range pkgNames {
			candSet := make(map[string]bool)
			var candidates []string
			addCand := func(p string) {
				if p == ps.ImportPath || candSet[p] {
					return
				}
				candSet[p] = true
				candidates = append(candidates, p)
			}

			// 1. Workspace packages
			if wsPaths, ok := ws.PkgNameToPaths[pkgName]; ok {
				for _, p := range wsPaths {
					addCand(p)
				}
			}
			// 2. Stdlib map
			if stdPath, ok := stdlibPkgMap[pkgName]; ok {
				addCand(stdPath)
			}
			// 3. Discovered external/stdlib deps from `go list -export`
			if extPaths, ok := ws.ExportByBase[pkgName]; ok {
				for _, p := range extPaths {
					addCand(p)
				}
			}

			if len(candidates) == 1 {
				if !existingImports[candidates[0]] {
					toInsert = append(toInsert, candidates[0])
					res.Applied = append(res.Applied, rel+": import \""+candidates[0]+"\"")
				}
			} else if len(candidates) > 1 {
				cands := candidates
				if len(cands) > 5 {
					cands = cands[:5]
				}
				res.Ambiguous = append(res.Ambiguous, AmbiguousImportItem{
					Identifier: pkgName,
					File:       rel,
					Candidates: cands,
				})
			}
		}

		if len(toInsert) > 0 {
			newText := insertGoImports(fe.Content, fe.AST, fe.Fset, toInsert)
			if newText != fe.Content {
				res.Edits = append(res.Edits, AutoImportFileEdit{
					AbsPath: abs,
					NewText: newText,
				})
			}
		}
	}

	return res
}

func insertGoImports(content string, af *ast.File, fset *token.FileSet, importPaths []string) string {
	f := fset.File(af.Pos())
	if f == nil {
		return content
	}

	for _, decl := range af.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.IMPORT {
			continue
		}
		if gd.Rparen.IsValid() {
			insertAt := f.Offset(gd.Rparen)
			var buf strings.Builder
			for _, p := range importPaths {
				buf.WriteString("\t\"" + p + "\"\n")
			}
			return content[:insertAt] + buf.String() + content[insertAt:]
		}
		if len(gd.Specs) == 1 {
			start := f.Offset(gd.Pos())
			end := f.Offset(gd.End())
			existingSpec := strings.TrimSpace(content[f.Offset(gd.Specs[0].Pos()):f.Offset(gd.Specs[0].End())])
			var buf strings.Builder
			buf.WriteString("import (\n\t")
			buf.WriteString(existingSpec)
			buf.WriteString("\n")
			for _, p := range importPaths {
				buf.WriteString("\t\"" + p + "\"\n")
			}
			buf.WriteString(")")
			return content[:start] + buf.String() + content[end:]
		}
	}

	pkgEnd := f.Offset(af.Name.End())
	if nl := strings.IndexByte(content[pkgEnd:], '\n'); nl >= 0 {
		pkgEnd += nl + 1
	} else {
		content += "\n"
		pkgEnd = len(content)
	}
	var buf strings.Builder
	if len(importPaths) == 1 {
		buf.WriteString("\nimport \"" + importPaths[0] + "\"\n")
	} else {
		buf.WriteString("\nimport (\n")
		for _, p := range importPaths {
			buf.WriteString("\t\"" + p + "\"\n")
		}
		buf.WriteString(")\n")
	}
	return content[:pkgEnd] + buf.String() + content[pkgEnd:]
}

// --- Diagnostics ---

type CompactDiag struct {
	File    string `json:"file"`
	Symbol  string `json:"symbol,omitempty"`
	Line    int    `json:"line"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type DiagnosticsRPCResult struct {
	Diagnostics []CompactDiag `json:"diagnostics"`
	Truncated   bool          `json:"truncated"`
}

func (ws *Workspace) collectDiagnostics(absFiles []string) DiagnosticsRPCResult {
	dirs := make(map[string]bool)
	for _, abs := range absFiles {
		rel, err := filepath.Rel(ws.RootDir, abs)
		if err != nil {
			continue
		}
		relPosix := filepath.ToSlash(rel)
		if fe, ok := ws.Files[relPosix]; ok {
			dirs[fe.PkgDir] = true
		}
	}

	// Include all files belonging to any package in `dirs` (in Go, the package is the compilation unit)
	dirList := make([]string, 0, len(dirs))
	for d := range dirs {
		dirList = append(dirList, d)
	}
	sort.Strings(dirList)

	ws.ensureExportMap()
	ws.ensurePackagesChecked(dirList)

	var out []CompactDiag
	seen := make(map[string]bool)
	truncated := false

	appendDiags := func(diags []RawDiag) {
		for _, d := range diags {
			key := d.File + ":" + strconv.Itoa(d.Line) + ":" + d.Message
			if seen[key] {
				continue
			}
			seen[key] = true
			if len(out) >= 40 {
				truncated = true
				return
			}
			symID := ""
			if fe, ok := ws.Files[d.File]; ok {
				if enc := findEnclosingSymInFile(fe, d.UTF16Off); enc != nil {
					symID = enc.ID
				}
			}
			out = append(out, CompactDiag{
				File:    d.File,
				Symbol:  symID,
				Line:    d.Line,
				Code:    d.Code,
				Message: d.Message,
			})
		}
	}

	for _, d := range dirList {
		ps := ws.Packages[d]
		if ps == nil {
			continue
		}
		appendDiags(ps.ProdDiags)
		appendDiags(ps.TestDiags)
		appendDiags(ps.XTestDiags)
		if truncated {
			break
		}
	}

	return DiagnosticsRPCResult{
		Diagnostics: out,
		Truncated:   truncated,
	}
}

// --- Multi-file Semantic Rename ---

type RenameEditSpan struct {
	Start       int    `json:"start"`
	End         int    `json:"end"`
	Replacement string `json:"replacement"`
}

type RenameRPCResult struct {
	OK             bool                        `json:"ok"`
	Error          string                      `json:"error,omitempty"`
	TotalLocations int                         `json:"totalLocations"`
	EditsByFile    map[string][]RenameEditSpan `json:"editsByFile"`
	FileHashes     map[string]string           `json:"fileHashes,omitempty"`
}

func (ws *Workspace) computeRename(symbolID, newName string) RenameRPCResult {
	sym, ok := ws.SymByID[symbolID]
	if !ok {
		return RenameRPCResult{OK: false, Error: "Symbol not found: " + symbolID}
	}
	fe, ok := ws.Files[sym.File]
	if !ok {
		return RenameRPCResult{OK: false, Error: "File not found: " + sym.File}
	}

	allDirs := make([]string, 0, len(ws.Packages))
	for d := range ws.Packages {
		allDirs = append(allDirs, d)
	}
	sort.Strings(allDirs)
	ws.ensureExportMap()
	ws.ensurePackagesChecked(allDirs)

	// Resolve target types.Object(s) STRICTLY by exact sym.NameStart UTF-16 offset in sym.File
	// (avoids renaming sibling constants in grouped `const (...)` blocks!).
	targetObjs := make(map[types.Object]bool)
	findTargetIn := func(info *types.Info, meta *pkgCheckMeta) {
		if info == nil || meta == nil {
			return
		}
		for ident, obj := range info.Defs {
			if obj == nil || ident == nil {
				continue
			}
			f := meta.fset.File(ident.Pos())
			if f == nil {
				continue
			}
			targetFE := meta.entryByAbs[f.Name()]
			if targetFE == nil || targetFE.RelPath != sym.File {
				continue
			}
			if targetFE.byteToUTF16(f.Offset(ident.Pos())) == sym.NameStart {
				targetObjs[obj] = true
			}
		}
	}

	if ps := ws.Packages[fe.PkgDir]; ps != nil {
		findTargetIn(ps.ProdInfo, ps.ProdMeta)
		findTargetIn(ps.TestInfo, ps.TestMeta)
		findTargetIn(ps.XTestInfo, ps.XTestMeta)
	}

	if len(targetObjs) == 0 {
		return RenameRPCResult{OK: false, Error: "Could not resolve type-checked object for " + symbolID}
	}

	editsByFile := make(map[string][]RenameEditSpan)
	fileHashes := make(map[string]string)
	seenSpan := make(map[string]bool)
	total := 0

	addIdent := func(meta *pkgCheckMeta, ident *ast.Ident) {
		f := meta.fset.File(ident.Pos())
		if f == nil {
			return
		}
		targetFE := meta.entryByAbs[f.Name()]
		if targetFE == nil {
			return
		}
		startUTF16 := targetFE.byteToUTF16(f.Offset(ident.Pos()))
		endUTF16 := targetFE.byteToUTF16(f.Offset(ident.End()))
		spanKey := targetFE.AbsPath + ":" + strconv.Itoa(startUTF16) + ":" + strconv.Itoa(endUTF16)
		if seenSpan[spanKey] {
			return
		}
		seenSpan[spanKey] = true
		if _, hasHash := fileHashes[targetFE.AbsPath]; !hasHash {
			fileHashes[targetFE.AbsPath] = fullSha(targetFE.Content)
		}
		editsByFile[targetFE.AbsPath] = append(editsByFile[targetFE.AbsPath], RenameEditSpan{
			Start:       startUTF16,
			End:         endUTF16,
			Replacement: newName,
		})
		total++
	}

	scanPkg := func(info *types.Info, meta *pkgCheckMeta) {
		if info == nil || meta == nil {
			return
		}
		for ident, obj := range info.Defs {
			if targetObjs[obj] {
				addIdent(meta, ident)
			}
		}
		for ident, obj := range info.Uses {
			if targetObjs[obj] {
				addIdent(meta, ident)
			}
		}
	}

	for _, d := range allDirs {
		ps := ws.Packages[d]
		if ps == nil {
			continue
		}
		scanPkg(ps.ProdInfo, ps.ProdMeta)
		scanPkg(ps.TestInfo, ps.TestMeta)
		scanPkg(ps.XTestInfo, ps.XTestMeta)
	}

	if total == 0 {
		return RenameRPCResult{OK: false, Error: "No rename locations found for " + symbolID}
	}

	return RenameRPCResult{
		OK:             true,
		TotalLocations: total,
		EditsByFile:    editsByFile,
		FileHashes:     fileHashes,
	}
}
