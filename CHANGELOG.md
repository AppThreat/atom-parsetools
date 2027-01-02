# Changelog

Every release lists what changed and, under "Breaking changes", what a consumer of atom-parsetools
(chen, atom, cdxgen, or a script of your own) has to change. Releases before 2.0.0 are described on
the GitHub releases page.

## 2.1.1

`rbastgen` reads ERB templates (`.erb`, `.rhtml`) as the Ruby program they run, with the positions
their code has in the template. It also reads Ruby scripts without a file extension, such as
`bin/report`, when their first line starts Ruby, and `.rbw`, `.podspec` and `.builder` files. The
vendored generator moves to ruby_ast_gen 2.1.3 (`720f497`).

A regexp with an interpolation, such as `/a#{name}b/i`, kept only its first two parts, and
`next a, b` and `break a, b` kept only the first value. Every part and every value is kept now.

### Breaking changes

`rbastgen` writes output for more files than before; that of a template has `template: "erb"`. The
`value` of a regexp with an interpolation is a `begin` node with all its parts, and its options are in
`opt`. The `arguments` of `next a, b` and `break a, b` are an `array` node.

## 2.1.0

Every command is now also released as a single file that needs no Node.js or Bun: `astgen`,
`phpastgen`, `rbastgen`, `scalasem`, and `parsetools`, which holds all four. There are files for
Linux on x64 and arm64, with glibc or musl, for macOS on Apple silicon and for Windows on x64 and
arm64. They are compiled ahead of time with Bun 1.5.0 and packed with caxa, and `astgen` and
`parsetools` hold `parsa` for native type maps. `php`, `ruby` and a JDK are still needed for their
languages. Each file has a `.sha256` file, a CycloneDX SBOM and build provenance, and is also on
ghcr.io, in one package per tool. A symlink, a hard link or a copy of `parsetools` that is named after
a tool runs that tool, so one file can provide all four commands.

