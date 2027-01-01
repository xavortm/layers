package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type RPCRequest struct {
	ID     int             `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type RPCResponse struct {
	ID     int         `json:"id"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

type IndexedSymbol struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	File      string `json:"file"`
	Start     int    `json:"start"`
	End       int    `json:"end"`
	NameStart int    `json:"nameStart"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
	Column    int    `json:"column"`
	Sha       string `json:"sha"`
	Signature string `json:"signature"`
	Code      string `json:"code"`
	Exported  bool   `json:"exported"`
	ParentID  string `json:"parentId,omitempty"`
}

type ExtractedEdge struct {
	FromID    string `json:"fromId"`
	ToID      string `json:"toId"`
	File      string `json:"file"`
	Line      int    `json:"line"`
	IsTypeRef bool   `json:"isTypeRef"`
}

type FileEntry struct {
	RelPath      string
	AbsPath      string
	PkgDir       string // rel dir ("" for root)
	PkgName      string
	IsTest       bool
	Content      string
	ASCIIOnly    bool
	UTF16Prefix  []int // nil if ASCIIOnly; else len(Content)+1 mapping byteOff -> utf16Off in O(1)
	Fset         *token.FileSet
	AST          *ast.File
	ParseErr     error
	Symbols      []IndexedSymbol
	SymbolByID   map[string]*IndexedSymbol
	DeclByteKeys map[string]string // "startByte:endByte" -> symbolID
}

func (fe *FileEntry) byteToUTF16(byteOff int) int {
	if byteOff <= 0 {
		return 0
	}
	if byteOff >= len(fe.Content) {
		if fe.ASCIIOnly {
			return len(fe.Content)
		}
		return fe.UTF16Prefix[len(fe.Content)]
	}
	if fe.ASCIIOnly {
		return byteOff
	}
	return fe.UTF16Prefix[byteOff]
}

type pkgCheckMeta struct {
	fset       *token.FileSet
	entryByAbs map[string]*FileEntry
}

type PkgState struct {
	RelDir     string
	ImportPath string
	PkgName    string
	ProdPkg    *types.Package
	ProdInfo   *types.Info
	ProdMeta   *pkgCheckMeta
	ProdDiags  []RawDiag
	TestPkg    *types.Package
	TestInfo   *types.Info
	TestMeta   *pkgCheckMeta
	TestDiags  []RawDiag
	XTestPkg   *types.Package // package foo_test
	XTestInfo  *types.Info
	XTestMeta  *pkgCheckMeta
	XTestDiags []RawDiag
	Dirty      bool
	Checked    bool
}

type RawDiag struct {
	File     string
	Line     int
	ByteOff  int
	UTF16Off int
	Code     string
	Message  string
}

type ModuleRoot struct {
	RelDir     string // "" for root, or "sub/mod"
	ModulePath string
}

type Workspace struct {
	RootDir        string
	Modules        []ModuleRoot          // sorted longest RelDir first for prefix matching
	SharedFset     *token.FileSet        // shared across parsed ASTs so go/types reuses ASTs without re-parsing
	Files          map[string]*FileEntry // relPath -> FileEntry
	Packages       map[string]*PkgState  // relDir -> PkgState
	ImportToRelDir map[string]string     // importPath -> relDir
	PkgNameToPaths map[string][]string   // pkgName -> []importPath (workspace)
	ExportFiles    map[string]string     // external importPath -> .a export file
	ExportByBase   map[string][]string   // basePkgName -> []importPath (from ExportFiles)
	ExportsLoaded  bool
	exportWg       sync.WaitGroup
	exportMu       sync.Mutex
	ObjToSymID     map[types.Object]string
	SymByID        map[string]*IndexedSymbol
	DefaultImp     types.Importer
}

var ignoredDirs = map[string]bool{
	"node_modules": true,
	"dist":         true,
	"build":        true,
	".git":         true,
	".layers":      true,
	"coverage":     true,
	".next":        true,
	".worktrees":   true,
	"vendor":       true,
	"testdata":     true,
	"target":       true,
	".venv":        true,
	"__pycache__":  true,
	".gradle":      true,
}

func newWorkspace(rootDir string) *Workspace {
	absRoot, err := filepath.Abs(rootDir)
	if err == nil {
		if real, err2 := filepath.EvalSymlinks(absRoot); err2 == nil {
			absRoot = real
		}
	} else {
		absRoot = rootDir
	}

	ws := &Workspace{
		RootDir:        absRoot,
		SharedFset:     token.NewFileSet(),
		Files:          make(map[string]*FileEntry),
		Packages:       make(map[string]*PkgState),
		ImportToRelDir: make(map[string]string),
		PkgNameToPaths: make(map[string][]string),
		ExportFiles:    make(map[string]string),
		ExportByBase:   make(map[string][]string),
		ObjToSymID:     make(map[types.Object]string),
		SymByID:        make(map[string]*IndexedSymbol),
		DefaultImp:     importer.Default(),
	}
	ws.loadModules()
	// Overlap `go list -e -export -deps` with parallel file scanning & parsing
	ws.startExportMapAsync()
	ws.scanAllFiles()
	return ws
}

func parseModulePathFromGoMod(modPath string) string {
	data, err := os.ReadFile(modPath)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "module ") {
			mod := strings.TrimSpace(strings.TrimPrefix(trimmed, "module "))
			mod = strings.Trim(mod, `"`)
			if idx := strings.Index(mod, "//"); idx >= 0 {
				mod = strings.TrimSpace(mod[:idx])
			}
			return mod
		}
	}
	return ""
}

