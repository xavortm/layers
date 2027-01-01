package main

import (
	"go/ast"
	"go/importer"
	"go/token"
	"go/types"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type ExtractAllResult struct {
	SymbolsByFile map[string][]IndexedSymbol `json:"symbolsByFile"`
	Edges         []ExtractedEdge            `json:"edges"`
}

func (ws *Workspace) extractAll() ExtractAllResult {
	ws.SymByID = make(map[string]*IndexedSymbol)
	ws.ObjToSymID = make(map[types.Object]string)

	symbolsByFile := make(map[string][]IndexedSymbol, len(ws.Files))
	allRels := make([]string, 0, len(ws.Files))
	for rel := range ws.Files {
		allRels = append(allRels, rel)
	}
	sort.Strings(allRels)

	for _, rel := range allRels {
		fe := ws.Files[rel]
		syms := ws.extractFileSymbols(fe)
		symbolsByFile[rel] = syms
	}

	ws.linkMethodParents(allRels, symbolsByFile)

	ws.ensureExportMap()
	allDirs := make([]string, 0, len(ws.Packages))
	for dir := range ws.Packages {
		ws.Packages[dir].Dirty = true
		allDirs = append(allDirs, dir)
	}
	sort.Strings(allDirs)
	ws.ensurePackagesChecked(allDirs)
	ws.rebuildObjToSymID()

	edges := ws.collectEdgesForFiles(allRels)
	return ExtractAllResult{
		SymbolsByFile: symbolsByFile,
		Edges:         edges,
	}
}

func (ws *Workspace) extractSymbolsForFiles(relFiles []string) map[string][]IndexedSymbol {
	out := make(map[string][]IndexedSymbol, len(relFiles))
	touchedDirs := make(map[string]bool)

	for _, rel := range relFiles {
		for id, sym := range ws.SymByID {
			if sym.File == rel {
				delete(ws.SymByID, id)
			}
		}
		fe, ok := ws.Files[rel]
		if !ok || fe.AST == nil {
			out[rel] = []IndexedSymbol{}
			continue
		}
		touchedDirs[fe.PkgDir] = true
		syms := ws.extractFileSymbols(fe)
		out[rel] = syms
	}

	for dir := range touchedDirs {
		pkgRels := ws.filesInPkgDir(dir)
		ws.linkMethodParents(pkgRels, out)
	}
	return out
}

func (ws *Workspace) extractEdgesForFiles(relFiles []string) []ExtractedEdge {
	dirsToCheck := make(map[string]bool)
	for _, rel := range relFiles {
		if fe, ok := ws.Files[rel]; ok {
			dirsToCheck[fe.PkgDir] = true
		}
	}
	dirList := make([]string, 0, len(dirsToCheck))
	for d := range dirsToCheck {
		dirList = append(dirList, d)
	}
	sort.Strings(dirList)
	ws.ensureExportMap()
	ws.ensurePackagesChecked(dirList)
	ws.rebuildObjToSymID()
	return ws.collectEdgesForFiles(relFiles)
}

func (ws *Workspace) filesInPkgDir(dir string) []string {
	var rels []string
	for rel, fe := range ws.Files {
		if fe.PkgDir == dir {
			rels = append(rels, rel)
		}
	}
	sort.Strings(rels)
	return rels
}

func (ws *Workspace) linkMethodParents(relFiles []string, symbolsByFile map[string][]IndexedSymbol) {
	typeByPkg := make(map[string]map[string]string)
	for _, sym := range ws.SymByID {
		if sym.Kind == "struct" || sym.Kind == "type" || sym.Kind == "interface" {
			fe := ws.Files[sym.File]
			if fe == nil {
				continue
			}
			m := typeByPkg[fe.PkgDir]
			if m == nil {
				m = make(map[string]string)
				typeByPkg[fe.PkgDir] = m
			}
			m[sym.Name] = sym.ID
		}
	}

	for _, rel := range relFiles {
		fe := ws.Files[rel]
		if fe == nil {
			continue
		}
		m := typeByPkg[fe.PkgDir]
		if m == nil {
			continue
		}
		for i := range fe.Symbols {
			sym := &fe.Symbols[i]
			if sym.Kind == "method" {
				if dot := strings.IndexByte(sym.Name, '.'); dot > 0 {
					recvName := sym.Name[:dot]
					if parentID, ok := m[recvName]; ok {
						sym.ParentID = parentID
						if g, ok2 := ws.SymByID[sym.ID]; ok2 {
							g.ParentID = parentID
						}
					}
				}
			}
		}
		if _, exists := symbolsByFile[rel]; exists {
			symbolsByFile[rel] = fe.Symbols
		}
	}
}

func (ws *Workspace) extractFileSymbols(fe *FileEntry) []IndexedSymbol {
	fe.Symbols = nil
	fe.SymbolByID = make(map[string]*IndexedSymbol)
	fe.DeclByteKeys = make(map[string]string)

	if fe.AST == nil {
		return []IndexedSymbol{}
	}

	usedIDs := make(map[string]bool)
	uniqueID := func(base string) string {
		if !usedIDs[base] {
			usedIDs[base] = true
			return base
		}
		for n := 2; ; n++ {
			cand := base + "#" + strconv.Itoa(n)
			if !usedIDs[cand] {
				usedIDs[cand] = true
				return cand
			}
		}
	}

	f := fe.Fset.File(fe.AST.Pos())
	if f == nil {
		return []IndexedSymbol{}
	}

	offsetOf := func(p token.Pos) int {
		if !p.IsValid() {
			return 0
		}
		return f.Offset(p)
	}

	addSym := func(sym IndexedSymbol, declIdents []*ast.Ident) {
		fe.Symbols = append(fe.Symbols, sym)
		ptr := &fe.Symbols[len(fe.Symbols)-1]
		fe.SymbolByID[sym.ID] = ptr
		ws.SymByID[sym.ID] = ptr
		for _, id := range declIdents {
			if id == nil {
				continue
			}
			s := offsetOf(id.Pos())
			e := offsetOf(id.End())
			fe.DeclByteKeys[strconv.Itoa(s)+":"+strconv.Itoa(e)] = sym.ID
		}
	}

	for _, decl := range fe.AST.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			startByte := offsetOf(d.Pos())
			if d.Doc != nil && len(d.Doc.List) > 0 {
				docStart := offsetOf(d.Doc.Pos())
				if docStart < startByte {
					startByte = docStart
				}
			}
			endByte := offsetOf(d.End())
			if startByte < 0 || endByte > len(fe.Content) || startByte > endByte {
				continue
			}
			code := fe.Content[startByte:endByte]
			posStart := f.Position(token.Pos(f.Base() + startByte))
			posEnd := f.Position(token.Pos(f.Base() + endByte))

			fnName := d.Name.Name
			kind := "function"
			fullName := fnName
			if d.Recv != nil && len(d.Recv.List) > 0 {
				recvType := extractReceiverTypeName(d.Recv.List[0].Type)
				if recvType != "" {
					fullName = recvType + "." + fnName
					kind = "method"
				}
			} else if fe.IsTest && isGoTestFunc(d) {
				kind = "test"
			}

			sigEnd := endByte
			if d.Body != nil {
				sigEnd = offsetOf(d.Body.Lbrace)
			}
			sigStart := offsetOf(d.Pos())
			sig := strings.TrimSpace(collapseWhitespace(fe.Content[sigStart:sigEnd]))

			id := uniqueID(fe.RelPath + "::" + fullName)
			addSym(IndexedSymbol{
				ID:        id,
				Kind:      kind,
				Name:      fullName,
				File:      fe.RelPath,
				Start:     fe.byteToUTF16(startByte),
				End:       fe.byteToUTF16(endByte),
				NameStart: fe.byteToUTF16(offsetOf(d.Name.Pos())),
				StartLine: posStart.Line,
				EndLine:   posEnd.Line,
				Column:    posStart.Column - 1,
				Sha:       shortSha(code),
				Signature: sig,
				Code:      code,
				Exported:  ast.IsExported(fnName),
			}, []*ast.Ident{d.Name})

		case *ast.GenDecl:
			if d.Tok == token.IMPORT {
				continue
			}

			if d.Tok == token.TYPE {
				if len(d.Specs) == 1 {
					ts, ok := d.Specs[0].(*ast.TypeSpec)
					if !ok {
						continue
					}
					startByte := offsetOf(d.Pos())
					if d.Doc != nil && len(d.Doc.List) > 0 {
						docStart := offsetOf(d.Doc.Pos())
						if docStart < startByte {
							startByte = docStart
						}
					}
					endByte := offsetOf(d.End())
					if startByte < 0 || endByte > len(fe.Content) || startByte > endByte {
						continue
					}
					code := fe.Content[startByte:endByte]
					posStart := f.Position(token.Pos(f.Base() + startByte))
					posEnd := f.Position(token.Pos(f.Base() + endByte))
					kind := goTypeSpecKind(ts)
					id := uniqueID(fe.RelPath + "::" + ts.Name.Name)
					addSym(IndexedSymbol{
						ID:        id,
						Kind:      kind,
						Name:      ts.Name.Name,
						File:      fe.RelPath,
						Start:     fe.byteToUTF16(startByte),
						End:       fe.byteToUTF16(endByte),
						NameStart: fe.byteToUTF16(offsetOf(ts.Name.Pos())),
						StartLine: posStart.Line,
						EndLine:   posEnd.Line,
						Column:    posStart.Column - 1,
						Sha:       shortSha(code),
						Signature: buildGoTypeSignature(ts, code),
						Code:      code,
						Exported:  ast.IsExported(ts.Name.Name),
					}, []*ast.Ident{ts.Name})
				} else {
					for _, spec := range d.Specs {
						ts, ok := spec.(*ast.TypeSpec)
						if !ok {
							continue
						}
						startByte := offsetOf(ts.Pos())
						if ts.Doc != nil && len(ts.Doc.List) > 0 {
							docStart := offsetOf(ts.Doc.Pos())
							if docStart < startByte {
								startByte = docStart
							}
						}
						endByte := offsetOf(ts.End())
						if startByte < 0 || endByte > len(fe.Content) || startByte > endByte {
							continue
						}
						code := fe.Content[startByte:endByte]
						posStart := f.Position(token.Pos(f.Base() + startByte))
						posEnd := f.Position(token.Pos(f.Base() + endByte))
						kind := goTypeSpecKind(ts)
						id := uniqueID(fe.RelPath + "::" + ts.Name.Name)
						addSym(IndexedSymbol{
							ID:        id,
							Kind:      kind,
							Name:      ts.Name.Name,
							File:      fe.RelPath,
							Start:     fe.byteToUTF16(startByte),
							End:       fe.byteToUTF16(endByte),
							NameStart: fe.byteToUTF16(offsetOf(ts.Name.Pos())),
							StartLine: posStart.Line,
							EndLine:   posEnd.Line,
							Column:    posStart.Column - 1,
							Sha:       shortSha(code),
							Signature: buildGoTypeSignature(ts, code),
							Code:      code,
							Exported:  ast.IsExported(ts.Name.Name),
						}, []*ast.Ident{ts.Name})
					}
				}
				continue
			}

			if d.Tok == token.CONST || d.Tok == token.VAR {
				startByte := offsetOf(d.Pos())
				if d.Doc != nil && len(d.Doc.List) > 0 {
					docStart := offsetOf(d.Doc.Pos())
					if docStart < startByte {
						startByte = docStart
					}
				}
				endByte := offsetOf(d.End())
				if startByte < 0 || endByte > len(fe.Content) || startByte > endByte {
					continue
				}
				code := fe.Content[startByte:endByte]
				isIotaEnum := d.Tok == token.CONST && d.Lparen.IsValid() && strings.Contains(code, "iota")

				// For non-iota grouped const (...) / var (...) blocks (e.g. fasthttp headers.go / strings.go),
				// index each ValueSpec individually so all 100+ constants/vars are discoverable.
				if d.Lparen.IsValid() && len(d.Specs) > 1 && !isIotaEnum {
					for _, spec := range d.Specs {
						vs, ok := spec.(*ast.ValueSpec)
						if !ok {
							continue
						}
						var specIdents []*ast.Ident
						for _, n := range vs.Names {
							if n.Name != "_" {
								specIdents = append(specIdents, n)
							}
						}
						if len(specIdents) == 0 {
							continue
						}
						sStart := offsetOf(vs.Pos())
						if vs.Doc != nil && len(vs.Doc.List) > 0 {
							ds := offsetOf(vs.Doc.Pos())
							if ds < sStart {
								sStart = ds
							}
						}
						sEnd := offsetOf(vs.End())
						if vs.Comment != nil && len(vs.Comment.List) > 0 {
							ce := offsetOf(vs.Comment.End())
							if ce > sEnd {
								sEnd = ce
							}
						}
						if sStart < 0 || sEnd > len(fe.Content) || sStart > sEnd {
							continue
						}
						sCode := fe.Content[sStart:sEnd]
						pStart := f.Position(token.Pos(f.Base() + sStart))
						pEnd := f.Position(token.Pos(f.Base() + sEnd))
						firstName := specIdents[0].Name
						sig := firstLineTruncated(sCode, 140)
						id := uniqueID(fe.RelPath + "::" + firstName)
						addSym(IndexedSymbol{
							ID:        id,
							Kind:      "const",
							Name:      firstName,
							File:      fe.RelPath,
							Start:     fe.byteToUTF16(sStart),
							End:       fe.byteToUTF16(sEnd),
							NameStart: fe.byteToUTF16(offsetOf(specIdents[0].Pos())),
							StartLine: pStart.Line,
							EndLine:   pEnd.Line,
							Column:    pStart.Column - 1,
							Sha:       shortSha(sCode),
							Signature: sig,
							Code:      sCode,
							Exported:  ast.IsExported(firstName),
						}, specIdents)
					}
					continue
				}

				posStart := f.Position(token.Pos(f.Base() + startByte))
				posEnd := f.Position(token.Pos(f.Base() + endByte))

				var allIdents []*ast.Ident
				for _, spec := range d.Specs {
					if vs, ok := spec.(*ast.ValueSpec); ok {
						for _, n := range vs.Names {
							if n.Name != "_" {
								allIdents = append(allIdents, n)
							}
						}
					}
				}
				if len(allIdents) == 0 {
					continue
				}
				firstName := allIdents[0].Name
				kind := "const"
				if isIotaEnum {
					kind = "enum"
				}
				sig := firstLineTruncated(code, 140)
				if kind == "enum" {
					lines := strings.Split(code, "\n")
					if len(lines) > 6 {
						lines = lines[:6]
					}
					sig = strings.Join(lines, "\n")
				}
				id := uniqueID(fe.RelPath + "::" + firstName)
				addSym(IndexedSymbol{
					ID:        id,
					Kind:      kind,
					Name:      firstName,
					File:      fe.RelPath,
					Start:     fe.byteToUTF16(startByte),
					End:       fe.byteToUTF16(endByte),
					NameStart: fe.byteToUTF16(offsetOf(allIdents[0].Pos())),
					StartLine: posStart.Line,
					EndLine:   posEnd.Line,
					Column:    posStart.Column - 1,
					Sha:       shortSha(code),
					Signature: sig,
					Code:      code,
					Exported:  ast.IsExported(firstName),
				}, allIdents)
			}
		}
	}

	for i := range fe.Symbols {
		ptr := &fe.Symbols[i]
		fe.SymbolByID[ptr.ID] = ptr
		ws.SymByID[ptr.ID] = ptr
	}

	return fe.Symbols
}

