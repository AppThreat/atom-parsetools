package typemap

import "testing"

func TestNormalizeTypeStringDropsImportAttributes(t *testing.T) {
	cases := map[string]string{
		`typeof import("*.css", { with: { type: "css" } })`:                                 `typeof import("*.css")`,
		`Promise<typeof import("*.txt", { with: { type: "text" } })>`:                       `Promise<typeof import("*.txt")>`,
		`import("/p/node_modules/x/index", { with: { "resolution-mode": "import" } }).Foo`:  `import("x/index").Foo`,
		`import("/p/node_modules/x/index", { with: { "resolution-mode": "require" } }).Foo`: `import("x/index").Foo`,
		`import("/p/src/b").B`: `import("./b").B`,
	}
	for in, want := range cases {
		if got := normalizeTypeString(in, "/p/src/a.ts"); got != want {
			t.Errorf("normalizeTypeString(%q) = %q, want %q", in, got, want)
		}
	}
}
