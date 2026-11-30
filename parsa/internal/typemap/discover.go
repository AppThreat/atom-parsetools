package typemap

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

// Env is the subset of the process environment that decides which files astgen
// looks at. It is a value so tests can set it without touching the process.
type Env struct {
	IgnoreDirs                string // ASTGEN_IGNORE_DIRS
	IgnoreFilePattern         string // ASTGEN_IGNORE_FILE_PATTERN
	IncludeTestFiles          bool   // ASTGEN_INCLUDE_TEST_FILES == "true"
	IncludeMinified           bool   // ASTGEN_INCLUDE_MINIFIED == "true"
	IncludeNodeModulesBundles bool   // ASTGEN_INCLUDE_NODE_MODULES_BUNDLES == "true"
}

// EnvFromProcess reads the variables astgen reads.
func EnvFromProcess() Env {
	return Env{
		IgnoreDirs:                os.Getenv("ASTGEN_IGNORE_DIRS"),
		IgnoreFilePattern:         os.Getenv("ASTGEN_IGNORE_FILE_PATTERN"),
		IncludeTestFiles:          os.Getenv("ASTGEN_INCLUDE_TEST_FILES") == "true",
		IncludeMinified:           os.Getenv("ASTGEN_INCLUDE_MINIFIED") == "true",
		IncludeNodeModulesBundles: os.Getenv("ASTGEN_INCLUDE_NODE_MODULES_BUNDLES") == "true",
	}
}

var defaultIgnoreDirs = []string{"venv", "docs", "e2e", "e2e-beta", "examples", "cypress", "jest-cache", "eslint-rules", "codemods", "flow-typed", "i18n"}

const defaultIgnoreFilePattern = `(three|\.d)\.(js|ts|jsx|tsx)$`

var (
	// astgen.js getAllSrcJSAndTSFiles: no "i" flag.
	sourceFilePattern  = regexp.MustCompile(`\.(js|jsx|cjs|mjs|ts|tsx|mts|cts|vue|svelte|astro|html|hbs|gjs|gts|xsjs|xsjslib|ejs)$`)
	bundledNMPattern   = regexp.MustCompile(`node_modules[\\/].*[\\/](?:.*\.)?(bundle|dist|index|min|app)\.(js|cjs|mjs)$`)
	testFilePattern    = regexp.MustCompile(`(?i)(?:\.(?:poku|test|spec|e2e|integration|it)\.(?:js|jsx|cjs|mjs|ts|tsx|mts|cts)$|(?:^|[\\/])__(?:tests|mocks)__[\\/])`)
	minifiedPattern    = regexp.MustCompile(`(?i)[.-]min\.(js|cjs|mjs)$`)
	nodeModulesInPath  = regexp.MustCompile(`node_modules[\\/]`)
	declarationPattern = regexp.MustCompile(`(?i)\.d\.[cm]?ts$`)
)

// Discovery decides the file set the way astgen.js does.
type Discovery struct {
	env         Env
	ignoreDirs  []string
	ignoreFile  *regexp.Regexp
	Diagnostics []string
}

// NewDiscovery compiles the ignore pattern. A pattern Go's RE2 cannot compile
// (JavaScript-only syntax such as a lookahead) falls back to the default with
// a diagnostic.
func NewDiscovery(env Env) *Discovery {
	d := &Discovery{env: env}
	if env.IgnoreDirs != "" {
		d.ignoreDirs = strings.Split(env.IgnoreDirs, ",")
	} else {
		d.ignoreDirs = defaultIgnoreDirs
	}
	pat := defaultIgnoreFilePattern
	if env.IgnoreFilePattern != "" {
		pat = env.IgnoreFilePattern
	}
	re, err := regexp.Compile("(?i)" + pat)
	if err != nil {
		d.Diagnostics = append(d.Diagnostics, "ASTGEN_IGNORE_FILE_PATTERN is not a valid RE2 expression, using the default: "+err.Error())
		re = regexp.MustCompile("(?i)" + defaultIgnoreFilePattern)
	}
	d.ignoreFile = re
	return d
}