func extractReceiverTypeName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return extractReceiverTypeName(t.X)
	case *ast.IndexExpr:
		return extractReceiverTypeName(t.X)
	case *ast.IndexListExpr:
		return extractReceiverTypeName(t.X)
	case *ast.Ident:
		return t.Name
	default:
		return ""
	}
}

func isGoTestFunc(d *ast.FuncDecl) bool {
	name := d.Name.Name
	return strings.HasPrefix(name, "Test") ||
		strings.HasPrefix(name, "Benchmark") ||
		strings.HasPrefix(name, "Fuzz") ||
		strings.HasPrefix(name, "Example")
}

func goTypeSpecKind(ts *ast.TypeSpec) string {
	switch ts.Type.(type) {
	case *ast.StructType:
		return "struct"
	case *ast.InterfaceType:
		return "interface"
	default:
		return "type"
	}
}

func buildGoTypeSignature(ts *ast.TypeSpec, code string) string {
	lines := strings.Split(code, "\n")
	maxLines := 6
	if _, isStruct := ts.Type.(*ast.StructType); isStruct {
		maxLines = 16
	}
	if len(lines) <= maxLines {
		return code
	}
	return strings.Join(lines[:maxLines], "\n") + "\n\t// ..."
}

func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func firstLineTruncated(code string, max int) string {
	line := strings.SplitN(code, "\n", 2)[0]
	if len(line) > max {
		return line[:max] + " ..."
	}
	return line
}