func (ws *Workspace) loadModules() {
	ws.Modules = nil
	seen := make(map[string]bool)

	addModDir := func(relDir string) {
		clean := filepath.ToSlash(filepath.Clean(relDir))
		if clean == "." {
			clean = ""
		}
		if seen[clean] {
			return
		}
		modFile := filepath.Join(ws.RootDir, filepath.FromSlash(clean), "go.mod")
		mp := parseModulePathFromGoMod(modFile)
		if mp != "" {
			seen[clean] = true
			ws.Modules = append(ws.Modules, ModuleRoot{RelDir: clean, ModulePath: mp})
		}
	}

	// 1. Root go.mod
	addModDir("")

	// 2. go.work use directives (multi-module workspaces)
	workPath := filepath.Join(ws.RootDir, "go.work")
	if data, err := os.ReadFile(workPath); err == nil {
		inUseBlock := false
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if idx := strings.Index(trimmed, "//"); idx >= 0 {
				trimmed = strings.TrimSpace(trimmed[:idx])
			}
			if trimmed == "" {
				continue
			}
			if strings.HasPrefix(trimmed, "use (") {
				inUseBlock = true
				continue
			}
			if inUseBlock {
				if trimmed == ")" {
					inUseBlock = false
					continue
				}
				addModDir(strings.Trim(trimmed, `"`))
				continue
			}
			if strings.HasPrefix(trimmed, "use ") {
				dir := strings.TrimSpace(strings.TrimPrefix(trimmed, "use "))
				addModDir(strings.Trim(dir, `"`))
			}
		}
	}

	// 3. Also discover any nested go.mod (up to depth 3) for monorepos without go.work
	_ = filepath.WalkDir(ws.RootDir, func(full string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, rErr := filepath.Rel(ws.RootDir, full)
		if rErr != nil {
			return nil
		}
		if d.IsDir() {
			if full != ws.RootDir {
				if ignoredDirs[d.Name()] || strings.HasPrefix(d.Name(), ".") {
					return filepath.SkipDir
				}
				if _, statErr := os.Stat(filepath.Join(full, ".git")); statErr == nil {
					return filepath.SkipDir
				}
				if strings.Count(filepath.ToSlash(rel), "/") >= 3 {
					return filepath.SkipDir
				}
			}
			return nil
		}
		if d.Name() == "go.mod" {
			addModDir(filepath.Dir(rel))
		}
		return nil
	})

	// Sort longest RelDir first so sub-modules match before root module
	sort.Slice(ws.Modules, func(i, j int) bool {
		return len(ws.Modules[i].RelDir) > len(ws.Modules[j].RelDir)
	})
}