// IncludeNodeModulesBundles mirrors shouldIncludeNodeModulesBundles.
func (d *Discovery) includeNMBundles() bool {
	if d.env.IncludeNodeModulesBundles {
		return true
	}
	return d.env.IgnoreDirs != "" && !strings.Contains(strings.ToLower(d.env.IgnoreDirs), "node_modules")
}

// IsExcludedTestFile mirrors isExcludedTestFile.
func (d *Discovery) IsExcludedTestFile(file string) bool {
	return !d.env.IncludeTestFiles && testFilePattern.MatchString(file)
}

// IsExcludedMinifiedFile mirrors isExcludedMinifiedFile.
func (d *Discovery) IsExcludedMinifiedFile(file string) bool {
	return !d.env.IncludeMinified && !nodeModulesInPath.MatchString(file) && minifiedPattern.MatchString(file)
}

// IsLeftOutByDiscovery mirrors isLeftOutByDiscovery for a file under srcRoot.
func (d *Discovery) IsLeftOutByDiscovery(file, srcRoot string) bool {
	rel, err := filepath.Rel(srcRoot, file)
	if err != nil {
		return false
	}
	names := strings.Split(filepath.ToSlash(rel), "/")
	fileName := names[len(names)-1]
	names = names[:len(names)-1]
	for _, n := range names {
		if strings.HasPrefix(n, ".") || strings.EqualFold(n, "node_modules") ||
			containsString(d.ignoreDirs, strings.ToLower(n)) || d.ignoreFile.MatchString(n) {
			return true
		}
	}
	return strings.HasPrefix(fileName, ".") || (d.ignoreFile.MatchString(fileName) && !declarationPattern.MatchString(fileName))
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// SourceFiles returns the sorted list of files astgen would process.
func (d *Discovery) SourceFiles(src string) []string {
	set := map[string]bool{}
	rootReal, err := realPath(src)
	if err != nil {
		d.Diagnostics = append(d.Diagnostics, "cannot resolve directory "+src+": "+err.Error())
		return nil
	}
	d.walk(src, rootReal, true, sourceFilePattern, set)
	if d.includeNMBundles() {
		d.walk(src, rootReal, false, bundledNMPattern, set)
	}
	var out []string
	for f := range set {
		if !d.IsExcludedTestFile(f) && !d.IsExcludedMinifiedFile(f) {
			out = append(out, f)
		}
	}
	sort.Strings(out)
	return out
}

// realPath is the absolute path of p with every link resolved.
func realPath(p string) (string, error) {
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", err
	}
	return filepath.Abs(r)
}

// isPathInside reports whether child is root or lies below it, segment by segment. A root that
// already ends in a separator ("/" or "C:\") gets no second one, and Windows paths compare
// without regard to case.
func isPathInside(child, root string) bool {
	if child == "" || root == "" {
		return false
	}
	if runtime.GOOS == "windows" {
		child, root = strings.ToLower(child), strings.ToLower(root)
	}
	if child == root {
		return true
	}
	prefix := root
	if !strings.HasSuffix(root, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(child, prefix)
}

// pathKey is the key of a real path in the set of walked directories.
func pathKey(p string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(p)
	}
	return p
}

// isIgnoredDirName is the directory rule of the walk: dot directories and node_modules when
// ignoreNM is set, the ignore list, and any name the ignore pattern matches.
func (d *Discovery) isIgnoredDirName(name string, ignoreNM bool) bool {
	lower := strings.ToLower(name)
	return (ignoreNM && strings.HasPrefix(name, ".")) || d.ignoreFile.MatchString(name) ||
		containsString(d.ignoreDirs, lower) || (ignoreNM && lower == "node_modules")
}

// walkState is one walk over the input: the directories already walked, keyed by real path, and
// the directories reached through links, waiting for the plain tree to be done.
type walkState struct {
	rootReal string
	ignoreNM bool
	re       *regexp.Regexp
	out      map[string]bool
	visited  map[string]bool
	linked   []linkedDir
}

type linkedDir struct {
	path, real, parentReal string
}