// --- Type-checking with go/types ---

type workspaceImporter struct {
	ws       *Workspace
	fset     *token.FileSet
	visiting map[string]bool
	gcImp    types.Importer
}

func (imp *workspaceImporter) Import(path string) (*types.Package, error) {
	if relDir, ok := imp.ws.ImportToRelDir[path]; ok {
		if imp.visiting[relDir] {
			return types.NewPackage(path, filepath.Base(path)), nil
		}
		ps := imp.ws.Packages[relDir]
		if ps != nil {
			if ps.Dirty || !ps.Checked {
				imp.visiting[relDir] = true
				imp.ws.typeCheckPackage(ps, imp.visiting)
				delete(imp.visiting, relDir)
			}
			if ps.ProdPkg != nil {
				return ps.ProdPkg, nil
			}
		}
	}

	if imp.gcImp != nil {
		if pkg, err := imp.gcImp.Import(path); err == nil {
			return pkg, nil
		}
	}

	return imp.ws.DefaultImp.Import(path)
}

func (ws *Workspace) newImporter(fset *token.FileSet, visiting map[string]bool) types.Importer {
	lookup := func(importPath string) (io.ReadCloser, error) {
		if expFile, ok := ws.ExportFiles[importPath]; ok {
			return os.Open(expFile)
		}
		return nil, os.ErrNotExist
	}
	return &workspaceImporter{
		ws:       ws,
		fset:     fset,
		visiting: visiting,
		gcImp:    importer.ForCompiler(fset, "gc", lookup),
	}
}