func (ws *Workspace) startExportMapAsync() {
	ws.exportMu.Lock()
	if ws.ExportsLoaded {
		ws.exportMu.Unlock()
		return
	}
	ws.ExportsLoaded = true
	modules := append([]ModuleRoot(nil), ws.Modules...)
	ws.exportWg.Add(1)
	ws.exportMu.Unlock()

	go func() {
		defer ws.exportWg.Done()
		if len(modules) == 0 {
			return
		}
		expFiles := make(map[string]string)
		expByBase := make(map[string][]string)

		for _, mod := range modules {
			modDir := ws.RootDir
			if mod.RelDir != "" {
				modDir = filepath.Join(ws.RootDir, filepath.FromSlash(mod.RelDir))
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			cmd := exec.CommandContext(ctx, "go", "list", "-e", "-export", "-deps", "-json", "./...")
			cmd.Dir = modDir
			out, err := cmd.Output()
			cancel()
			if err != nil || len(out) == 0 {
				continue
			}
			dec := json.NewDecoder(bytes.NewReader(out))
			for {
				var pkg struct {
					ImportPath string `json:"ImportPath"`
					Name       string `json:"Name"`
					Export     string `json:"Export"`
				}
				if err := dec.Decode(&pkg); err != nil {
					break
				}
				if pkg.ImportPath != "" && pkg.Export != "" {
					expFiles[pkg.ImportPath] = pkg.Export
					if pkg.Name != "" && pkg.Name != "main" && !strings.Contains(pkg.ImportPath, "/internal/") && !strings.HasPrefix(pkg.ImportPath, "internal/") {
						existing := expByBase[pkg.Name]
						dup := false
						for _, p := range existing {
							if p == pkg.ImportPath {
								dup = true
								break
							}
						}
						if !dup {
							expByBase[pkg.Name] = append(existing, pkg.ImportPath)
						}
					}
				}
			}
		}
		for k := range expByBase {
			sort.Strings(expByBase[k])
		}
		ws.exportMu.Lock()
		ws.ExportFiles = expFiles
		ws.ExportByBase = expByBase
		ws.exportMu.Unlock()
	}()
}

func (ws *Workspace) ensureExportMap() {
	ws.startExportMapAsync()
	ws.exportWg.Wait()
	// Filter out any local workspace packages from ExportByBase now that ImportToRelDir is populated
	for base, paths := range ws.ExportByBase {
		filtered := paths[:0]
		for _, p := range paths {
			if _, isLocal := ws.ImportToRelDir[p]; !isLocal {
				filtered = append(filtered, p)
			}
		}
		if len(filtered) == 0 {
			delete(ws.ExportByBase, base)
		} else {
			ws.ExportByBase[base] = filtered
		}
	}
}

func (ws *Workspace) importPathForDir(relDir string) string {
	clean := filepath.ToSlash(relDir)
	if clean == "." {
		clean = ""
	}
	for _, mod := range ws.Modules {
		if mod.RelDir == "" {
			if clean == "" {
				return mod.ModulePath
			}
			return mod.ModulePath + "/" + clean
		}
		if clean == mod.RelDir {
			return mod.ModulePath
		}
		if strings.HasPrefix(clean, mod.RelDir+"/") {
			suffix := strings.TrimPrefix(clean, mod.RelDir+"/")
			return mod.ModulePath + "/" + suffix
		}
	}
	if clean == "" {
		return filepath.Base(ws.RootDir)
	}
	return clean
}

func matchesHostBuildConstraints(absPath string) bool {
	dir := filepath.Dir(absPath)
	base := filepath.Base(absPath)
	ok, err := build.Default.MatchFile(dir, base)
	if err != nil {
		// On transient parse error in a file being edited, keep it included
		return true
	}
	return ok
}

func (ws *Workspace) scanAllFiles() {
	ws.SharedFset = token.NewFileSet()
	ws.Files = make(map[string]*FileEntry)
	ws.Packages = make(map[string]*PkgState)
	ws.ImportToRelDir = make(map[string]string)
	ws.PkgNameToPaths = make(map[string][]string)

	type candidate struct {
		relPosix string
		absPath  string
	}
	var candidates []candidate

	_ = filepath.WalkDir(ws.RootDir, func(full string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if full != ws.RootDir {
				if ignoredDirs[name] || strings.HasPrefix(name, ".") {
					return filepath.SkipDir
				}
				if _, statErr := os.Stat(filepath.Join(full, ".git")); statErr == nil {
					return filepath.SkipDir
				}
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		rel, err := filepath.Rel(ws.RootDir, full)
		if err != nil {
			return nil
		}
		candidates = append(candidates, candidate{
			relPosix: filepath.ToSlash(rel),
			absPath:  full,
		})
		return nil
	})

	if len(candidates) > 0 {
		results := make([]*FileEntry, len(candidates))
		workers := runtime.NumCPU()
		if workers > len(candidates) {
			workers = len(candidates)
		}
		if workers < 1 {
			workers = 1
		}
		jobs := make(chan int, len(candidates))
		for i := range candidates {
			jobs <- i
		}
		close(jobs)

		var wg sync.WaitGroup
		wg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer wg.Done()
				for idx := range jobs {
					c := candidates[idx]
					if !matchesHostBuildConstraints(c.absPath) {
						continue
					}
					content, err := os.ReadFile(c.absPath)
					if err != nil {
						continue
					}
					results[idx] = ws.buildFileEntry(c.relPosix, c.absPath, string(content))
				}
			}()
		}
		wg.Wait()

		for _, fe := range results {
			if fe != nil {
				ws.Files[fe.RelPath] = fe
			}
		}
	}

	ws.rebuildPackageRegistry()
}

