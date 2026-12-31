# Troubleshooting

Most failures fall into three groups: a runtime was not found, the output surprised you, or the package itself is incomplete. Work down this page in order; the checks are cheap and the expensive mistakes usually fall out early.

## A tool reports the language is missing

`phpastgen` prints `PHP is not installed!`, `rbastgen` prints `Ruby is not installed!`. For Ruby, the supported versions are 3.4.x, 4.0.x and 4.1.x; either put such a `ruby` on the `PATH` or point `ATOM_RUBY_HOME` at the install directory. `RUBY_CMD` selects a different interpreter by name. For PHP, ensure `php` is on the `PATH` or set `PHP_CMD`. `scalasem` never prints a language-missing message: it runs no compiler from the `PATH` at all. The build tool (sbt or mill, or Maven with the scala plugin) supplies the compiler; what scalasem needs on the machine is a JDK for its helper (`JAVA_HOME`), and the build tool's own diagnostics appear when the build itself fails.

Note that `phpastgen --version` and `--parser-info` answer without a PHP runtime (the capability report prints `PHP is not installed` and exits non-zero), which is useful in capability probes.

## The output has fewer files than expected

Count first, then explain. Both batch tools write a manifest with `files_parsed`, `files_failed`, `files_skipped_nonphp`, `files_excluded`, and `truncated_files`; reconcile those against what you expected. The usual explanations, by tool:

| Symptom                                                                  | Usual cause                                                                                                             |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| astgen: no test files parsed                                             | test files are excluded by default; `ASTGEN_INCLUDE_TEST_FILES=true`                                                    |
| astgen: `node_modules` bundles missing                                   | bundles are opt-in; `ASTGEN_INCLUDE_NODE_MODULES_BUNDLES=true`                                                          |
| phpastgen: `vendor/` or `tests/` absent                                  | the default `--exclude` regex; pass `-e NOMATCH` to disable                                                             |
| rbastgen: `Gemfile`, `Rakefile` missing from a _different_ tool's output | basename-discovered DSL files are a rbastgen feature; check you ran rbastgen and that the manifest did not exclude them |
| scalasem: entries missing                                                | the helper or the build failed for that module; check the `diagnostics` array of the report, and stderr in the log      |

## A specific file produces no AST

Per-file failures are never fatal in batch mode. Look in the diagnostics side-record (`phpastgen_diagnostics.jsonl`, `ruby_astgen_diagnostics.jsonl`) for the message, line, and column. Remember the naming contract: diagnostics exist only for the latest run, and a clean run deletes the file, so a stale diagnostics file on disk means something failed in the run you just did.

Two file-level behaviors are sometimes mistaken for bugs. Non-UTF-8 sources are scrubbed and marked `encoding_scrubbed: true` rather than dropped. Trees deeper than `--max-depth` (default 250) are truncated with a `truncated_nodes` count rather than emitted whole or dropped.

## A scalasem report covers fewer modules than the build has

Read the `diagnostics` array of the report first; it names the module and the reason per case. A `helper-compile-failed` entry carries the Scala version and, when the compiler could not load a class, that class in `missingClass`, usually a runtime artifact of the compiler release that the local caches do not hold, which a run with installs allowed resolves through sbt. A `stale-output` entry says the module was read from its current output and an older output directory, built at another Scala version, was skipped; the report then describes the current build, not the older one. See [SCALASEM.md](SCALASEM.md) for the full diagnostics list.

## Output differs between machines

