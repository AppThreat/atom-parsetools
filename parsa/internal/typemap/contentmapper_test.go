package typemap

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/microsoft/TypeScript/tsc/shim/bundled"
	"github.com/microsoft/TypeScript/tsc/shim/tsoptions"
	"github.com/microsoft/TypeScript/tsc/shim/vfs/cachedvfs"
	"github.com/microsoft/TypeScript/tsc/shim/vfs/osvfs"
)

// TestContentMapperHelperProcess is the program a content mapper in the test below would start. It
// does nothing in a normal test run; started with a marker path after "--", it creates that file.
func TestContentMapperHelperProcess(t *testing.T) {
	for i, a := range os.Args {
		if a == "--" && i+1 < len(os.Args) {
			_ = os.WriteFile(os.Args[i+1], []byte("ran"), 0o644)
			os.Exit(0)
		}
	}
}

// A tsconfig in the scanned tree can name content mappers (TypeScript 7.1), which tsc runs as external
// processes. tsc starts them only with --runExternalCode, a command-line option that a tsconfig cannot
// set, and parsa never sets it, so a scanned project must not be able to start a process this way.
func TestContentMappersInScannedTsconfigNeverRun(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "mapper-ran")
	exec, _ := json.Marshal([]string{os.Args[0], "-test.run=^TestContentMapperHelperProcess$", "--", marker})
	dir := t.TempDir()
	files := map[string]string{
		"package.json": `{"name":"fixture"}`,
		"tsconfig.json": `{
  "compilerOptions": {"module": "esnext", "moduleResolution": "bundler", "strict": true},
  "contentMappers": [{"package": "mapper", "extensions": [".box"]}]
}`,
		"node_modules/mapper/package.json": `{"name":"mapper","version":"1.0.0",` +
			`"typescript":{"contentMapper":{"exec":` + string(exec) + `,"extensions":[".box"]}}}`,
		"src/index.ts":   "export const count = 1;\n",
		"src/widget.box": "export const label: string = 'x';\n",
	}
	for rel, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Positive control: TypeScript reads the mapper from this tsconfig, so the test below would see a
	// mapper start if parsa let it.
	fs := bundled.WrapFS(cachedvfs.From(osvfs.FS()))
	parsed, _ := tsoptions.GetParsedCommandLineOfConfigFile(rootedFile(filepath.Join(dir, "tsconfig.json")), forcedOptions(), nil, tsoptions.NewDefaultParseConfigHost(fs), nil)
	if parsed == nil || !slices.Contains(parsed.ContentMapperExtensions(), ".box") {
		t.Fatalf("the tsconfig's content mapper was not read; the test proves nothing")
	}

	maps, _ := runDir(t, dir, 1, Env{}, Budget{})
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a content mapper named by the scanned tsconfig was started")
	}
	if len(maps["src/index.ts"]) == 0 {
		t.Fatalf("src/index.ts must still be typed: %v", maps)
	}
	if _, ok := maps["src/widget.box"]; ok {
		t.Fatal("a file only a content mapper can read must not be typed")
	}
}