// walk is getAllFiles of @appthreat/atom-common, with the same rules so that both list the same
// files under the same names. A link is followed only when it resolves under rootReal and no
// directory segment of its target, relative to rootReal, is one the walk ignores. Each directory
// is walked once, keyed by its real path: the plain tree first, entries in byte order of their
// names (the order os.ReadDir returns), then the directories reached through links, in the order
// the links were found. A directory reachable without a link is therefore always listed under
// its plain path, and link cycles and repeated links to one directory add no work. Only regular
// files are listed.
func (d *Discovery) walk(src, rootReal string, ignoreNM bool, re *regexp.Regexp, out map[string]bool) {
	st := &walkState{rootReal: rootReal, ignoreNM: ignoreNM, re: re, out: out, visited: map[string]bool{pathKey(rootReal): true}}
	d.walkDir(src, rootReal, st)
	// The queue grows while it is drained: a linked directory can hold links of its own.
	for i := 0; i < len(st.linked); i++ {
		l := st.linked[i]
		if st.visited[pathKey(l.real)] {
			if isPathInside(l.parentReal, l.real) {
				d.Diagnostics = append(d.Diagnostics, "symlink loop skipped: "+l.path+" -> "+l.real)
			}
			continue
		}
		st.visited[pathKey(l.real)] = true
		d.walkDir(l.path, l.real, st)
	}
}

func (d *Discovery) walkDir(dir, dirReal string, st *walkState) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		d.Diagnostics = append(d.Diagnostics, "cannot read directory "+dir+": "+err.Error())
		return
	}
	for _, e := range entries {
		name := e.Name()
		if (st.ignoreNM && strings.HasPrefix(name, ".")) || d.ignoreFile.MatchString(name) {
			continue
		}
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil {
			d.Diagnostics = append(d.Diagnostics, "cannot stat "+path+": "+err.Error())
			continue
		}
		// A symlink is judged by where it resolves as well as by its name. One that resolves
		// nowhere is skipped, as is one that leaves the input or leads into an ignored directory.
		linkReal := ""
		if info.Mode()&os.ModeSymlink != 0 {
			linkReal, err = realPath(path)
			if err != nil {
				d.Diagnostics = append(d.Diagnostics, "cannot resolve "+path+": "+err.Error())
				continue
			}
			if !isPathInside(linkReal, st.rootReal) {
				continue
			}
			info, err = os.Stat(linkReal) // the kind of the resolved target decides
			if err != nil {
				d.Diagnostics = append(d.Diagnostics, "cannot stat "+path+": "+err.Error())
				continue
			}
			rel, err := filepath.Rel(st.rootReal, linkReal)
			if err != nil {
				continue
			}
			var segments []string
			for _, s := range strings.Split(rel, string(filepath.Separator)) {
				if s != "" && s != "." {
					segments = append(segments, s)
				}
			}
			if !info.IsDir() && len(segments) > 0 {
				segments = segments[:len(segments)-1]
			}
			ignored := false
			for _, s := range segments {
				if d.isIgnoredDirName(s, st.ignoreNM) {
					ignored = true
					break
				}
			}
			if ignored {
				continue
			}
		}
		if info.IsDir() {
			if d.isIgnoredDirName(name, st.ignoreNM) {
				continue
			}
			if linkReal != "" {
				st.linked = append(st.linked, linkedDir{path: path, real: linkReal, parentReal: dirReal})
				continue
			}
			// A plain directory carries the real path of its parent forward, so no extra lookup
			// is needed.
			childReal := filepath.Join(dirReal, name)
			if st.visited[pathKey(childReal)] {
				continue
			}
			st.visited[pathKey(childReal)] = true
			d.walkDir(path, childReal, st)
			continue
		}
		if info.Mode().IsRegular() && st.re.MatchString(path) {
			st.out[path] = true
		}
	}
}

// IsRealFileUnder reports whether file is a regular file whose real path lies under srcReal, the
// real path of the source root. A configuration can list a file under the source root that is a
// link to another tree; such a file is not the project's and is not part of the output.
func IsRealFileUnder(file, srcReal string) bool {
	if srcReal == "" {
		return false
	}
	r, err := realPath(file)
	if err != nil || !isPathInside(r, srcReal) {
		return false
	}
	info, err := os.Stat(r)
	return err == nil && info.Mode().IsRegular()
}

// RealRoot is the real path of src, or "" when it cannot be resolved.
func RealRoot(src string) string {
	r, err := realPath(src)
	if err != nil {
		return ""
	}
	return r
}