func (ws *Workspace) ensurePackagesChecked(relDirs []string) {
	visiting := make(map[string]bool)
	for _, dir := range relDirs {
		ps, ok := ws.Packages[dir]
		if !ok {
			continue
		}
		if ps.Dirty || !ps.Checked {
			ws.typeCheckPackage(ps, visiting)
		}
	}
}

func (ws *Workspace) typeCheckPackage(ps *PkgState, visiting map[string]bool) {
	ps.Dirty = false
	ps.Checked = true
	ps.ProdPkg = nil
	ps.ProdInfo = nil
	ps.ProdMeta = nil
	ps.ProdDiags = nil
	ps.TestPkg = nil
	ps.TestInfo = nil
	ps.TestMeta = nil
	ps.TestDiags = nil
	ps.XTestPkg = nil
	ps.XTestInfo = nil
	ps.XTestMeta = nil
	ps.XTestDiags = nil

	var prodEntries []*FileEntry
	var whiteTestEntries []*FileEntry
	var blackTestEntries []*FileEntry

	for _, fe := range ws.Files {
		if fe.PkgDir != ps.RelDir || fe.AST == nil {
			continue
		}
		if !fe.IsTest {
			prodEntries = append(prodEntries, fe)
		} else if strings.HasSuffix(fe.PkgName, "_test") {
			blackTestEntries = append(blackTestEntries, fe)
		} else {
			whiteTestEntries = append(whiteTestEntries, fe)
		}
	}

	sort.Slice(prodEntries, func(i, j int) bool { return prodEntries[i].RelPath < prodEntries[j].RelPath })
	sort.Slice(whiteTestEntries, func(i, j int) bool { return whiteTestEntries[i].RelPath < whiteTestEntries[j].RelPath })
	sort.Slice(blackTestEntries, func(i, j int) bool { return blackTestEntries[i].RelPath < blackTestEntries[j].RelPath })

	checkGroup := func(importPath string, entries []*FileEntry) (*types.Package, *types.Info, *pkgCheckMeta, []RawDiag) {
		if len(entries) == 0 {
			return nil, nil, nil, nil
		}
		sharedFset := ws.SharedFset
		astFiles := make([]*ast.File, 0, len(entries))
		entryByAbs := make(map[string]*FileEntry, len(entries))
		for _, fe := range entries {
			if fe.AST != nil {
				astFiles = append(astFiles, fe.AST)
				entryByAbs[fe.AbsPath] = fe
			}
		}
		if len(astFiles) == 0 {
			return nil, nil, nil, nil
		}

		info := &types.Info{
			Types:      make(map[ast.Expr]types.TypeAndValue),
			Defs:       make(map[*ast.Ident]types.Object),
			Uses:       make(map[*ast.Ident]types.Object),
			Selections: make(map[*ast.SelectorExpr]*types.Selection),
		}

		var diags []RawDiag
		cfg := types.Config{
			Importer: ws.newImporter(sharedFset, visiting),
			Error: func(err error) {
				if te, ok := err.(types.Error); ok {
					pos := sharedFset.Position(te.Pos)
					fe := entryByAbs[pos.Filename]
					rel := pos.Filename
					utf16Off := 0
					if fe != nil {
						rel = fe.RelPath
						utf16Off = fe.byteToUTF16(pos.Offset)
					} else if r, rErr := filepath.Rel(ws.RootDir, pos.Filename); rErr == nil {
						rel = filepath.ToSlash(r)
					}
					diags = append(diags, RawDiag{
						File:     rel,
						Line:     pos.Line,
						ByteOff:  pos.Offset,
						UTF16Off: utf16Off,
						Code:     "GO_TYPE",
						Message:  te.Msg,
					})
				}
			},
		}

		pkg, _ := cfg.Check(importPath, sharedFset, astFiles, info)
		meta := &pkgCheckMeta{fset: sharedFset, entryByAbs: entryByAbs}
		return pkg, info, meta, diags
	}

	if len(prodEntries) > 0 {
		ps.ProdPkg, ps.ProdInfo, ps.ProdMeta, ps.ProdDiags = checkGroup(ps.ImportPath, prodEntries)
	}
	if len(whiteTestEntries) > 0 {
		combined := make([]*FileEntry, 0, len(prodEntries)+len(whiteTestEntries))
		combined = append(combined, prodEntries...)
		combined = append(combined, whiteTestEntries...)
		ps.TestPkg, ps.TestInfo, ps.TestMeta, ps.TestDiags = checkGroup(ps.ImportPath, combined)
	}
	if len(blackTestEntries) > 0 {
		ps.XTestPkg, ps.XTestInfo, ps.XTestMeta, ps.XTestDiags = checkGroup(ps.ImportPath+"_test", blackTestEntries)
	}
}