Compare provenance before debugging parsers. `rbastgen --parser-info` shows which `parser` and `prism` copies a machine loads; the Ruby grammar ceiling follows the runtime's prism, and a newer machine-installed prism raises it because `GEM_HOME` and `GEM_PATH` are preserved. Ruby 4.1 parameter syntax (a trailing comma, or `&nil`) that shows up as a syntax error on Ruby 3.4 or 4.0 needs prism 2.2 or newer, or a Ruby 4.1 runtime ([Lesson 7](LESSON7.md#the-ceiling-follows-the-runtime)). Per-file JSON records `parser_backend`, `generator_version`, and `ruby_version` for exactly this comparison. On the PHP side, pin `--target-version` if you need byte-identical trees across PHP runtimes. On the astgen side, remember that `ASTGEN_TYPE_WORKERS` can reorder members of inferred union types; unset it when output is diffed or cached.

## The exit code lied to you

`rbastgen` does not propagate the generator's exit status: the wrapper exits 0 even when files failed, and `--fail-on-error` is only reported in the log. A CI job that must fail on Ruby parse errors should read `files_failed` from `ruby_ast_gen_manifest.jsonl` or invoke the gem directly. `phpastgen` honors `--fail-on-error` in its exit status.

## Parsing worked from the repo, fails from the installed package

That gap is what `ci/verify-packed-tarball.sh` exists for; run it. The usual root cause is a missing or pruned `plugins/` directory in the tarball (the Ruby bundle must be present and free of compiled extensions). If the message says `ruby_ast_gen was not found under ...`, reinstall the package or set `RUBY_ASTGEN_BIN` to a checkout's `exe/ruby_ast_gen`.

## A standalone file does not start

`Error loading shared library libstdc++.so.6` on Alpine means that the `libstdc++` package is missing; `apk add libstdc++` installs it. `failed to exec .../app/main: No such file or directory` means that a glibc file was started on a musl system or the other way round; the musl files have `-musl` in their name.

`failed to prepare application` means that the program could not be unpacked, usually because the temporary directory cannot be written to. If the message goes on with `cannot use .../caxa-<uid>`, someone else owns that directory or can write to it; delete it if you can. The message `failed to exec .../app/main: Permission denied` means that the directory is mounted `noexec`. In each case you can point `CAXA_TEMP_DIR` at another directory that only you can write to. On macOS, a file downloaded with a browser is blocked until `xattr -d com.apple.quarantine <file>` has been run.

If `rbastgen` on Alpine writes no syntax tree and reports `Could not find 'racc'`, install the `ruby-racc` package. `parsetools` prints its usage when neither its first argument nor the name it was started by is a tool. A symlink, a hard link or a copy has to be called exactly `astgen`, `phpastgen`, `rbastgen` or `scalasem`, with `.exe` on Windows. [Packaging](PACKAGING.md#the-standalone-files) describes the files.

## astgen type workers fell back to inline processing

The message `Falling back to single-threaded type generation after worker failure` means a worker thread died (usually memory) and the run completed correctly but slower. Lower `ASTGEN_CONCURRENCY` to flatten the heap, or reduce parallelism and retry. The fallback is safe: writes are idempotent and the inline path produces the same output modulo the union-order caveat.

## Which engine wrote the type maps

Since 2.0.0 the default engine is `parsa` (TypeScript 7's checker), and TypeScript 6 is the fallback. Two machines with the same astgen version can therefore produce different type strings if only one of them has the binary. Do not guess from the output: read the last `{"kind":"types",...}` record of `astgen_manifest.jsonl` in the output directory. Its `engine` field says what ran, `requested` and `requestedBy` say what was asked for and whether the default or an explicit `ASTGEN_TYPES` asked, and `fallback_reason` says why the requested engine did not run. A run with `--no-tsTypes` writes no record. chen's jssrc2cpg reads the same record.

To pin one engine, set `ASTGEN_TYPES=ts6` (or `native`) for the run. To see why `parsa` was not used, check the one-line message on stderr; `ASTGEN_NATIVE_BIN`, next to `astgen.js`, the `@appthreat/parsa-<os>-<cpu>` platform package, and `PATH` are the places astgen looked, in that order, and a value of `ASTGEN_NATIVE_BIN` that is not a file is an error rather than a reason to keep searching.
