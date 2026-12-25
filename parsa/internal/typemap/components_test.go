package typemap

import (
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

const cacheTS = `export class Cache {
  set(key: string, value: string): void {}
}
export function makeCache(): Cache {
  return new Cache();
}
`

// component is a Vue component whose script is body.
func component(body string) string {
	return "<template><p/></template>\n<script setup lang=\"ts\">\n" + body + "</script>\n"
}

// fakePackage is an installed package with the given declarations.
func fakePackage(files map[string]string, name, dts string) {
	files["node_modules/"+name+"/package.json"] = `{"name":"` + name + `","version":"1.0.0","types":"index.d.ts"}`
	files["node_modules/"+name+"/index.d.ts"] = dts
}

func wantType(t *testing.T, maps map[string]map[int]string, files map[string]string, file, marker, want string) {
	t.Helper()
	if got := typeAt(maps[file], files[file], marker); got != want {
		t.Errorf("%s at %q = %q, want %q", file, marker, got, want)
	}
}

func TestComponentImportsAreResolvedFromItsPlace(t *testing.T) {
	files := map[string]string{
		"tsconfig.json":    `{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","paths":{"@/*":["./src/*"]}},"include":["src"]}`,
		"src/cache.ts":     cacheTS,
		"src/App.vue":      component("import { makeCache } from './cache';\nconst cache = makeCache();\n"),
		"src/Alias.vue":    component("import { makeCache } from '@/cache';\nconst cache = makeCache();\n"),
		"src/Pkg.vue":      component("import { useRouter } from 'vue-router';\nconst router = useRouter();\n"),
		"src/Plain.svelte": "<script lang=\"ts\">\nimport { makeCache } from './cache';\nconst cache = makeCache();\n</script>\n",
	}
	fakePackage(files, "vue-router", "export interface Router { push(to: string): void }\nexport declare function useRouter(): Router;\n")
	maps, rep := runProject(t, files, 2, Env{}, Budget{})
	for _, f := range []string{"src/App.vue", "src/Alias.vue", "src/Plain.svelte"} {
		if got := typeAt(maps[f], files[f], "cache = makeCache"); !strings.HasSuffix(got, ".Cache") && got != "Cache" {
			t.Errorf("%s: cache = %q, want the project's Cache", f, got)
		}
	}
	if got := typeAt(maps["src/Pkg.vue"], files["src/Pkg.vue"], "router = useRouter"); !strings.HasSuffix(got, "Router") {
		t.Errorf("router = %q, want the package's Router", got)
	}
	if len(rep.Diagnostics) != 0 {
		t.Errorf("diagnostics: %+v", rep.Diagnostics)
	}
}

// Without the package the import stays unresolved and nothing names a type for it.
func TestComponentWithoutNodeModulesNamesNoPackageType(t *testing.T) {
	files := map[string]string{
		"src/Pkg.vue": component("import { useRouter } from 'vue-router';\nimport { ref } from 'vue';\nconst router = useRouter();\nconst count = ref(1);\n"),
	}
	maps, _ := runProject(t, files, 1, Env{}, Budget{})
	wantType(t, maps, files, "src/Pkg.vue", "router = useRouter", "")
	// the shim stands in for the vue package
	wantType(t, maps, files, "src/Pkg.vue", "count = ref", "{ value: number; }")
}

// The shim's module declarations would win over an installed package.
func TestInstalledFrameworkPackagesWinOverTheShims(t *testing.T) {
	files := map[string]string{
		"src/App.vue": component("import { ref } from 'vue';\nconst count = ref(1);\nconst props = defineProps<{ a: number }>();\n"),
		"src/App.svelte": "<script lang=\"ts\">\nimport { writable } from 'svelte/store';\nconst store = writable(1);\n" +
			"const n = $state(1);\n</script>\n",
	}
	fakePackage(files, "vue", "export interface RealRef<T> { real: T }\nexport declare function ref<T>(v: T): RealRef<T>;\n")
	files["node_modules/svelte/package.json"] = `{"name":"svelte","version":"5.0.0","exports":{"./store":{"types":"./store.d.ts"}}}`
	files["node_modules/svelte/store.d.ts"] = "export interface RealStore<T> { real: T }\nexport declare function writable<T>(v: T): RealStore<T>;\n"
	maps, _ := runProject(t, files, 2, Env{}, Budget{})
	for f, want := range map[string][2]string{"src/App.vue": {"count = ref", "RealRef<number>"}, "src/App.svelte": {"store = writable", "RealStore<number>"}} {
		if got := typeAt(maps[f], files[f], want[0]); !strings.HasSuffix(got, want[1]) {
			t.Errorf("%s: %q, want %s", f, got, want[1])
		}
	}
	// the global macros are there with the package installed
	wantType(t, maps, files, "src/App.vue", "props = defineProps", "{ a: number; }")
	wantType(t, maps, files, "src/App.svelte", "n = $state", "number")
}

// Scripts without an import or export are still modules: their declarations do not meet.
func TestComponentsDoNotShareAScope(t *testing.T) {
	files := map[string]string{
		"src/A.vue": component("const value = 1;\n"),
		"src/B.vue": "<script>const value = 'b';</script>\n",
		"src/C.vue": component("const copy = value;\n"),
	}
	maps, rep := runProject(t, files, 2, Env{}, Budget{})
	wantType(t, maps, files, "src/A.vue", "value = 1", "number")
	wantType(t, maps, files, "src/B.vue", "value = 'b'", "string")
	wantType(t, maps, files, "src/C.vue", "copy = value", "")
	if len(rep.Diagnostics) != 0 {
		t.Errorf("diagnostics: %+v", rep.Diagnostics)
	}
}

func TestComponentsImportingEachOther(t *testing.T) {
	files := map[string]string{
		"src/cache.ts": cacheTS,
		"src/A.vue": "<script lang=\"ts\">\nimport B from './B.vue';\nimport { makeCache } from './cache';\n" +
			"export const a = makeCache();\nexport default { components: { B } };\n</script>\n",
		"src/B.vue": "<script lang=\"ts\">\nimport { a } from './A.vue';\nexport const b = a;\nexport default { name: 'B' };\n</script>\n",
	}
	maps, rep := runProject(t, files, 2, Env{}, Budget{})
	if got := typeAt(maps["src/B.vue"], files["src/B.vue"], "b = a"); !strings.HasSuffix(got, "Cache") {
		t.Errorf("b = %q, want Cache through the other component", got)
	}
	if len(rep.Diagnostics) != 0 {
		t.Errorf("diagnostics: %+v", rep.Diagnostics)
	}
}

// A file that already has the virtual source's name is the project's, and the component is typed alone.
func TestRealVueTSOnDiskWins(t *testing.T) {
	files := map[string]string{
		"src/cache.ts":   cacheTS,
		"src/App.vue":    component("import { makeCache } from './cache';\nconst cache = makeCache();\nconst n = 1;\n"),
		"src/App.vue.ts": "export const fromDisk = 1;\n",
		"src/Other.vue":  component("import { fromDisk } from './App.vue';\nconst d = fromDisk;\n"),
	}
	maps, _ := runProject(t, files, 1, Env{}, Budget{})
	wantType(t, maps, files, "src/App.vue", "n = 1", "number")
	wantType(t, maps, files, "src/App.vue", "cache = makeCache", "")
	wantType(t, maps, files, "src/Other.vue", "d = fromDisk", "number")
}

// The component program adds nothing to the maps of the project's own files.
func TestComponentsLeaveProjectMapsAlone(t *testing.T) {
	files := map[string]string{
		"src/cache.ts": cacheTS,
		"src/use.ts":   "import App from './App.vue';\nexport const app = App;\n",
		"src/env.d.ts": "declare module '*.vue' { const c: { shim: true }; export default c; }\ndeclare const APP_NAME: string;\n",
	}
	files["tsconfig.json"] = `{"include":["src"]}`
	without, _ := runProject(t, files, 2, Env{}, Budget{})
	files["src/App.vue"] = component("import { makeCache } from './cache';\nconst cache = makeCache();\nconst title = APP_NAME;\n")
	with, _ := runProject(t, files, 2, Env{}, Budget{})
	for _, f := range []string{"src/cache.ts", "src/use.ts"} {
		if !reflect.DeepEqual(without[f], with[f]) {
			t.Errorf("%s changed: %v -> %v", f, without[f], with[f])
		}
	}
	// the project's global declarations are visible to the component
	wantType(t, with, files, "src/App.vue", "title = APP_NAME", "string")
}

// A component of a nested project is typed with that project's paths.
func TestComponentUsesTheOwningProject(t *testing.T) {
	files := map[string]string{
		"web/tsconfig.json": `{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","paths":{"@/*":["./src/*"]}},"include":["src"]}`,
		"web/src/cache.ts":  cacheTS,
		"web/src/App.vue":   component("import { makeCache } from '@/cache';\nconst cache = makeCache();\n"),
		"server.ts":         "export const port = 1;\n",
	}
	maps, _ := runProject(t, files, 2, Env{}, Budget{})
	if got := typeAt(maps["web/src/App.vue"], files["web/src/App.vue"], "cache = makeCache"); !strings.HasSuffix(got, "Cache") {
		t.Errorf("cache = %q", got)
	}
}

// The virtual sources and shims exist in memory only.
func TestNothingIsWrittenIntoTheProject(t *testing.T) {
	dir := t.TempDir()
	for name, body := range map[string]string{"package.json": "{}", "App.vue": component("const n = 1;\n")} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	runDir(t, dir, 1, Env{}, Budget{})
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 {
		t.Fatalf("the project directory changed: %v", entries)
	}
}

// The maps do not depend on the number of workers.
func TestComponentMapsAreTheSameAtAnyWorkerCount(t *testing.T) {
	files := map[string]string{"src/cache.ts": cacheTS}
	for _, n := range []string{"A", "B", "C", "D", "E", "F", "G", "H", "I", "J"} {
		files["src/"+n+".vue"] = component("import { makeCache } from './cache';\nconst cache = makeCache();\nconst list = [cache];\n")
	}
	one, _ := runProject(t, files, 1, Env{}, Budget{})
	eight, _ := runProject(t, files, 8, Env{}, Budget{})
	if !reflect.DeepEqual(one, eight) {
		t.Errorf("maps differ: %v / %v", one, eight)
	}
}

// A component that runs over its budget does not cost the others their types.
func TestOneOverBudgetComponentLeavesTheOthersTyped(t *testing.T) {
	var heavy strings.Builder
	heavy.WriteString("const n = 1;\n")
	for i := 0; i < 2000; i++ {
		heavy.WriteString("const v" + strconv.Itoa(i) + " = [n, [n, { a: [n] }]].map(v => ({ v }));\n")
	}
	files := map[string]string{"src/Heavy.vue": component(heavy.String()), "src/Light.vue": component("const s = 'a';\n")}
	maps, rep := runProject(t, files, 1, Env{}, Budget{FileWork: 20_000})
	wantType(t, maps, files, "src/Light.vue", "s = 'a'", "string")
	if reasons(rep)["src/Heavy.vue"] != ReasonWork {
		t.Errorf("diagnostics: %+v", rep.Diagnostics)
	}
}

// The module marker moves no offset and does not join the script's first statement.
func TestAsModuleKeepsOffsets(t *testing.T) {
	for _, code := range []string{
		"<script>\nconst a = 1;\n</script>",
		"<script setup lang=\"ts\">const a = 1;</script>",
		"<script>const a = 1;</script>",
		"<template>\r\n  <p/>\r\n</template>\r\n<script>\r\nconst a = 1;\r\n</script>\r\n",
	} {
		virtual, _ := VirtualSource(code)
		got := asModule(virtual, code)
		if !strings.Contains(got, moduleMarker) {
			t.Errorf("%q: no marker in %q", code, got)
		}
		if strings.Index(got, "const a") != strings.Index(virtual, "const a") || len(got) < len(virtual) {
			t.Errorf("%q: the script moved in %q", code, got)
		}
	}
}

func TestShimsWithoutDropsOnlyTheInstalledPackages(t *testing.T) {
	got := shimsWithout(svelteShims, map[string]bool{"svelte": true})
	if strings.Contains(got, "declare module") || !strings.Contains(got, "$state") {
		t.Errorf("svelte: %s", got)
	}
	if got := shimsWithout(vueShims, map[string]bool{"svelte": true}); got != vueShims {
		t.Errorf("vue shims changed: %s", got)
	}
}