func (ws *Workspace) rebuildObjToSymID() {
	ws.ObjToSymID = make(map[types.Object]string)

	registerInfo := func(info *types.Info, meta *pkgCheckMeta) {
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
			fe := meta.entryByAbs[f.Name()]
			if fe == nil {
				continue
			}
			key := strconv.Itoa(f.Offset(ident.Pos())) + ":" + strconv.Itoa(f.Offset(ident.End()))
			if symID, ok := fe.DeclByteKeys[key]; ok {
				ws.ObjToSymID[obj] = symID
			}
		}
	}

	for _, ps := range ws.Packages {
		registerInfo(ps.ProdInfo, ps.ProdMeta)
		registerInfo(ps.TestInfo, ps.TestMeta)
		registerInfo(ps.XTestInfo, ps.XTestMeta)
	}
}

func (ws *Workspace) collectEdgesForFiles(relFiles []string) []ExtractedEdge {
	relSet := make(map[string]bool, len(relFiles))
	dirs := make(map[string]bool)
	for _, r := range relFiles {
		relSet[r] = true
		if fe, ok := ws.Files[r]; ok {
			dirs[fe.PkgDir] = true
		}
	}

	var edges []ExtractedEdge
	seenEdge := make(map[string]bool)

	scanInfo := func(info *types.Info, meta *pkgCheckMeta, onlyTestFiles bool) {
		if info == nil || meta == nil {
			return
		}
		for ident, obj := range info.Uses {
			if obj == nil || ident == nil {
				continue
			}
			targetID, ok := ws.ObjToSymID[obj]
			if !ok {
				continue
			}
			f := meta.fset.File(ident.Pos())
			if f == nil {
				continue
			}
			fe := meta.entryByAbs[f.Name()]
			if fe == nil || !relSet[fe.RelPath] {
				continue
			}
			if onlyTestFiles && !fe.IsTest {
				continue
			}
			utf16Off := fe.byteToUTF16(f.Offset(ident.Pos()))
			enclosing := findEnclosingSymInFile(fe, utf16Off)
			if enclosing == nil || enclosing.ID == targetID || enclosing.ParentID == targetID {
				continue
			}
			targetSym := ws.SymByID[targetID]
			if targetSym == nil {
				continue
			}
			line := f.Position(ident.Pos()).Line
			edgeKey := enclosing.ID + "->" + targetID
			if seenEdge[edgeKey] {
				continue
			}
			seenEdge[edgeKey] = true

			isTypeRef := targetSym.Kind == "interface" ||
				targetSym.Kind == "type" ||
				targetSym.Kind == "enum" ||
				targetSym.Kind == "struct"
			if _, isTypeName := obj.(*types.TypeName); isTypeName {
				isTypeRef = true
			}

			edges = append(edges, ExtractedEdge{
				FromID:    enclosing.ID,
				ToID:      targetID,
				File:      fe.RelPath,
				Line:      line,
				IsTypeRef: isTypeRef,
			})
		}
	}

	for dir := range dirs {
		ps := ws.Packages[dir]
		if ps == nil {
			continue
		}
		scanInfo(ps.ProdInfo, ps.ProdMeta, false)
		scanInfo(ps.TestInfo, ps.TestMeta, true)
		scanInfo(ps.XTestInfo, ps.XTestMeta, false)
	}

	return edges
}