func buildUTF16Prefix(s string) []int {
	prefix := make([]int, len(s)+1)
	u := 0
	for i := 0; i < len(s); {
		r, sz := utf8.DecodeRuneInString(s[i:])
		for j := 0; j < sz; j++ {
			prefix[i+j] = u
		}
		if r >= 0x10000 {
			u += 2
		} else {
			u++
		}
		i += sz
	}
	prefix[len(s)] = u
	return prefix
}

func (ws *Workspace) buildFileEntry(relPosix, absPath, content string) *FileEntry {
	fset := ws.SharedFset
	astFile, parseErr := parser.ParseFile(fset, absPath, content, parser.ParseComments)
	relDir := filepath.ToSlash(filepath.Dir(relPosix))
	if relDir == "." {
		relDir = ""
	}
	pkgName := ""
	if astFile != nil && astFile.Name != nil {
		pkgName = astFile.Name.Name
	}
	ascii := isASCII(content)
	var prefix []int
	if !ascii {
		prefix = buildUTF16Prefix(content)
	}
	return &FileEntry{
		RelPath:      relPosix,
		AbsPath:      absPath,
		PkgDir:       relDir,
		PkgName:      pkgName,
		IsTest:       strings.HasSuffix(relPosix, "_test.go"),
		Content:      content,
		ASCIIOnly:    ascii,
		UTF16Prefix:  prefix,
		Fset:         fset,
		AST:          astFile,
		ParseErr:     parseErr,
		SymbolByID:   make(map[string]*IndexedSymbol),
		DeclByteKeys: make(map[string]string),
	}
}

func (ws *Workspace) upsertFileEntry(relPosix, absPath, content string) *FileEntry {
	fe := ws.buildFileEntry(relPosix, absPath, content)
	ws.Files[relPosix] = fe
	return fe
}

func (ws *Workspace) rebuildPackageRegistry() {
	ws.ImportToRelDir = make(map[string]string)
	ws.PkgNameToPaths = make(map[string][]string)

	dirsSeen := make(map[string]bool)
	for _, fe := range ws.Files {
		dirsSeen[fe.PkgDir] = true
		ps, ok := ws.Packages[fe.PkgDir]
		if !ok {
			ps = &PkgState{
				RelDir:     fe.PkgDir,
				ImportPath: ws.importPathForDir(fe.PkgDir),
				Dirty:      true,
			}
			ws.Packages[fe.PkgDir] = ps
		}
		if !fe.IsTest && fe.PkgName != "" {
			ps.PkgName = fe.PkgName
		} else if ps.PkgName == "" && fe.PkgName != "" {
			ps.PkgName = strings.TrimSuffix(fe.PkgName, "_test")
		}
	}
	for dir := range ws.Packages {
		if !dirsSeen[dir] {
			delete(ws.Packages, dir)
		}
	}
	for dir, ps := range ws.Packages {
		ws.ImportToRelDir[ps.ImportPath] = dir
		if ps.PkgName != "" && ps.PkgName != "main" {
			ws.PkgNameToPaths[ps.PkgName] = append(ws.PkgNameToPaths[ps.PkgName], ps.ImportPath)
		}
	}
	for k := range ws.PkgNameToPaths {
		sort.Strings(ws.PkgNameToPaths[k])
	}
}

