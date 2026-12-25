package typemap

// The components of a run (.vue and .svelte) are typed by a program of their own, one for the
// components of a project. Each script is a virtual source at <file>.ts, held in memory, so its
// imports resolve from the component's directory with the project's options. The project's program
// does not see the virtual sources, so the maps of its own files do not depend on them.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/microsoft/TypeScript/tsc/shim/core"
	"github.com/microsoft/TypeScript/tsc/shim/tspath"
	"github.com/microsoft/TypeScript/tsc/shim/vfs"
)

// componentSource is one component: its file and the virtual source the program reads for it.
type componentSource struct {
	file    string // the component, absolute
	virtual string // <file>.ts, slash separated
	source  string
}

// componentProgram is what a program that types components reads besides the project: the virtual
// sources it can resolve, and the roots it is built from (some of those sources and the shims).
type componentProgram struct {
	files map[tspath.RootedFilePath]string
	roots []string
}

func isComponentFile(f string) bool {
	return strings.HasSuffix(f, ".vue") || strings.HasSuffix(f, ".svelte")
}

// loadComponents reads the virtual source of every component that has script content. A component
// that cannot be read, or whose <file>.ts name is taken on disk (the project's own file wins, and
// TypeScript would resolve it first), is left out and typed alone.
func loadComponents(files []string) map[string]componentSource {
	out := map[string]componentSource{}
	for _, f := range files {
		if hasRealModule(f) {
			continue
		}
		data, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		source, has := VirtualSource(string(data))
		if !has {
			continue
		}
		out[f] = componentSource{file: f, virtual: filepath.ToSlash(f) + ".ts", source: asModule(source, string(data))}
	}
	return out
}

func hasRealModule(file string) bool {
	for _, ext := range []string{".ts", ".tsx", ".d.ts"} {
		if _, err := os.Lstat(file + ext); err == nil {
			return true
		}
	}
	return false
}

const moduleMarker = "export{}"

// asModule makes a virtual source a module, so that the declarations of one component do not meet
// those of another in the global scope. The marker goes into blank text ahead of the first script,
// which moves no offset; a source without such room gets it after its last character.
func asModule(virtual, code string) string {
	limit := len(virtual)
	if m := scriptTagRe.FindStringSubmatchIndex(code); m != nil {
		// the virtual source and the file agree in line breaks, so the script starts on the same line
		at := 0
		for line := strings.Count(code[:m[2]], "\n"); line > 0; line-- {
			at += strings.IndexByte(virtual[at:], '\n') + 1
		}
		limit = len(virtual) - len(strings.TrimLeft(virtual[at:], " \r\n"))
	}
	for from := 0; ; {
		i := strings.Index(virtual[from:limit], strings.Repeat(" ", len(moduleMarker)))
		if i < 0 {
			return virtual + "\n;" + moduleMarker
		}
		i += from
		end := i + len(moduleMarker)
		switch {
		case end == len(virtual) || virtual[end] == '\r' || virtual[end] == '\n':
			return virtual[:i] + moduleMarker + virtual[end:]
		case virtual[end] == ' ': // the statement needs its semicolon on a line that goes on
			return virtual[:i] + moduleMarker + ";" + virtual[end+1:]
		}
		from = end
	}
}

var shimModuleRe = regexp.MustCompile(`(?ms)^declare module "([^"/]+)[^"]*" \{.*?^\}\n`)

// shimsWithout is shim without the module declarations of the packages in installed. An ambient
// module declaration wins over an installed package, so it only stands in for a missing one.
func shimsWithout(shim string, installed map[string]bool) string {
	return shimModuleRe.ReplaceAllStringFunc(shim, func(block string) string {
		if installed[shimModuleRe.FindStringSubmatch(block)[1]] {
			return ""
		}
		return block
	})
}

// isInstalled reports whether TypeScript's node_modules walk from dir finds the package.
func isInstalled(dir, name string) bool {
	for {
		for _, p := range []string{filepath.Join(dir, "node_modules", name), filepath.Join(dir, "node_modules", "@types", name)} {
			if _, err := os.Stat(filepath.Join(p, "package.json")); err == nil {
				return true
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return false
		}
		dir = parent
	}
}

// componentSet is the components one program types.
type componentSet struct {
	installed map[string]bool
	files     []string
}

// componentSets splits the components of a project by the framework packages they can resolve,
// which decides the shim declarations their program has. A project has one set unless its
// directories see different node_modules. The order follows the sorted input.
func componentSets(files []string) []componentSet {
	var sets []componentSet
	index := map[[2]bool]int{}
	seen := map[string][2]bool{}
	for _, f := range files {
		dir := filepath.Dir(f)
		key, ok := seen[dir]
		if !ok {
			key = [2]bool{isInstalled(dir, "vue"), isInstalled(dir, "svelte")}
			seen[dir] = key
		}
		i, ok := index[key]
		if !ok {
			i = len(sets)
			index[key] = i
			sets = append(sets, componentSet{installed: map[string]bool{"vue": key[0], "svelte": key[1]}})
		}
		sets[i].files = append(sets[i].files, f)
	}
	return sets
}

// program builds the description of the program for set. all holds every component of the run, so
// that a component of another project resolves too.
func (set componentSet) program(src string, all map[string]componentSource) *componentProgram {
	p := &componentProgram{files: map[tspath.RootedFilePath]string{}}
	for _, c := range all {
		p.files[rootedFile(c.virtual)] = c.source
	}
	shims := map[string]string{}
	for _, f := range set.files {
		p.roots = append(p.roots, all[f].virtual)
		if strings.HasSuffix(f, ".svelte") {
			shims["svelte-shims.d.ts"] = svelteShims
		} else {
			shims["vue-shims.d.ts"] = vueShims
		}
	}
	for name, shim := range shims {
		path := filepath.ToSlash(filepath.Join(src, ".atom-parsetools."+name))
		p.files[rootedFile(path)] = shimsWithout(shim, set.installed)
		p.roots = append(p.roots, path)
	}
	sort.Strings(p.roots)
	return p
}

// componentOptions are the settings for a component whose project leaves them unset: a component is
// only ever built by a bundler, so astgen's NodeNext detection does not apply to it.
func componentOptions(o *core.CompilerOptions) {
	if o.ModuleResolution == core.ModuleResolutionKindNode10 {
		o.Module = core.ModuleKindESNext
		o.ModuleResolution = core.ModuleResolutionKindBundler
	}
}

// overlayFS serves files held in memory on top of a file system.
type overlayFS struct {
	vfs.FS
	files map[tspath.RootedFilePath]string
}

func (o overlayFS) FileExists(path tspath.RootedFilePath) bool {
	_, ok := o.files[path]
	return ok || o.FS.FileExists(path)
}

func (o overlayFS) ReadFile(path tspath.RootedFilePath) (string, bool) {
	if s, ok := o.files[path]; ok {
		return s, true
	}
	return o.FS.ReadFile(path)
}

func (o overlayFS) Realpath(path tspath.RootedPath) tspath.RootedPath {
	if _, ok := o.files[tspath.RootedFilePath(path)]; ok {
		return path
	}
	return o.FS.Realpath(path)
}