func findEnclosingSymInFile(fe *FileEntry, utf16Off int) *IndexedSymbol {
	syms := fe.Symbols
	n := len(syms)
	if n == 0 {
		return nil
	}
	// Binary search for the first symbol with Start > utf16Off (fe.Symbols is sorted by Start)
	idx := sort.Search(n, func(i int) bool {
		return syms[i].Start > utf16Off
	})
	var best *IndexedSymbol
	for i := idx - 1; i >= 0; i-- {
		s := &syms[i]
		if utf16Off <= s.End {
			if best == nil || (s.End-s.Start) < (best.End-best.Start) {
				best = s
			}
		} else if best != nil {
			break
		}
	}
	return best
}

// --- Enclosing Scope Extraction ---

var identRegex = regexp.MustCompile(`[A-Za-z_][A-Za-z0-9_]*`)

func (ws *Workspace) extractEnclosingScope(symID string, omitLocalIDs []string) string {
	sym, ok := ws.SymByID[symID]
	if !ok {
		return ""
	}
	fe, ok := ws.Files[sym.File]
	if !ok || fe.AST == nil {
		return ""
	}
	f := fe.Fset.File(fe.AST.Pos())
	if f == nil {
		return ""
	}

	omitSet := make(map[string]bool, len(omitLocalIDs))
	for _, id := range omitLocalIDs {
		omitSet[id] = true
	}

	codeTokens := make(map[string]bool)
	for _, tok := range identRegex.FindAllString(sym.Code, -1) {
		codeTokens[tok] = true
	}

	var parts []string

	pkgHeader := "package " + fe.PkgName

	if len(fe.AST.Imports) > 0 {
		var usedSpecs []string
		for _, imp := range fe.AST.Imports {
			localName := ""
			if imp.Name != nil {
				localName = imp.Name.Name
			} else {
				p := strings.Trim(imp.Path.Value, `"`)
				if slash := strings.LastIndexByte(p, '/'); slash >= 0 {
					localName = p[slash+1:]
				} else {
					localName = p
				}
			}
			if localName == "." || localName == "_" || codeTokens[localName] {
				s := f.Offset(imp.Pos())
				e := f.Offset(imp.End())
				if s >= 0 && e <= len(fe.Content) {
					usedSpecs = append(usedSpecs, "\t"+strings.TrimSpace(fe.Content[s:e]))
				}
			}
		}
		if len(usedSpecs) == 1 {
			parts = append(parts, pkgHeader+"\n\nimport "+strings.TrimSpace(usedSpecs[0]))
		} else if len(usedSpecs) > 1 {
			parts = append(parts, pkgHeader+"\n\nimport (\n"+strings.Join(usedSpecs, "\n")+"\n)")
		} else {
			parts = append(parts, pkgHeader)
		}
	} else {
		parts = append(parts, pkgHeader)
	}

	var localDecls []string
	localLines := 0
	for i := range fe.Symbols {
		s := &fe.Symbols[i]
		if s.ID == sym.ID || omitSet[s.ID] {
			continue
		}
		if s.Kind != "const" && s.Kind != "enum" {
			continue
		}
		if !codeTokens[s.Name] {
			continue
		}
		lc := strings.Count(s.Code, "\n") + 1
		if localLines+lc <= 20 {
			localDecls = append(localDecls, s.Code)
			localLines += lc
		}
	}
	if len(localDecls) > 0 {
		parts = append(parts, strings.Join(localDecls, "\n"))
	}

	if sym.Kind == "method" && sym.ParentID != "" {
		if parentSym, ok := ws.SymByID[sym.ParentID]; ok {
			// Strip leading doc comments from struct scope stub to save tokens
			lines := strings.Split(parentSym.Code, "\n")
			startIdx := 0
			for startIdx < len(lines) {
				tr := strings.TrimSpace(lines[startIdx])
				if tr == "" || strings.HasPrefix(tr, "//") {
					startIdx++
				} else {
					break
				}
			}
			lines = lines[startIdx:]
			if len(lines) > 16 {
				lines = append(lines[:15], "\t// ...", "}")
			}
			if len(lines) > 0 {
				parts = append(parts, strings.Join(lines, "\n"))
			}
		}
	}

	return strings.Join(parts, "\n\n")
}

