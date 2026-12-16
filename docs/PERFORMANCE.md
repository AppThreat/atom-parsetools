# Performance

These tools regularly run over monorepos and framework codebases with tens of thousands of files. This page collects the knobs that matter, what each costs, and how to reason about a slow run.

## astgen

Three phases dominate astgen's runtime: file discovery, parsing (Babel, in-process), and type generation (the TypeScript checker, in-process). Parsing is easy to make fast; the checker is where big projects spend their time, because a program must be built over the whole project before a single file's types can be resolved.

The one big lever is `ASTGEN_TYPE_WORKERS`. The checker is single-threaded, so astgen parallelizes by dealing files round-robin to worker threads, each of which builds its own program over the full project set and processes only its shard. Cross-file resolution stays identical to the single-threaded path. The trade-off is byte-stability: sharding changes TypeScript's internal type-id ordering, which reorders the members of a small number of inferred union types (`A | B` prints as `B | A`; semantically identical). The guidance follows from that:

| Situation                                                        | Setting                           |
| ---------------------------------------------------------------- | --------------------------------- |
| Output is diffed, cached, or checksummed across machines         | leave `ASTGEN_TYPE_WORKERS` unset |
| One-off analysis of a large project, output consumed immediately | `ASTGEN_TYPE_WORKERS=auto`        |

With the default engine (`ASTGEN_TYPES` unset or `native`), the type phase is one `parsa` process for the whole project, and its knobs are different: `ASTGEN_NATIVE_MEMORY_MB` (default 6144) caps the binary's heap and sets `GOMEMLIMIT` with it; past the cap the remaining files are not typed and are reported in `astgen_manifest.jsonl`, so the run degrades to ASTs without types instead of failing. The TypeScript 6 path adds the per-file and per-program budgets below (`ASTGEN_TYPE_FILE_TIMEOUT_MS`, `ASTGEN_TYPE_PROGRAM_TIMEOUT_MS`), which stop one file's type collection and let the rest finish.

`ASTGEN_CONCURRENCY` (default 10) bounds how many files the in-thread loop holds between `gc()` passes. Peak memory, not speed, is what it tunes: a lower value trades a little throughput for a flatter heap. If a container OOMs mid-run, this is the first knob to lower.

Input volume is the other lever. Test files are excluded from type generation by default precisely because they are heavy and low-value; `ASTGEN_INCLUDE_TEST_FILES=true` restores them at a visible cost. `node_modules` is skipped entirely unless you opt into bundle entrypoints.

A worker that fails does not abort the run; astgen falls back to inline processing and says so on stderr. Writes are idempotent, so the fallback is safe, just slower: if you see the fallback message, the fix is usually memory, not retries.

### Svelte files

`.svelte` parsing adds a `svelte/compiler` segmentation pass plus one Babel sub-parse per template expression, on top of the normal parse. Measured over real corpora (parse-only, type generation off):

| Corpus                                       | `.svelte` files | wall time |
| -------------------------------------------- | --------------- | --------- |
| sveltejs/realworld (SvelteKit, runes)        | 24              | ~0.2 s    |
| immich `web/` (large SvelteKit + TypeScript) | 417             | ~1.0 s    |
| pocketbase `ui/src` @ v0.22.21 (Svelte 4)    | 128             | ~0.5 s    |

Across these corpora roughly 12,000 template expressions are sub-parsed with zero failures; the sub-parse pass is a rounding error next to the TypeScript checker, which remains the dominant phase for Svelte projects exactly as for plain TypeScript. One caveat inherited from file discovery, not from Svelte support: directories named `docs` are skipped by default (see `ASTGEN_IGNORE_DIRS` in [Environment variables](ENV.md)), so Svelte files under a `docs/` directory are not parsed unless that default is overridden.

## phpastgen

Directory runs keep up to `--threads` PHP interpreters busy at once (default 10, range 1 to 64; out-of-range values warn and fall back to the default), each parsing a chunk of up to 100 files, so interpreter start-up is paid per chunk rather than per file. That matters most where process creation is slow, as on Windows, and for vendored trees of thousands of files. Because each worker is a separate PHP process, memory scales with the thread count, and the practical ceiling on a CI runner is memory, not CPU.

Two other knobs interact with speed and fidelity. `--max-depth` (default 250) caps tree depth; pathological nested arrays in legacy code are the usual reason to lower it. Grammar choice matters little for speed but matters for stability: pin `--target-version` only when you want reproducible output across runtimes.

## rbastgen

The gem side parallelizes with `--threads` worker threads (default 10) for directory runs. The wrapper adds process startup cost (one Ruby interpreter), which is trivial next to parsing. If Ruby startup itself is the bottleneck in a loop you control, invoking the gem directly (via `RUBY_ASTGEN_BIN`) removes the Node layer entirely.

## scalasem

scalasem's cost is dominated by the build-tool step it may run (a compile with SemanticDB enabled, or reading the previous build's output) and by reading each `.tasty` file through the TASTy inspector helper, which scalasem compiles once per resolved compiler version and then reuses. There is no per-class-file printer and no buffer knob: the debug printer behind `scalac -print-tasty` is never invoked, so nothing can fail for output-size reasons, and a TASTy the inspector cannot read falls back to that file's SemanticDB facts. Timeouts apply per subprocess (`ATOM_TIMEOUT`), so a slow compile can be bounded without bounding the whole run. The caps that remain are the `SCALASEM_MAX_*` variables (files, facts and output size), which fail loudly with a diagnostic naming the limit.

## Timeouts everywhere

`ATOM_TIMEOUT` (or `ASTGEN_TIMEOUT`, with `ATOM_TIMEOUT` winning) kills a spawned subprocess after that many milliseconds. It protects pipelines from pathological inputs; per-file failures are already non-fatal in the batch tools, so a timeout surfaces as a diagnostic, not a crash. A non-numeric value is ignored rather than guessed at.