func (ws *Workspace) evictFile(relPosix string) {
	if old, ok := ws.Files[relPosix]; ok {
		ws.markPackageAndDependentsDirty(old.PkgDir)
		delete(ws.Files, relPosix)
		ws.rebuildPackageRegistry()
	}
}

func (ws *Workspace) notifyFileChanged(absPath string, newContent *string) {
	rel, err := filepath.Rel(ws.RootDir, absPath)
	if err != nil {
		return
	}
	relPosix := filepath.ToSlash(rel)
	if !strings.HasSuffix(relPosix, ".go") {
		return
	}
	if newContent == nil {
		data, err := os.ReadFile(absPath)
		if err != nil || !matchesHostBuildConstraints(absPath) {
			ws.evictFile(relPosix)
			return
		}
		s := string(data)
		newContent = &s
	} else if !matchesHostBuildConstraints(absPath) {
		ws.evictFile(relPosix)
		return
	}
	fe := ws.upsertFileEntry(relPosix, absPath, *newContent)
	ws.rebuildPackageRegistry()
	ws.markPackageAndDependentsDirty(fe.PkgDir)
}

func (ws *Workspace) markPackageAndDependentsDirty(relDir string) {
	ps, ok := ws.Packages[relDir]
	if !ok {
		return
	}
	ps.Dirty = true
	targetImport := ps.ImportPath
	for _, other := range ws.Packages {
		if other.RelDir == relDir || other.Dirty {
			continue
		}
		for _, fe := range ws.Files {
			if fe.PkgDir != other.RelDir || fe.AST == nil {
				continue
			}
			for _, imp := range fe.AST.Imports {
				impPath := strings.Trim(imp.Path.Value, `"`)
				if impPath == targetImport {
					ws.markPackageAndDependentsDirty(other.RelDir)
					break
				}
			}
		}
	}
}

// --- Utility helpers ---

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func byteToUTF16Text(s string, byteOff int) int {
	if byteOff <= 0 {
		return 0
	}
	if byteOff > len(s) {
		byteOff = len(s)
	}
	if isASCII(s) {
		return byteOff
	}
	count := 0
	for i := 0; i < byteOff; {
		r, sz := utf8.DecodeRuneInString(s[i:])
		if r >= 0x10000 {
			count += 2
		} else {
			count++
		}
		i += sz
	}
	return count
}

func fullSha(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func shortSha(text string) string {
	return fullSha(text)[:8]
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, "usage: layers-go <rootDir>\n")
		os.Exit(1)
	}
	ws := newWorkspace(os.Args[1])

	reader := bufio.NewReaderSize(os.Stdin, 4*1024*1024)
	writer := bufio.NewWriterSize(os.Stdout, 4*1024*1024)

	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			break
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var req RPCRequest
			if jErr := json.Unmarshal(trimmed, &req); jErr != nil {
				writeResp(writer, RPCResponse{ID: 0, Error: "invalid JSON: " + jErr.Error()})
			} else {
				resp := ws.handleRPC(req)
				writeResp(writer, resp)
			}
		}
		if err == io.EOF {
			break
		}
	}
}

func writeResp(w *bufio.Writer, resp RPCResponse) {
	b, err := json.Marshal(resp)
	if err != nil {
		b, _ = json.Marshal(RPCResponse{ID: resp.ID, Error: err.Error()})
	}
	_, _ = w.Write(b)
	_ = w.WriteByte('\n')
	_ = w.Flush()
}