// --- Interface Implementations ---

func (ws *Workspace) findImplementations(symID string, limit int) []string {
	if limit <= 0 {
		limit = 3
	}
	sym, ok := ws.SymByID[symID]
	if !ok || sym.Kind != "interface" {
		return nil
	}
	fe := ws.Files[sym.File]
	if fe == nil {
		return nil
	}

	// Ensure all workspace packages are freshly type-checked before checking satisfaction
	allDirs := make([]string, 0, len(ws.Packages))
	needsRefresh := false
	for d, ps := range ws.Packages {
		allDirs = append(allDirs, d)
		if ps.Dirty || !ps.Checked {
			needsRefresh = true
		}
	}
	sort.Strings(allDirs)
	if needsRefresh {
		ws.ensureExportMap()
		ws.ensurePackagesChecked(allDirs)
		ws.rebuildObjToSymID()
	}

	ps := ws.Packages[fe.PkgDir]
	if ps == nil || ps.ProdPkg == nil {
		return nil
	}
	ifaceObj := ps.ProdPkg.Scope().Lookup(sym.Name)
	if ifaceObj == nil {
		return nil
	}
	iface, ok := ifaceObj.Type().Underlying().(*types.Interface)
	if !ok || iface.NumMethods() == 0 {
		return nil
	}

	var out []string
	seen := make(map[string]bool)

	for _, d := range allDirs {
		other := ws.Packages[d]
		if other == nil || other.ProdPkg == nil {
			continue
		}
		scope := other.ProdPkg.Scope()
		for _, name := range scope.Names() {
			if len(out) >= limit {
				return out
			}
			obj := scope.Lookup(name)
			tn, ok := obj.(*types.TypeName)
			if !ok {
				continue
			}
			if _, isIface := tn.Type().Underlying().(*types.Interface); isIface {
				continue
			}
			t := tn.Type()
			if types.Implements(t, iface) || types.Implements(types.NewPointer(t), iface) {
				if implSymID, ok := ws.ObjToSymID[obj]; ok && !seen[implSymID] {
					seen[implSymID] = true
					out = append(out, implSymID)
				}
			}
		}
	}
	return out
}
