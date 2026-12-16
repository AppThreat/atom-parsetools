# Lesson 11: Native type maps: parsa, the manifest, and the ts6 fallback

## Learning Objective

Control which engine writes astgen's `.typemap` files, read `astgen_manifest.jsonl` to know what actually ran, join `.typespans` extents where a line-level match is ambiguous, and reproduce a fallback deliberately.

## Pre-requisites

```text
Node.js >= 22 or Bun
npm install @appthreat/atom-parsetools   # a plain install brings the platform package
a JavaScript or TypeScript project
```

## The two engines

Since 2.0.0 the default engine is `parsa`, the native binary built from TypeScript 7. astgen looks for it in four places, in this order: `ASTGEN_NATIVE_BIN`, next to `astgen.js`, the `@appthreat/parsa-<os>-<cpu>` platform package, and the `PATH` directories outside the project under analysis. A plain `npm install` brings the platform package, so the default run uses parsa with no configuration. Setting `ASTGEN_TYPES=ts6` runs the TypeScript 6 compiler in-process instead, which is what pre-2.0 did; setting `ASTGEN_TYPES=native` demands parsa and warns when it is missing.

The engines type the same nodes with the same checker semantics, but they print some types differently: TypeScript 7 may order union and object members differently and keeps the source's quote style in literal types. Neither is wrong; they are different strings for the same type, which is why the manifest matters.

## Run it

```shell
npm install @appthreat/atom-parsetools
astgen -i /path/to/project -o /tmp/out
ls /tmp/out/*.typemap | head
```

A `.typemap` file is one JSON object mapping a node offset to the checker's type string:

```json
{ "687": "{ x: number; y: number; }", "697": "number", "700": "number" }
```

The offsets are the same Babel offsets the `.json` AST uses, so a consumer joins them directly:

```python
import json
ast = json.load(open("/tmp/out/index.js.json"))
types = json.load(open("/tmp/out/index.js.typemap"))
for node in ast["ast"]["program"]["body"]:
    if node.get("start") in types:
        print(node["type"], node["start"], "->", types[node["start"]])
```

## Read the manifest

Every run with types on appends one line to `astgen_manifest.jsonl` in the output directory. This run happened on a machine without the platform package, which is exactly what the record is for:

```json
{
  "kind": "types",
  "engine": "ts6",
  "requested": "native",
  "requestedBy": "default",
  "astgen_version": "4.8.0",
  "fallback_reason": "parsa was not found (ASTGEN_NATIVE_BIN, next to astgen.js, @appthreat/parsa-darwin-arm64, the PATH directories outside the project under analysis)"
}
```

`engine` is what ran; `requested` and `requestedBy` say what was asked and by whom (the default or an explicit `ASTGEN_TYPES`); `fallback_reason` is the whole search path parsa failed. A run under the default that falls back also prints one line on stderr and continues, so a consumer reading the manifest never has to guess which engine's type strings it is looking at. Under `ASTGEN_TYPES=native` the same missing binary warns that the setting was ignored, and CI can set `ASTGEN_NATIVE_REQUIRED=1` to turn the fallback into a failure.

The record also carries the budget diagnostics: `type_budget` entries for files the TypeScript 6 per-file or per-program timeouts stopped, `types_given_up` counts when the memory cap stopped the native run, and, for a project with nested tsconfig projects, the `projects` records naming each program and the compiler options that won.

## Join the spans where a line is ambiguous

Both engines key a type by a start offset, and a line can hold more than one node that starts at the same offset (`profile.username === user?.username` and `profile`). parsa additionally writes `<file>.typespans`, extents of the form `"start:end"` for the nodes it typed, so a consumer can pick the right one:

```python
spans = json.load(open("/tmp/out/index.js.typespans"))
# the keys are "start:end" extents, the values the checker's type strings:
# {"687:687": "{ x: number; y: number; }"}; the AST node whose [start, end)
# matches the extent owns that type
```

chen reads `.typespans` of a native run for exactly this reason; the TypeScript 6 path keeps line-level keys only.

## Reproduce a fallback on purpose

```shell
node astgen.js -i . -o /tmp/out6 --tsTypes false     # TS6, explicitly
ASTGEN_TYPES=native node astgen.js -i . -o /tmp/outn # demands parsa
ASTGEN_TYPES=ts6 node astgen.js -i . -o /tmp/out6    # the same, as an env var
```

Diffing the two outputs on one project shows the printing differences: member order in inferred unions, quote style in literal types. Everything else, node offsets, AST shapes, and which nodes got types, is identical.

## Where to go next

[Lesson 12](LESSON12.md) stays with astgen and walks the HTML template support.