func (ws *Workspace) handleRPC(req RPCRequest) (resp RPCResponse) {
	defer func() {
		if r := recover(); r != nil {
			resp = RPCResponse{ID: req.ID, Error: fmt.Sprintf("layers-go panic in %s: %v", req.Method, r)}
		}
	}()
	switch req.Method {
	case "project_files":
		files := make([]string, 0, len(ws.Files))
		for _, fe := range ws.Files {
			files = append(files, fe.AbsPath)
		}
		sort.Strings(files)
		return RPCResponse{ID: req.ID, Result: map[string]interface{}{"files": files}}

	case "notify_file_changed":
		var p struct {
			AbsPath    string  `json:"absPath"`
			NewContent *string `json:"newContent"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		ws.notifyFileChanged(p.AbsPath, p.NewContent)
		return RPCResponse{ID: req.ID, Result: map[string]bool{"ok": true}}

	case "reload_config":
		ws.exportWg.Wait()
		ws.exportMu.Lock()
		ws.ExportsLoaded = false
		ws.ExportFiles = make(map[string]string)
		ws.ExportByBase = make(map[string][]string)
		ws.exportMu.Unlock()
		ws.loadModules()
		ws.startExportMapAsync()
		ws.scanAllFiles()
		return RPCResponse{ID: req.ID, Result: map[string]bool{"ok": true}}

	case "extract_all":
		res := ws.extractAll()
		return RPCResponse{ID: req.ID, Result: res}

	case "extract_symbols":
		var p struct {
			RelFiles []string `json:"relFiles"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := ws.extractSymbolsForFiles(p.RelFiles)
		return RPCResponse{ID: req.ID, Result: res}

	case "extract_edges":
		var p struct {
			RelFiles []string `json:"relFiles"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		edges := ws.extractEdgesForFiles(p.RelFiles)
		return RPCResponse{ID: req.ID, Result: map[string]interface{}{"edges": edges}}

	case "enclosing_scope":
		var p struct {
			SymbolID           string   `json:"symbolId"`
			OmitLocalSymbolIDs []string `json:"omitLocalSymbolIds"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		scope := ws.extractEnclosingScope(p.SymbolID, p.OmitLocalSymbolIDs)
		return RPCResponse{ID: req.ID, Result: map[string]string{"scope": scope}}

	case "enclosing_scopes":
		var p struct {
			SymbolIDs          []string `json:"symbolIds"`
			OmitLocalSymbolIDs []string `json:"omitLocalSymbolIds"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		scopes := make(map[string]string, len(p.SymbolIDs))
		for _, id := range p.SymbolIDs {
			if sc := ws.extractEnclosingScope(id, p.OmitLocalSymbolIDs); sc != "" {
				scopes[id] = sc
			}
		}
		return RPCResponse{ID: req.ID, Result: map[string]interface{}{"scopes": scopes}}

	case "find_implementations":
		var p struct {
			SymbolID string `json:"symbolId"`
			Limit    int    `json:"limit"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		impls := ws.findImplementations(p.SymbolID, p.Limit)
		return RPCResponse{ID: req.ID, Result: map[string]interface{}{"ids": impls}}

	case "validate_syntax":
		var p struct {
			AbsPath string `json:"absPath"`
			Content string `json:"content"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := validateGoSyntax(p.AbsPath, p.Content)
		return RPCResponse{ID: req.ID, Result: res}

	case "plan_import":
		var p struct {
			Text      string `json:"text"`
			Statement string `json:"statement"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := planGoImport(p.Text, p.Statement)
		return RPCResponse{ID: req.ID, Result: res}

	case "plan_create":
		var p struct {
			AbsPath      string `json:"absPath"`
			Text         string `json:"text"`
			Position     string `json:"position"`
			AnchorStart  int    `json:"anchorStart"`
			AnchorEnd    int    `json:"anchorEnd"`
			AnchorColumn int    `json:"anchorColumn"`
			HasAnchor    bool   `json:"hasAnchor"`
			Code         string `json:"code"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := planGoCreate(p.AbsPath, p.Text, p.Position, p.HasAnchor, p.AnchorStart, p.AnchorEnd, p.AnchorColumn, p.Code)
		return RPCResponse{ID: req.ID, Result: res}

	case "auto_imports":
		var p struct {
			TouchedAbs []string `json:"touchedAbs"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := ws.computeAutoImports(p.TouchedAbs)
		return RPCResponse{ID: req.ID, Result: res}

	case "diagnostics":
		var p struct {
			AbsFiles []string `json:"absFiles"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := ws.collectDiagnostics(p.AbsFiles)
		return RPCResponse{ID: req.ID, Result: res}

	case "rename":
		var p struct {
			SymbolID string `json:"symbolId"`
			NewName  string `json:"newName"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return RPCResponse{ID: req.ID, Error: err.Error()}
		}
		res := ws.computeRename(p.SymbolID, p.NewName)
		return RPCResponse{ID: req.ID, Result: res}

	default:
		return RPCResponse{ID: req.ID, Error: "unknown method: " + req.Method}
	}
}
