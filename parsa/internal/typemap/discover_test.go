package typemap

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func touch(t *testing.T, root string, rels ...string) {
	t.Helper()
	for _, r := range rels {
		p := filepath.Join(root, filepath.FromSlash(r))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func rels(root string, files []string) []string {
	var out []string
	for _, f := range files {
		r, _ := filepath.Rel(root, f)
		out = append(out, filepath.ToSlash(r))
	}
	return out
}

func TestDiscoveryRules(t *testing.T) {
	root := t.TempDir()
	touch(t, root,
		"a.ts", "b.js", "c.tsx", "d.d.ts", "three.js", "e.test.ts", "f.spec.js", "lib/x.min.js", "lib/y-min.js",
		"__tests__/z.ts", "docs/g.ts", "i18n/h.ts", "node_modules/m/index.js", ".hidden/i.ts", ".dot.ts",
		"src/ok.mts", "src/page.vue", "src/page.svelte", "src/readme.md", "Upper/J.TS")
	got := rels(root, NewDiscovery(Env{}).SourceFiles(root))
	want := []string{"a.ts", "b.js", "c.tsx", "src/ok.mts", "src/page.svelte", "src/page.vue"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got  %v\nwant %v", got, want)
	}
}

func TestDiscoveryEnvSwitches(t *testing.T) {
	root := t.TempDir()
	touch(t, root, "a.ts", "a.test.ts", "lib/x.min.js", "docs/g.ts", "node_modules/m/dist/app.js", "node_modules/m/lib/other.js")
	got := rels(root, NewDiscovery(Env{IncludeTestFiles: true, IncludeMinified: true}).SourceFiles(root))
	if strings.Join(got, ",") != "a.test.ts,a.ts,lib/x.min.js" {
		t.Fatalf("include switches: %v", got)
	}
	// A non-empty ASTGEN_IGNORE_DIRS without node_modules turns node_modules bundles on and
	// replaces the default list (so docs is no longer ignored).
	got = rels(root, NewDiscovery(Env{IgnoreDirs: "build"}).SourceFiles(root))
	if strings.Join(got, ",") != "a.ts,docs/g.ts,node_modules/m/dist/app.js" {
		t.Fatalf("ignore dirs: %v", got)
	}
}

func TestDiscoverySymlinkLoopEndsWithDiagnostic(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}
	root := t.TempDir()
	touch(t, root, "a/one.ts")
	if err := os.Symlink(root, filepath.Join(root, "a", "loop")); err != nil {
		t.Skip("cannot create symlink: " + err.Error())
	}
	d := NewDiscovery(Env{})
	got := rels(root, d.SourceFiles(root))
	if strings.Join(got, ",") != "a/one.ts" {
		t.Fatalf("files: %v", got)
	}
	if len(d.Diagnostics) == 0 || !strings.Contains(d.Diagnostics[0], "symlink loop") {
		t.Fatalf("want a symlink loop diagnostic, got %v", d.Diagnostics)
	}
}

// Discovery follows the rule of getAllFiles in astgen: a link counts only when
// it resolves back under the input, a link into another tree contributes
// nothing, a loop back into the walked directories ends the descent, and a
// dangling link is skipped without ending discovery.
func TestDiscoveryLinksStayInTheInput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}
	root := t.TempDir()
	touch(t, root,
		"input/app.ts", "input/lib/inner.ts",
		"outside/outside_module.ts", "outside/deeper/also_outside.ts")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Skip("cannot create symlink: " + err.Error())
		}
	}
	must(os.Symlink("../outside", filepath.Join(root, "input", "shared")))
	must(os.Symlink("../outside/outside_module.ts", filepath.Join(root, "input", "helper.ts")))
	must(os.Symlink("lib", filepath.Join(root, "input", "alias")))
	must(os.Symlink(".", filepath.Join(root, "input", "loop")))
	must(os.Symlink("nowhere.ts", filepath.Join(root, "input", "dangling.ts")))
	got := rels(root, NewDiscovery(Env{}).SourceFiles(filepath.Join(root, "input")))
	// The in-tree link leads to a directory the plain walk lists already, so
	// its files are listed once, under the plain path; the loop and the
	// dangling link add nothing.
	want := []string{"input/app.ts", "input/lib/inner.ts"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got  %v\nwant %v", got, want)
	}
}

func TestLeftOutByDiscovery(t *testing.T) {
	d := NewDiscovery(Env{})
	root := filepath.FromSlash("/p")
	cases := map[string]bool{
		"/p/src/a.ts": false, "/p/docs/a.ts": true, "/p/.x/a.ts": true, "/p/src/three.js": true,
		"/p/src/types.d.ts": false, "/p/node_modules/q/a.ts": true, "/p/src/.a.ts": true,
	}
	for f, want := range cases {
		if got := d.IsLeftOutByDiscovery(filepath.FromSlash(f), root); got != want {
			t.Errorf("%s: got %v want %v", f, got, want)
		}
	}
}

func mustSymlink(t *testing.T, target, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skip("cannot create symlink: " + err.Error())
	}
}

// Two links per level to the next level would double the work at every level if each spelling
// were walked; each real directory is walked once.
func TestDiscoveryWalksEachDirectoryOnce(t *testing.T) {
	root := t.TempDir()
	const depth = 24
	for i := 0; i <= depth; i++ {
		if err := os.MkdirAll(filepath.Join(root, "d"+strconv.Itoa(i)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < depth; i++ {
		next := "../d" + strconv.Itoa(i+1)
		mustSymlink(t, next, filepath.Join(root, "d"+strconv.Itoa(i), "a"))
		mustSymlink(t, next, filepath.Join(root, "d"+strconv.Itoa(i), "b"))
	}
	touch(t, root, "d"+strconv.Itoa(depth)+"/f.ts")
	got := rels(root, NewDiscovery(Env{}).SourceFiles(root))
	if strings.Join(got, ",") != "d24/f.ts" {
		t.Fatalf("files: %v", got)
	}
}

// The ignore rules apply to where a link leads, not only to its name.
func TestDiscoveryLinksIntoIgnoredDirectories(t *testing.T) {
	root := t.TempDir()
	touch(t, root, "src/a.ts", "node_modules/pkg/index.ts", ".git/hooks/hook.ts", "docs/guide.ts")
	mustSymlink(t, "node_modules", filepath.Join(root, "vendorjs"))
	mustSymlink(t, ".git", filepath.Join(root, "gitview"))
	mustSymlink(t, "docs", filepath.Join(root, "manual"))
	mustSymlink(t, "node_modules/pkg/index.ts", filepath.Join(root, "entry.ts"))
	got := rels(root, NewDiscovery(Env{}).SourceFiles(root))
	if strings.Join(got, ",") != "src/a.ts" {
		t.Fatalf("files: %v", got)
	}
}

func TestIsPathInsideIsSegmentAware(t *testing.T) {
	sep := string(filepath.Separator)
	cases := []struct {
		child, root string
		want        bool
	}{
		{sep + "a" + sep + "bc", sep + "a" + sep + "b", false},
		{sep + "a" + sep + "b" + sep + "c", sep + "a" + sep + "b", true},
		{sep + "a" + sep + "b", sep + "a" + sep + "b", true},
		{sep + "etc" + sep + "passwd", sep, true},
	}
	for _, c := range cases {
		if got := isPathInside(c.child, c.root); got != c.want {
			t.Errorf("isPathInside(%q, %q) = %v, want %v", c.child, c.root, got, c.want)
		}
	}
}
