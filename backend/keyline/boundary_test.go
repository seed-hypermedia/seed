package keyline_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// modulePath returns this module's path from go.mod at the repository root.
func modulePath(t *testing.T) string {
	t.Helper()
	gomod, err := os.ReadFile(filepath.Join("..", "..", "go.mod"))
	require.NoError(t, err)

	for line := range strings.Lines(string(gomod)) {
		if mod, ok := strings.CutPrefix(strings.TrimSpace(line), "module "); ok {
			return strings.TrimSpace(mod)
		}
	}

	t.Fatal("go.mod has no module directive")
	return ""
}

// goFiles lists the .go files in dir (non-recursive).
func goFiles(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)

	var out []string

	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".go") {
			out = append(out, filepath.Join(dir, e.Name()))
		}
	}

	return out
}

func importsOf(t *testing.T, file string) (imports []string, hasExample bool) {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, nil, parser.SkipObjectResolution)
	require.NoError(t, err)

	for _, decl := range f.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && strings.HasPrefix(fn.Name.Name, "Example") {
			hasExample = true
		}
	}

	for _, imp := range f.Imports {
		p, err := strconv.Unquote(imp.Path.Value)
		require.NoError(t, err)
		imports = append(imports, p)
	}

	return imports, hasExample
}

// TestBoundary checks that backend/keyline is a leaf: nothing inside it may
// import a package of this module that lives outside backend/keyline.
func TestBoundary(t *testing.T) {
	module := modulePath(t)
	prefix := module + "/backend/keyline"
	core := "."

	var violations []string

	err := filepath.WalkDir(core, func(path string, d os.DirEntry, err error) error {
		require.NoError(t, err)

		if d.IsDir() || !strings.HasSuffix(path, ".go") {
			return nil
		}

		imports, _ := importsOf(t, path)

		for _, imp := range imports {
			if strings.HasPrefix(imp, module+"/") && !strings.HasPrefix(imp, prefix) {
				violations = append(violations, path+" imports "+imp)
			}
		}

		return nil
	})
	require.NoError(t, err)
	require.Empty(t, violations, "backend/keyline must not import packages outside its boundary")
}

// TestNoStoreInCoreTests checks that _test.go files of the core keyline package
// do not import a concrete store. Runnable Example* files are exempt: usage
// examples legitimately demonstrate the reference store.
func TestNoStoreInCoreTests(t *testing.T) {
	module := modulePath(t)
	stores := []string{
		module + "/backend/keyline/keylinemem",
		module + "/backend/keyline/keylinetest",
		module + "/backend/blob/keylinesqlite",
	}

	var violations []string

	for _, file := range goFiles(t, ".") {
		if !strings.HasSuffix(file, "_test.go") {
			continue
		}

		imports, hasExample := importsOf(t, file)

		if hasExample {
			continue
		}

		for _, imp := range imports {
			for _, store := range stores {
				if imp == store {
					violations = append(violations, file+" imports "+imp)
				}
			}
		}
	}

	require.Empty(t, violations, "core keyline tests must be store-free; put store-dependent tests in keylinetest")
}