A file unpacks itself into the temporary directory on its first start, or into `CAXA_TEMP_DIR`. On
Linux and macOS it does not use a default directory that another user, except root, can write to.
[Packaging](docs/PACKAGING.md#the-standalone-files) describes the platforms, how to verify a file,
and when a directory made with `npm run build:executable` is the better choice.

The npm package now carries the licence files of the `parser` and `ruby_ast_gen` gems, which its build
used to delete.

### Breaking changes

None. The commands of the npm package and their output are unchanged.

## 2.0.12

`phpastgen` got no syntax tree for a PHP file with a string literal whose bytes are not valid UTF-8,
such as `"\x80"`, when it parsed the file by itself: the only file of the input, the last one left
over in a chunk, any file under `--files-per-process 1`, and every file passed on the command line
without `-i`. `wp-includes/formatting.php` of WordPress is one of them. The bytes become U+FFFD, as they
already did for files parsed together in one PHP process.

## 2.0.11

`rbastgen` runs on Ruby 4.1 as well as 3.4 and 4.0. The vendored generator moves to ruby_ast_gen
2.1.2 (`610f498`). Ruby 4.1 rejects more void value expressions than 4.0, such as `x = begin; return; 1; end`,
and a file with one got no syntax tree when the 4.1 grammar was used. The generator now tries the
grammar one release older as well.

Files with literals whose bytes are not valid UTF-8, such as `"\xFE\xFF"`, got no syntax tree on any
Ruby, and `net/http/response.rb` of the standard library was one of them. They now do. The value has
U+FFFD for the bytes, the file is marked `encoding_scrubbed`, and `code` keeps the escapes as written.
Regexps and symbols are accepted when they are valid in the encoding the file declares. A float too
large for JSON, such as `1e1020`, has the value `null` where the whole file was lost before.

The parameter syntax Ruby 4.1 added, a trailing comma and `def foo(&nil)`, needs prism 2.2 or newer.
Ruby 4.1 comes with it. Ruby 3.4 and 4.0 as released do not, so a file using either form gets no
syntax tree there and is listed in the diagnostics record, until a newer `prism` gem is installed.
[Lesson 7](docs/LESSON7.md#the-ceiling-follows-the-runtime) has the details.

Run under `bundle exec`, `rbastgen` wrote no syntax tree and still ended successfully, on every Ruby:
Bundler's setup limited the generator to the gems in the caller's Gemfile. The wrapper now removes
that setup from the environment of the Ruby it starts.

Building the Ruby plugin from source with Ruby 4.1 failed, because Bundler switched to the 2.6.9 that
`Gemfile.lock` names. The setup scripts now use the Bundler of the Ruby that builds.

### Breaking changes

None.

## 2.0.10

The script of a `.vue` or `.svelte` file is now typed with its project. It was typed alone in a
temporary directory, where no import resolved, so `const cache = makeCache()` with `makeCache` from
a project module, `useRouter()` from vue-router or `inject(cacheKey)` had no type. The virtual
source is now held in memory at `<file>.ts`, and the project's options, `paths`, type roots,
`node_modules` and declaration files apply to it. The components of a project share one program,
which under `parsa` is also faster than one program per component.
[Vue](docs/ASTGEN.md#vue) describes it. The type maps of `.ts` and `.js` files do not change.

`ASTGEN_VERSION` goes to 4.9.0, so caches keyed on it, such as chen's parse cache, are rebuilt.

### Breaking changes

The type maps of components differ. Names that were `any` have types, and where `vue` or `svelte`
is installed its own declarations are used in place of astgen's stand-ins: a `computed` value was
`{ readonly value: string; }` from a stand-in and is now `import("vue").ComputedRef<string>`, and
`ref`, `computed` or `writable` have the signatures the installed version declares. TypeScript 6 (`ASTGEN_TYPES=ts6`)
types components the same way.

## 2.0.9

`phpastgen` recognizes more PHP files by name: `.pht`, `.php7` and `.php8`, and, when an open tag is
in the first 64 KB, CakePHP's `.ctp` and Drupal's `.module`, `.install`, `.theme`, `.profile` and
`.engine`. chen 4.0.14 selects PHP files by the same rules, so a directory run covers every file it
asks for. [phpastgen](docs/PHPASTGEN.md#discovery) lists the rules.

### Breaking changes

An `.inc` file is parsed only when `<?php` or `<?=` is in its first 64 KB, because C projects use the
extension too. A file with no dot in its name is parsed only when it starts with a `#!` line naming
php or with an open tag; before, a tag anywhere in the first 512 bytes was enough, so a README that
quotes PHP was parsed. Dotfiles such as `.env` are no longer looked at. The exported `PHP_EXTENSIONS`
no longer holds `.inc`, which is in the new `PHP_TAGGED_EXTENSIONS`.

## 2.0.8

`astgen`, `phpastgen`, `rbastgen` and `scalasem` can be built as one executable with Bun 1.5.0 or
newer (`npm run build:executable`). `parsetools.js` is the entry it is built from: it runs the tool
named by the program's file name, or by its first argument. The npm package, its commands and
their output under Node and Bun are unchanged. [Packaging](docs/PACKAGING.md#the-bun-executable)
describes the files the executable ships with and where it behaves differently: `parsa` is looked
for beside the program and on `PATH`, not in the platform packages, and a large file is parsed by
the program started again, without a heap limit of its own.

An astgen or phpastgen built with `bun build --compile` exited successfully without writing
anything, because the check for whether it had been started compared paths that do not exist in an
executable. Both now ask `import.meta.main` there.

On Windows, `rbastgen` wrote no syntax tree and still ended successfully when the input path had
backslashes, a short name such as `RUNNER~1`, or another case than on disk. The generator compares
the path with what Ruby finds, which is spelled differently. It now gets the path in Ruby's spelling.

Where Ruby installs gems into another directory than its own, for example because `GEM_HOME` is
set, `rbastgen` wrote no syntax tree and still ended successfully, on every platform: Ruby no longer
searched its own gem directory, where `racc` is.

### Breaking changes

None.

## 2.0.7

`parsa` is built from TypeScript 7.1.2, the 7.1 release (tag `v7.1.2`, `715a8bf`), instead of
the RC. The 13 commits in between fix the language server, content mappers and the JS API; one
changes `checker.GetSymbolFlags`, which `parsa` does not call. The patch in `parsa/patches` applies
with line offsets only, and the regenerated shims add one function. On the three corpus projects the
type maps are identical to the RC's: outline (312,594 keys), mastodon (109,655) and
nestjs-realworld (5,298). `ASTGEN_VERSION` therefore stays at 4.8.0.

TypeScript 7.1 lets a tsconfig name content mappers, packages that tsc starts as external processes
to read files of other languages. tsc starts them only with `--runExternalCode`, a command-line
option a tsconfig cannot set, and `parsa` never sets it, so a scanned project cannot start a
process this way. A new test in `parsa/internal/typemap` checks this with a mapper that would
leave a marker file, after confirming that TypeScript reads the mapper from the tsconfig.

The documentation catches up with the 2.0 series. The pages now describe `parsa` as the type engine
and the `astgen_manifest.jsonl` record that names what ran, and LESSON2 no longer claims that
TypeScript 7 lacks the API the type maps need. The astgen guide covers the Ember and HTML
templates the discovery lists already carried, ENV.md lists `ASTGEN_IGNORE_FILE_PATTERN` and
`ASTGEN_INCLUDE_MINIFIED`, TESTING.md's suite map matches the regression chain `npm test` runs,
and the scalasem pages describe the TASTy inspector and SemanticDB pipeline instead of the
retired `scalac -print-tasty` one. Three tutorials join the set: native type maps with the
manifest and the `.typespans` join, the HTML template reader with a real Alpine and Angular page,
and Astro with the Ember rewritten-source invariant.

Apart from the TypeScript pin, the parsers and the emitted JSON are identical to 2.0.6.

### Breaking changes

None.

## 2.0.6

astgen reads `.html` templates (Alpine pages and Angular component templates) the way a browser
tokenizes them, and lowers Angular bindings more completely (#107). `ASTGEN_VERSION` goes to
4.8.0, so caches keyed on the astgen version, chen's parse cache included, are rebuilt. Only the
AST JSON of `.html` files changes.

Pipes nested in parentheses, call arguments, arrays, objects, index expressions, conditionals,
operator chains, assignments and other pipe arguments are lowered to calls, where they used to
come out as bitwise-or or as `__astgen_unparsed`. A pipe argument may be a conditional. Single-quoted
values, entity references (astral and legacy ones included) and unquoted values keep exact
offsets. Bindings inside comments, bogus comments and the text of `<script>`, `<style>`,
`<textarea>` and `<title>` are no longer emitted, and an apostrophe in text or in an attribute
name no longer hides a comment from the scan. The scan is linear in the size of the file, where an
unclosed quote made it quadratic.

Event bindings (`(click)`, `@click`, `x-on:click`) emit their expression, or a
`SequenceExpression` of their statements, and structural directives (`*ngFor`, `*ngIf`,
`*ngTemplateOutlet`) emit the expressions of their microsyntax. In a file that carries a binding,
elements with plain attributes and custom elements emit for their presence, with plain attributes
as `StringLiteral` values; a page with no binding still yields no AST. A value nested too deeply to
lower degrades to `__astgen_unparsed` instead of failing the file.

### Breaking changes

A consumer that reads the `.html` AST sees more elements and attributes: `JSXAttribute`s whose
value is a `StringLiteral` (plain attributes such as `href="/home"`, with the source name), and
attributes named `(click)`, `*ngFor`, `@click`, `x-on:click`, `x-model`, `x-show` and `x-for`. A
recognizer that treats an attribute name as a sink should check that the value is an expression.
The `JSXExpressionContainer` of a bound attribute now spans the value with its quotes, and the
`<name>_data` identifier of a named `x-data` has zero width at the name it calls.

## 2.0.5

`@appthreat/parsa-darwin-x64` is no longer published. npm deleted its 2.0.3 and 2.0.4 releases
within days, and in the case of 2.0.4 within two hours, of publishing them, each time without a
notice to the maintainers and without any change to the binary that would explain it (#110). A
lockfile that names the missing package fails every pnpm install, on every platform, because pnpm
verifies each entry against the registry; this stopped the cdxgen 13.10.0 container images.

parsa is now built, tested and released for five targets: Linux and Windows on x64 and arm64, and
macOS on Apple silicon. `build-release.sh` no longer builds `parsa-darwin-amd64`, the GitHub
release and ghcr.io no longer carry it, and the root package's optional dependencies no longer
name the darwin-x64 package.

### Breaking changes

On an Intel Mac astgen writes the JavaScript and TypeScript type maps with TypeScript 6, as it does
on any host without a parsa package, and records that engine in `astgen_manifest.jsonl`. Setting
`ASTGEN_NATIVE_BIN` to a parsa binary built from source with `GOOS=darwin GOARCH=amd64` still
works. A consumer that pins `@appthreat/parsa-darwin-x64` or keeps it in a lockfile should drop it;
cdxgen does so with a pnpm override.

## 2.0.4

Version 2.0.3 of `@appthreat/parsa-darwin-x64` was published with the release and deleted from the
npm registry three days later (#110), so on an Intel Mac `@appthreat/atom-parsetools@2.0.3`
installs without a `parsa` binary and without a warning. npm does not accept a version number
again once it has been unpublished, so this release publishes all six platform packages and the
root package as 2.0.4.

The dependencies are updated: @babel/parser 8.1.7, svelte 5.61.0, the vendored nikic/php-parser
5.10.0 and the bundled parser gem 3.3.14.0. The AST shape and PHP contract snapshots and the
Ruby regression tests pass without changes, so `ASTGEN_VERSION` stays at 4.7.3. `parsa` is still
built from TypeScript `v7.1-rc`, the newest 7.1 tag.

## 2.0.3

A dynamic `import()` with a query or a fragment (`import("./helper.js?raw")`, Vite's
`import("./logo.svg?url")`) names a module, and the suffix is not part of its path. TypeScript
prints the suffix verbatim in the type strings astgen writes, where it defeated the extension
strip, so a type map kept `typeof import("./helper.js?raw")` while the plain import beside it
normalized to `typeof import("./helper")`. The normalized specifier now drops everything from the
first `?` or `#`, the way Node reads a specifier before a file URL becomes a path. A leading `#`
names a subpath that the package's own `imports` field resolves, so it stays and the query after it
goes (#104).

`ASTGEN_VERSION` goes to 4.7.3, so caches keyed on the astgen version, chen's parse cache
included, are rebuilt. The AST JSON of a file is unchanged.

The scalasem JVM test no longer runs as part of `npm test` and `npm run test:scala`. On a runner
whose caches start empty it fetched a Scala compiler through sbt, which stopped the job in some
runs and not others. It now runs on request with `npm run test:scala:jvm` (#105).

## 2.0.2

`parsa` is built from the TypeScript 7.1 RC, tag `v7.1-rc` (`7528064`, 2026-12-04), instead of
`c19df28` from main. The 143 commits in between are mostly checker fixes and performance work.
One parser change reaches the type maps: files that refer to a namespace named `readonly`,
`keyof` or `unique` (`let v: readonly.Options`) are now parsed and typed, where `parsa` reported
them as `syntax-not-parsed`. On three corpus projects the type maps of outline (312,594 keys) and
nestjs-realworld (6,185) are identical to the old pin's, and mastodon's differ at 41 of 109,555
keys, all parameters destructured with an empty default (`({ maxId } = {})`) in JavaScript: the
parameter type is `{}` again, as TypeScript 6 printed it, because TypeScript reverted the change
(microsoft/TypeScript#65556). The patch in `parsa/patches` applies unchanged. The only API change `parsa`
needed is in `compiler.NewProgram`, which now takes a `context.Context` and returns an error.

A project that does not set `lib` now gets `lib.esnext` with the DOM libraries, on both engines,
instead of `lib.es2022`. Methods added since ES2022 were typed as the type of their receiver or
not at all; they now get their signatures and return types: `Array.prototype.findLast`,
`toSorted` and `with`, `Object.groupBy`, `Promise.withResolvers`, and on the native engine the
ES2026 and proposal APIs TypeScript 7.1 adds, such as `Map.prototype.getOrInsert`,
`Uint8Array.fromBase64`, `Math.sumPrecise` and `Promise.allKeyed`. `WeakMap` and `WeakSet` are
printed with `WeakKey` keys instead of `object`.

Declaration files that declare an ambient module with import attributes,
`declare module "*.css" with { type: "css" } { ... }` (new in TypeScript 7.1), did not parse in
Babel 8 and were left out of the output. astgen now replaces the `with { ... }` clause with
spaces and parses the file again, so every offset and line still points into the original file;
the AST keeps the module and its members and drops the attributes. With native types, imports
that such a module matches get the declared type (`import sheet from "./app.css" with { type:
"css" }` is `CSSStyleSheet`).

Import types are printed without their attributes on both engines. TypeScript 7.1 writes the
attributes of an ambient module into the type (`typeof import("*.css", { with: { type: "css" }
})`), which chen did not read as a module; they are now dropped as the `resolution-mode`
attribute already was.

`ASTGEN_VERSION` goes to 4.7.2, so caches keyed on it, such as chen's parse cache, are rebuilt.

## 2.0.1

The file walks in astgen, phpastgen, rbastgen and `parsa` now stay inside the input directory. A
symbolic link (or Windows junction) is followed only while its target lies under the input, each
directory is read once, and a dangling or looping link is skipped instead of ending the run early
or listing files many times. astgen exits non-zero when it cannot read its input.

Helper programs such as php, ruby and the bundled tools are started from an absolute path
found in the absolute `PATH` entries. Empty and relative entries are ignored, and on Windows the
working directory is never searched, so a program planted in a scanned project is not run.

The release depends on @appthreat/atom-common 1.2.0 and bundles ruby_ast_gen 2.1.0 (`f1ab969`), which
carry the same changes. The Ruby CI jobs run on ubuntu-24.04.

## 2.0.0

`2.0.0-rc.1` was published under the npm dist-tag `next` and install-tested on Debian (glibc),
Alpine (musl, arm64 and amd64), macOS arm64 and Windows 11 on ARM64. 2.0.0 adds the changes below
to it and is published under `latest`.

Since 2.0.0-rc.1: `parsa` is built from microsoft/TypeScript main at `c19df28` (2026-11-09; rc.1
used `622d4f7` of 2026-11-02), @babel/parser is 8.1.0, svelte 5.57.3, the vendored
nikic/php-parser 5.9.0 (which parses PHP 8.6 partial function application) and the bundled parser
gem 3.3.13.0. Each `@appthreat/parsa-<os>-<cpu>` package now carries the release's post-build SBOM,
`sbom-parsa-postbuild.cdx.json`, beside the binary.

The corpus round for 2.0.0 found the new TypeScript commit changes no output: on the 19 JavaScript
and TypeScript inputs, the native type maps agree with 1.10.6's and with this release's TypeScript 6
path exactly as rc.1's did (88.7 to 100 percent of the keys per input against TypeScript 6, one key
in no difference class), and are byte-identical at 1 and 8 checkers. On the nine projects with
callsites truth, atom finds the same calls with either engine: callsites recall is 0.928 with both,
precision 0.758 with native type maps against 0.765 with TypeScript 6, and usages recall 0.639
against 0.637 with precision 0.617 against 0.619. The native engine wrote the type maps of
cdxgen's own repository in 20.9 s against 88.3 s, juice-shop's in 5.0 s against 21.3 s and
outline's in 5.5 s against 21.4 s.

The first release with native type maps: `parsa` ("parse for atom"), a Go binary that writes
JavaScript and TypeScript type maps with TypeScript 7's checker (typescript-go). astgen calls it by
default and falls back to TypeScript 6 in this process when the binary is missing or fails, so a
plain `npm install` still works and always produces types. Babel still parses every file, the four
commands keep their names, and Node stays a requirement.

`parsa` ships as one npm package per platform, `@appthreat/parsa-<os>-<cpu>` (linux, darwin and
win32 on x64 and arm64; the Linux packages serve glibc and musl), which this package lists as
optional dependencies at its own exact version. npm installs the one that matches the host and
astgen finds it on its own, so cdxgen, atom and chen need no setting; `npm install --omit=optional`
or a host without a package keeps TypeScript 6. The binaries are also attached to each GitHub
release (see `docs/PACKAGING.md`). 1.x keeps getting fixes on the `release/1.x` branch, published
under the npm dist-tag `release-1.x`.

### Breaking changes

- **Native type maps are the default.** With `ASTGEN_TYPES` unset or empty, astgen now requests the
  `parsa` binary instead of TypeScript 6, so every consumer that did not set `ASTGEN_TYPES` gets
  TypeScript 7's type strings (union and object member order, quote style, function signatures;
  see "Differences in native type maps" below) when the binary is present, and the TypeScript 6
  strings when it is not. Set `ASTGEN_TYPES=ts6` to keep the previous output on every machine.
  `ASTGEN_VERSION` goes to 4.7.0, and to 4.7.1 with the nested TypeScript projects below, so caches
  keyed on it, such as chen's parse cache, are rebuilt.
- **Output file names when astgen runs with `-i .`** (how chen runs it). Names were computed with
  the regular expression `"^" + src + "/"`, which with `src` set to `.` removed the first character
  and slash of every path, so `a/b.js` was written as `b.js`. Names are now relative to the source
  directory, so such projects get different, correct, output paths. `ASTGEN_VERSION` goes to 4.6.0
  so that caches keyed on it, such as chen's parse cache, are rebuilt.
- **Top-level `__tests__` and `__mocks__` directories are skipped with `-i .`.** The test-file
  rule needed a separator before the directory name, so with `-i .` a top-level `__mocks__` or
  `__tests__` was parsed and typed, while with an absolute `-i` it was not. Both are now skipped
  either way unless `ASTGEN_INCLUDE_TEST_FILES` is set. On outline this removes five mock files
  from the output.

### Added

- `parsa js --types-only -i SRC -o OUT` writes a `.typemap` and a `.typespans` for every file astgen
  would type. It runs every file through TypeScript 7's checker in one process, with one checker per
  CPU (at most 8), and its output does not depend on the checker count. It reads the same `ASTGEN_*`
  variables as astgen for discovery. `parsa js` without `--types-only` exits with an error: astgen
  writes the AST.
- `ASTGEN_TYPES` chooses the type map engine: unset or empty means `native` (the new default),
  `ts6` chooses TypeScript 6, `native` names the default explicitly, and an unknown value warns and
  means `ts6`. When the binary is missing (the normal case after a plain `npm install`), fails,
  times out or its output cannot be moved into place, astgen types with TypeScript 6 instead: under
  the default with one quiet line on stderr, after an explicit `ASTGEN_TYPES=native` with one
  warning. `ASTGEN_NATIVE_BIN` names the binary (otherwise astgen looks next to `astgen.js`, then
  in the installed `@appthreat/parsa-<os>-<cpu>` package, then on `PATH`), and `ASTGEN_NATIVE_MEMORY_MB` caps its heap for the whole run (default 6,144 MB).
- `.typespans` (native runs only): the type of each node keyed by `"start:end"`, so a consumer can
  look a node up by its own extent instead of its start offset. See `docs/OUTPUT_FORMATS.md`.
- `astgen_manifest.jsonl`: one record per run with types on, whichever engine ran. It says what was
  requested (`requested`: `native` or `ts6`) and by whom (`requestedBy`: `default` or `env`), which
  engine ran (`engine`), and the reason of a fallback; a native record also carries the TypeScript
  commit `parsa` was built from, the checker count, the tsconfig it used, the files that hit a
  budget and why, and the number of types given up. A file astgen could not parse at all gets a
  `{"kind":"file_error"}` record with the file and the reason.
- Budgets on the TypeScript 6 type phase: `ASTGEN_TYPE_FILE_TIMEOUT_MS` (default 60,000) for one
  file's types and `ASTGEN_TYPE_PROGRAM_TIMEOUT_MS` (default 300,000) for building the program. The
  phase runs in a worker thread that astgen stops past a budget; a file past it keeps its AST and
  gets no types, and the run carries on. Each case is a `type_budget` record in
  `astgen_manifest.jsonl`. cdxgen's own `scanOnePathInner` and large bundles that redeclare the same
  names no longer hold a run for minutes. A 10 MB minified bundle, which before this release ended
  the TypeScript 6 phase only when the caller's timeout killed the run, now ends it with a
  `program-wall-time` budget record and the run finishes with its ASTs.
- Nested TypeScript projects are typed with their own configuration. A repository that keeps a
  second project in a subdirectory with its own `tsconfig.json` (juice-shop's Angular app in
  `frontend/`) had that project typed with the root's compiler options, and the root's files could
  pick up the nested project's packages through the one shared program. Each project now gets a
  program of its own. Both engines do this: astgen's TypeScript 6 path and `parsa`, which find the
  projects the same way (following `references` as `tsc -b` does, so Angular's solution-style
  `frontend/tsconfig.json` hands `frontend/src` to `tsconfig.app.json`) and type them one after
  another. A `parsa` report for such a run lists each program under `projects`. A project's own
  compiler options also win over astgen's defaults (`moduleResolution`, `module`, `target`, `lib`,
  `jsx`, `exactOptionalPropertyTypes`), so a package reachable only through `exports` under bundler
  resolution is typed, and a project whose `lib` leaves out the DOM no longer gets DOM types.
  `ASTGEN_VERSION` goes to 4.7.1 so caches keyed on it, such as chen's parse cache, are rebuilt.
- A class member declared with `accessor` (`accessor x = 1`, decorated or not) parses: the
  `decoratorAutoAccessors` plugin is in the syntax list and in both Flow lists, where the member
  used to fail the whole file's parse.
- `parsa` binaries for Linux, macOS and Windows on x64 and arm64, attached to each GitHub release with
  a `.sha256` file, build provenance and a post-build CycloneDX SBOM, and published to `ghcr.io/appthreat/parsa` (see
  `docs/PACKAGING.md`), and as the npm packages `@appthreat/parsa-<os>-<cpu>`, published with
  provenance through npm trusted publishing, each with the same SBOM.
- `lib/typemap/diff.mjs` compares two type map trees after normalizing member order and quote
  style, and fails on any difference class not on its allow-list (`test-fixtures/typemap-allow.json`).

### Removed

- `plugins/log4j2.xml`. Nothing in atom-parsetools read it; atom configures logging with its own
  `log4j2.xml`.
- The `combined` and `script-only` Vue parse candidates, and `directive-template-only`. Their
  buffers moved the script to the top, so every line and column in the json was wrong for the file,
  and nothing in the output said so. A component whose template still cannot be parsed now falls
  back to `script-in-place` (the whole file with the template block's content masked to spaces),
  which keeps the script at its lines. `.vue` json files carry a top-level `sfcCandidate` naming
  the candidate that parsed; see `docs/OUTPUT_FORMATS.md`.

### Fixed

- An AST's JSON is written in chunks instead of as one string, with the same bytes. A 10 MB minified
  bundle's AST (about 700 MB of JSON, longer than V8's largest string) was recorded as a failed
  file; it is now written. A file whose AST does not fit in the heap astgen has left is parsed in a
  child process with a larger heap (`ASTGEN_LARGE_FILE_HEAP_MB`), where it used to end astgen with
  an out-of-memory abort on smaller heaps. The replacer that leaves out objects reached twice now
  marks them instead of keeping a set, which halves its memory on large files.
- When the TypeScript 6 program budget stops the type worker, astgen waits for the worker to exit
  before it writes the ASTs, so the two no longer hold memory at the same time.
- Every HTML void element left unclosed in a Vue template (`<input type="text">`, `<hr>`) and the
  slot shorthand (`#name`, `#[expr]`, a bare `v-slot:name`) are masked without changing the
  buffer's length, so the whole-file candidate parses them and positions address the file instead
  of falling back to a candidate that relocated the script (AppThreat/atom#320).
- Vue attribute names that JSX rejects, such as UnoCSS attributify utilities (`bg-black:90`,
  `md:90`) and a valueless `@submit.prevent`, are masked the same way, so such templates are no
  longer dropped.

### Differences in native type maps

Consumers that read `.typemap` files written by `parsa` (the default when the binary is present)
should expect:

- Union and object members in TypeScript 7's order (`"ADMIN" | "USER"` where TypeScript 6 wrote
  `"USER" | "ADMIN"`) and literal types in the source's quote style. chen's `TypeStringNormalizer`
  spells both engines' strings the same way.
- JavaScript functions printed as their signature where TypeScript 6 printed `typeof name`.
- More nodes typed: `export default` expressions, the right part of qualified names such as
  `React.ReactNode`, and nodes TypeScript 6 left untyped or as `any`.
- A bare import specifier that resolves only through `baseUrl` is not typed: TypeScript 7 no
  longer treats `baseUrl` as a module root. `paths` aliases still resolve.
- Each file has a work, time and memory budget. A file that exceeds one has no entries after the
  point where it stopped, and is listed in `astgen_manifest.jsonl`.
- A file the TypeScript 7 parser cannot parse cleanly (Flow annotations, `do` expressions,
  `export v from "m"`) gets no entries, and is listed in `astgen_manifest.jsonl` with the reason
  `syntax-not-parsed`: the checker would type a recovered tree whose positions need not match
  Babel's nodes. TypeScript 6 typed such files from its own recovered tree.
- Fewer nodes typed in JavaScript that builds classes from constructor functions assigned to an
  untyped global (`THREE.OrbitControls = function () { this.target = ...; }`): TypeScript 7 does not
  infer the `this` members there, so those members and the calls through them have no entries.
