//go:build !windows

package typemap

import (
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// A name that matches the source pattern but is not a regular file (a directory called x.ts, a
// fifo) is not a source file.
func TestDiscoveryListsRegularFilesOnly(t *testing.T) {
	root := t.TempDir()
	touch(t, root, "a.ts", "dir.ts/inner.ts")
	if err := syscall.Mkfifo(filepath.Join(root, "pipe.ts"), 0o644); err != nil {
		t.Skip("cannot create a fifo: " + err.Error())
	}
	got := rels(root, NewDiscovery(Env{}).SourceFiles(root))
	if strings.Join(got, ",") != "a.ts,dir.ts/inner.ts" {
		t.Fatalf("files: %v", got)
	}
}
