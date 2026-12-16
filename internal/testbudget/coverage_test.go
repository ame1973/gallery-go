package testbudget

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

func TestKnownLargeFixturesAreGuardedBeforeSetup(t *testing.T) {
	extra := map[string]bool{
		"TestCompiledTagBatchSIGKILLReopensWithoutRepeatingCommittedTargets":   false,
		"TestCompiledCoverBatchSIGKILLReopensWithoutRepeatingCommittedTargets": false,
		"TestMediaMaintenanceAllowsConcurrentSQLiteWriter":                     false,
		"TestPinnedUnicodeCategoriesAgainstUnicode15":                          false,
		"TestNormalizeEveryScalarMatchesPinnedUnicode15Digest":                 false,
		"TestSourceTitleNormalizationExpansionBound":                           false,
		"TestUnicodeReferenceConformanceAndDigest":                             false,
		"TestNewerRuntimeChecksPinnedProfileLarge":                             false,
		"TestBulkScopeRevocationLarge":                                         false,
		"TestDeleteFavoriteCollectionDeepHierarchyLarge":                       false,
	}
	root := filepath.Join("..", "..")
	checked := 0
	for _, directory := range []string{"cmd/gallerygo", "internal", "tests/integration", "tests/searchconformance"} {
		err := filepath.WalkDir(filepath.Join(root, directory), func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), "_test.go") {
				return nil
			}
			file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
			if err != nil {
				return err
			}
			for _, declaration := range file.Decls {
				function, ok := declaration.(*ast.FuncDecl)
				if !ok || function.Body == nil {
					continue
				}
				name := function.Name.Name
				_, listed := extra[name]
				if !listed && !(strings.HasPrefix(name, "Test") && (strings.Contains(name, "5K") || strings.Contains(name, "100K"))) {
					continue
				}
				if listed {
					extra[name] = true
				}
				checked++
				if len(function.Body.List) == 0 || !startsWithLargeGuard(function.Body.List[0]) {
					t.Errorf("%s in %s does not require the large-test opt-in before setup", name, path)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for name, found := range extra {
		if !found {
			t.Errorf("known large fixture %s was not found", name)
		}
	}
	if checked < len(extra) {
		t.Fatal("large-fixture guard coverage is incomplete")
	}
}

func startsWithLargeGuard(statement ast.Stmt) bool {
	expression, ok := statement.(*ast.ExprStmt)
	if !ok {
		return false
	}
	call, ok := expression.X.(*ast.CallExpr)
	if !ok || len(call.Args) != 1 {
		return false
	}
	selector, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || selector.Sel.Name != "RequireLarge" {
		return false
	}
	pkg, ok := selector.X.(*ast.Ident)
	if !ok || pkg.Name != "testbudget" {
		return false
	}
	arg, ok := call.Args[0].(*ast.Ident)
	return ok && arg.Name == "t"
}
