# astgen: JavaScript and TypeScript

`astgen` turns a JavaScript or TypeScript source tree into one AST JSON file per source file, plus one type map per file produced by the TypeScript checker. It is the parsing half of atom's JavaScript frontend: fast, tolerant of broken code, and stable enough that its output can be cached and fingerprinted.

```text
node astgen.js -h
Options:
  -i, --src      Source directory                                 [default: "."]
  -o, --output   Output directory for generated AST JSON files
                                                            [default: "ast_out"]
  -t, --type     Project type. Default auto-detect
  -r, --recurse  Recurse mode suitable for mono-repos  [boolean] [default: true]
      --tsTypes  Generate type mappings using the TypeScript Compiler API
                                                       [boolean] [default: true]
      --version  Show version number                                   [boolean]
  -h, --help     Show help                                             [boolean]
```

## The parser stack

Three parsers sit behind one entry point, each covering what the others miss.

| Parser                    | Role                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `@babel/parser` 8         | Primary. Parses modern ECMAScript, TypeScript, and JSX with error recovery.                       |
| `hermes-parser`           | Flow. Used first when the project type is `flow`, and as the last resort for everything else.     |
| `parsa`                   | Not a parser but the checker. Writes the type map when `--tsTypes` is on and the binary is found. |
| `@typescript/typescript6` | The fallback checker, used in this process when `parsa` is missing or fails.                      |

Type maps come from TypeScript 7's checker (the Go port, through `parsa`) when the binary is found, and from `@typescript/typescript6` in this process when it is not. AST shapes are Babel's either way; only the type strings differ between the two engines (see below).

Every parse runs with error recovery enabled, so a file with syntax problems still yields a tree, with the problems recorded in the `errors` array of the output. A failed parse is logged and skipped, never fatal to the run.

Source phase and deferred imports (`import source wasm from "./m.wasm"`, `import.source(...)`, `import defer * as m from "./m.js"`, `import.defer(...)`) parse too. Babel represents them with the usual `ImportDeclaration` and `ImportExpression` nodes and a `phase` field of `"source"` or `"defer"`.

## Project types and detection

Without `-t`, astgen looks for a `package.json` or `rush.json` in the source directory to recognize a JavaScript or TypeScript project. With `-t` you can be explicit, which also changes parsing strategy:

| `-t` value                                       | Behavior                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------- |
| `nodejs`, `js`, `javascript`, `typescript`, `ts` | Standard path: Babel with TypeScript and JSX syntax first.       |
| `flow`                                           | Flow path: hermes-parser first, then Babel with the Flow plugin. |
| `vue`                                            | `.vue` files only.                                               |

When the type cannot be detected and no `package.json` or `rush.json` exists, the run reports `unknown project type` and exits.

## The fallback chain

Real repositories contain files that no single configuration parses: JSX in `.js`, Flow types in `.ts`, decade-old ES5, and everything in between. astgen tries configurations in order and keeps the first tree that parses:

```text
                 +---------------------------------------+
                 |  Babel standard (TS + ESNext + JSX)   |
                 +--------------------+------------------+
                                      |
             .ts/.mts/.cts/.js files  |  failed?
             +------------------------v-------------------+
             |  Non-JSX retry: TypeScript plugin without  |
             |  JSX, disallowAmbiguousJSXLike on          |
             +--------------------+-----------------------+
                                  |
                                  v  failed?
                 +---------------------------------------+
                 |  Babel with Flow plugin                |
                 +--------------------+------------------+
                                      |  failed?
                 +---------------------------------------+
                 |  Babel safe mode (sourceType: module)  |
                 +--------------------+------------------+
                                      |  failed?
                 +---------------------------------------+
                 |  Babel safe mode with Flow             |
                 +--------------------+------------------+
                                      |  failed?
                 +---------------------------------------+
                 |  hermes-parser (Flow, all)             |
                 +---------------------------------------+
```

When `-t flow` is given, the first two Flow-flavored attempts are promoted to the front of the chain. The order is not arbitrary: the standard configuration accepts the widest range of modern code, so it wins by default, and the niche configurations only engage on failure.

## File discovery

Discovery accepts `js`, `jsx`, `cjs`, `mjs`, `ts`, `tsx`, `mts`, `cts`, `vue`, `svelte`, `astro`, `html`, `hbs`, `gjs`, `gts`, `xsjs`, `xsjslib`, and `ejs`, recursively. Three categories are excluded by default.

Test files are skipped because they are typically the heaviest, lowest-value input for type generation: each is often a full twin of a source module wrapped in test scaffolding. The pattern covers `*.poku.js`, `*.test.*`, `*.spec.*`, `*.e2e.*`, `*.integration.*`, `*.it.*`, and the `__tests__/` and `__mocks__/` directories. Set `ASTGEN_INCLUDE_TEST_FILES=true` to restore them.

Minified files in the project's own tree (`*.min.js`, `*-min.js`, also `.cjs`/`.mjs`) are skipped: they are vendored libraries, not the project's source, and one line holds the whole library, so every finding inside one lands on that line. Set `ASTGEN_INCLUDE_MINIFIED=true` to restore them.

`node_modules` is skipped entirely. Set `ASTGEN_INCLUDE_NODE_MODULES_BUNDLES=true` to also parse bundled entrypoints inside it, meaning files matching `*.(bundle|dist|index|min|app).(js|cjs|mjs)`. Note the side effect of `ASTGEN_IGNORE_DIRS`: when it is set to a non-empty list that does not contain `node_modules`, those bundle entrypoints are included as well, on the reasoning that a custom ignore list implies you thought about the question.

## Vue

`.vue` files are single-file components where script, template, and style share one document. astgen parses them with a masking strategy that preserves positions: everything that is not script or template (comments, style blocks, stray tags) is replaced with spaces and newlines, so a token on line 40 of the component is still on line 40 of the parse input. Template expressions like `{{ item.name }}` are rewritten to `{ item.name }` and bindings are normalized before parsing.

Directive attributes carry a JavaScript expression in a quoted string - `v-html="rawContent"`, `:src="image.url"`, `@click="save"`. A quoted value parses as a StringLiteral, which would sever the data flow from the script binding into the template (the most security-relevant shape, `v-html`, would have no reference to the binding it renders). Before masking, every directive value inside the root `<template>` block that parses as an expression is therefore converted to a length-preserving JSX expression container: `v-html="rawContent"` becomes `v-html={rawContent}` - same length, so offsets still map onto the original file, and the emitted attribute value is a real expression AST. `v-for` and `v-slot` are skipped by name even though their values may parse (`v-for="item in items"` is a valid relational `in` expression): the expression is meaningless for analysis and would synthesise a read of the loop variable that the script never declares. Other non-expression values keep their string value, and plain attributes (`title="About"`) are untouched. The conversion region runs to the last `</template>` that lies outside any `<script>` block, so a script string containing that literal text cannot extend the rewrite into the script.

If the whole-document candidate does not parse, astgen builds progressively simpler candidates, in order: script content concatenated with the masked template, then the masked template alone, then the script content alone. The first candidate that yields a tree wins; the directive-converted variants are tried first, with these plain candidates retained as fallbacks.

Attribute names are made JSX names in place, keeping every offset: a shorthand prefix (`:`, `@`, `.`, `#`) becomes a space and the `.`/`:` of a modifier or argument a dash (`@submit.prevent=` -> ` submit-prevent=`, `:aria-label=` -> ` aria-label=`, `v-on:click.stop=` -> `v-on:click-stop=`). A template whose names are left unparseable fails the whole-file parse, and the fallback that parses the script alone no longer maps onto the file: every node would then carry the wrong line and code.

Type generation over Vue files uses a virtual source: the component code is masked position-preserving and the script content is left intact. The virtual source is typed at its own place in the project, as `<dir>/App.vue.ts`, held in memory, so nothing is written into the scanned project. Imports therefore resolve from the component's directory with the compiler options, `paths`, type roots and `node_modules` of the project that owns it. A shim declares the compiler macros (`defineProps`, `defineEmits`, `defineModel`, `withDefaults` and the rest). Its minimal `vue` module is added only when the component's directories hold no `vue` package, because an ambient module declaration would win over the installed one.

The components of a project share one program of their own, separate from the program of its `.ts` and `.js` files, whose type maps do not depend on the components. That program holds the components, the shim and the project's declaration files, such as `env.d.ts` or generated auto-import declarations. Every component is a module in it, so declarations of two components never meet. An import of another component resolves to its virtual source. Where a project sets no `module` or `moduleResolution`, components are resolved as a bundler resolves them, also when astgen reads the project's `.ts` files with NodeNext.

A component is typed alone, against the shim only, when a real `App.vue.ts` (or `.tsx`, `.d.ts`) exists beside it, since that file is the project's, or when the components' program cannot be built or the checker fails on the component.

## Svelte

`.svelte` files get first-class support built on `svelte/compiler` (the `svelte` npm dependency, pinned to an exact version so the AST shape cannot drift under us). The Svelte compiler is used purely as a _segmenter_ - its modern-mode parse returns a tree whose every node carries an absolute byte range into the original file - and the emitted output is 100% stock Babel AST:

1. **Scripts.** A buffer the same length as the file, with everything outside the `<script>` bodies blanked to spaces (newlines preserved), is handed to Babel in one parse. Nothing moves, so the resulting statement offsets are already absolute. The instance and `module` scripts flatten into one `Program`.
2. **Template.** The template tree is re-emitted as standard Babel JSX nodes: elements (including `svelte:*` specials and components) become `JSXElement`, text becomes `JSXText`, and every `{...}` tag becomes a `JSXExpressionContainer`. `{#if}`/`{:else if}`/`{:else}` becomes a `ConditionalExpression` chain, `{#each xs as x, i (k)}` becomes `xs.map((x, i) => ...)`, `{#await p}` becomes `p.then(onFulfilled, onRejected)`, and `{#snippet name(params)}` becomes `name = (params) => ...`. Directives map onto Babel's native namespaced attribute form (`on:click={h}` is a `JSXAttribute` whose name is the `JSXNamespacedName` `on:click`), so a directive's `[start, end)` range slices to its exact source text. Mixed text/interpolation attribute values (`class="a {b} c"`) become a `JSXExpressionContainer` over the whole quoted value wrapping a `TemplateLiteral`, with empty zero-width quasis inserted where two interpolations are adjacent.
3. **Expressions.** Every template expression, binding pattern and `{@const}` initializer is re-parsed by Babel from its own source substring and shifted back into file coordinates. A failed sub-parse costs that one expression - it is replaced by the identifier `__astgen_unparsed` and recorded on `File.errors` - never the file.

Every synthesized node additionally carries `svelteKind` (the Svelte construct it came from, e.g. `EachBlock`) and, where applicable, `svelteName` (the tag or snippet name). These are additive keys; consumers ignore them.

If `svelte/compiler` rejects the whole file (a genuinely broken template), astgen falls back to parsing just the script blocks over a position-preserving masked buffer - every byte outside the `<script>` contents blanked to a space, newlines kept. Nothing moves, so the emitted statement offsets are still absolute byte positions into the original file and line numbers stay correct; the template is unrecoverable. The whole-file failure is recorded as `{ svelteParse: true, message }` on `File.errors`.

Type generation uses the same virtual-source strategy and the same components program as Vue, with Svelte-specific shims: ambient declarations for the runes (`$state`, `$derived`, `$effect`, `$props`, `$bindable`, `$inspect`, `$host`), which are always there, and minimal `svelte` and `svelte/store` modules, which are added only when no `svelte` package is installed. `.svelte.ts` rune modules are parsed as ordinary TypeScript.

Svelte 4 (legacy, non-runes) components are fully covered - the Svelte 5 parser handles `export let`, `$:` reactive statements, `on:` handlers and `let:` directives unchanged.

### Known, accepted losses

The mapping is deliberately lossy in places; these are documented trade-offs, not bugs:

| Loss                                                                                   | Consequence                                                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `{@const}` becomes an assignment, not a declaration                                    | the binding looks like an implicit global downstream            |
| `{#each}` `{:else}` is a sibling fragment, not a conditional branch                    | fallback DOM is unconditionally reachable in the CPG            |
| `{#await}` pending children are emitted as siblings                                    | same                                                            |
| a `{#snippet}` name binding is an assignment whose source text starts with `{#snippet` | closure-naming passes that match on `const ` will not rename it |
| HTML comments are dropped                                                              | no comment nodes for them                                       |
| `<style>` blocks are dropped                                                           | no CSS analysis                                                 |
| template expressions have no typemap entries                                           | type recovery falls back to inference (same gap as Vue)         |
| the two `<script>` blocks flatten into one `Program`                                   | module-vs-instance scope distinction is lost                    |

## Astro

`.astro` components get the same treatment as Svelte, and the same invariants: absolute offsets into the original file, stock Babel node types only. There is no Astro compiler dependency - `astroAst.js` scans the template itself, which is a small grammar: tags and attributes, `{...}` holding JavaScript (and JSX), comments, raw-text `<script>`/`<style>`.

1. **Frontmatter and client scripts.** The `---`-fenced frontmatter, which runs on the server per request, and the bodies of the template's JavaScript `<script>` blocks are parsed by Babel in one pass over a buffer with everything else blanked to spaces (newlines kept), so their statement offsets are already absolute. They flatten into one `Program`, the frontmatter's statements first.
2. **Template.** Re-emitted as standard JSX, appended as one `JSXFragment` statement after the scripts: the template renders after the frontmatter ran. Elements and components become `JSXElement` (`Layout.Header` a `JSXMemberExpression` name), text `JSXText`, `{expr}` a `JSXExpressionContainer`. Directives keep their namespaced form - `set:html={x}` is a `JSXAttribute` named by the `JSXNamespacedName` `set:html`, as are `class:list`, `client:load`, `define:vars`. The shorthand `{title}` becomes `title={title}`, `{...rest}` a `JSXSpreadAttribute`, and a backtick attribute value (``href=`/a/${b}` ``) a `TemplateLiteral`. Void elements (`<meta charset="utf-8">`) need no slash, and an element left open is closed by the next unmatched end tag or the end of the file.
3. **Expressions.** Every expression is sub-parsed by Babel from its own source substring and shifted back into file coordinates. A `{...}` holding JSX whose text has quotes in it (`{ok && <p>Don't</p>}`) cannot be delimited by a string-aware scan alone, so the scan's answer is confirmed by parsing, and the following `}`s are tried in turn when it fails. A failed sub-parse costs that expression - `__astgen_unparsed`, recorded on `File.errors` - never the file.

Synthesized nodes carry an additive `astroKind` key (`Element`, `Component`, `Fragment`, `Expression`, `Template`, ...). If the template scan throws, astgen falls back to the frontmatter alone, recording `{ astroParse: true, message }` on `File.errors`.

Accepted losses: `<style>` blocks and HTML comments are dropped; a `<script>` whose `type` is not JavaScript (JSON-LD, a template) is dropped; the frontmatter (server) and client scripts (browser) share one `Program`; `.astro` files get no typemap entries.

## HTML templates: Alpine and Angular

A `.html` file is parsed only when its markup carries framework bindings: an attribute whose name starts with `x-`, `:`, `@`, `[`, `(` or `*`. A plain page yields no AST, custom elements and all. `htmlAst.js` reads the markup as a browser tokenizes it and re-emits what the bindings compute, with the same invariants as Svelte and Astro: absolute offsets into the original file (UTF-16 code units, as Babel counts them), stock Babel node types only.

The tokenizer follows HTML: a quote opens a quoted region only where an attribute value starts (in `<p don't>` the apostrophe is part of an attribute name), and a tag ends at the first `>` outside a quoted value. Comments (`<!--` to the first `-->` or `--!>`, with `<!-->` closed at once), bogus comments (`<!...>`, `<?...>`, a CDATA section outside SVG), and the text of `<script>`, `<style>`, `<textarea>`, `<title>`, `<xmp>`, `<iframe>`, `<noembed>` and `<noframes>` hold no tags, so a binding written inside one is never emitted. A raw-text element ends at `</name` followed by whitespace, `/` or `>`, `</script foo>` included. A tag the file ends inside is dropped. The scan is linear in the size of the file.

Attribute values are entity-decoded for parsing, with node offsets remapped to the raw source: named `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` (and the first four in capitals, or without a semicolon when no `=` or letter follows, as a browser decodes them), and numeric references. A reference outside Unicode or to a surrogate decodes to U+FFFD.

- **Alpine.** An inline `x-data="{ key: expr }"` becomes one `var key = expr;` per property; a named `x-data="search"` becomes `var search_data = search();`, a call the recognizers resolve to the `Alpine.data('search', ...)` callback (the `search_data` name is synthetic and has zero width in the source); `x-init` becomes its statements. An element with `x-html`, `x-bind:<attr>`/`:<attr>`, `x-text`, `x-model`, `x-show` or `x-for` becomes a JSX element whose attributes hold those expressions (`x-html="v"` -> `innerHTML={v}`); a bare name with no inline state reads the nearest named component's state (`search_data.highlighted`). An event handler (`@click`, `x-on:click`) is plain JavaScript: one expression, or a `SequenceExpression` of its statements (`open = !open; count++`). Alpine has no pipes, so `|` there is bitwise-or.
- **Angular.** A property binding `[prop]="expr"` becomes a JSX attribute that keeps its bracketed name, `[innerHTML]={expr}`: Angular sanitises every property binding, so downstream tooling must be able to tell it from a raw DOM write. A pipe is a call of the pipe - `caption() | safeHtml` is `safeHtml(caption())`, `x | translate:a:b` is `translate(x, a, b)` - so a pipe that bypasses the sanitiser is reached through its own `transform`. A pipe argument may be a conditional (`x | t:c ? 1 : 2` has one argument). Pipes nested in parentheses, call arguments (optional calls `user?.format(d | date)` included), arrays, objects, index expressions, conditionals, operator chains (`a | p || c`, `a * -(b | p:1)`, `k in (o | p:1)`), assignments (`v += a | p`) or other pipe arguments are lowered the same way. A pipe segment that is no name (`a | 0`) becomes a call of `__astgen_unparsed` over the piped value. A value with unbalanced brackets or quotes is not lowered. A two-way binding `[(ngModel)]="field"` keeps its raw value, which names the component field the control writes. An event binding `(click)="save(); close()"` is lowered like a property binding, or as a `SequenceExpression` of its statements. A structural directive's value is microsyntax, not an expression: `*ngFor="let item of items | async; let i = index; trackBy: byId"` emits the expressions `async(items)` and `byId`, `*ngIf="user$ | async as user; else loading"` emits `async(user$)` and `loading`, and `*ngTemplateOutlet="tpl; context: {$implicit: x}"` emits `tpl` and the context object; several expressions form a `SequenceExpression`, and `let` bindings and `as` aliases, which only name template locals, are left out. Interpolations (`{{ x }}`) are not lowered to expressions; they stay attribute text.
- **Elements.** An element with a binding always emits. In a file that carries bindings, an element also emits for its presence when it has any attribute or is a custom element (a hyphenated name other than those HTML reserves for SVG and MathML, such as `font-face`): plain attributes keep their literal values as `StringLiteral`s, so `<app-child html="fixed">` survives as an element even though nothing in it computes. `html`, `head`, `title`, `meta`, `link`, `base`, `script` and `style` never emit for their presence alone.

Very deep nesting (more than 64 levels of brackets or pipes around an argument-carrying pipe) is left to the JavaScript parser, so such a value may come out as `__astgen_unparsed`; the file and its other bindings are kept.

Accepted losses: element nesting and text content are not emitted (elements are flat, self-closing, in source order); inline Angular templates (`template:` strings in a component) are not parsed.

## Ember templates

A Glimmer template - a whole `.hbs` file, or a `<template>` block in a `.gjs`/`.gts` file - is no JavaScript, and its semantics are JavaScript's in a different syntax, so `emberAst.js` rewrites the file into TSX and Babel parses that. Every newline stays where it was: line numbers are the original file's, columns inside a template the rewritten text's. The AST JSON carries the rewritten text as `source`, which node offsets index; a consumer slices code from it instead of the file.

- A class body's template becomes the method `__glimmer_template() { return <>...</>; }`, any other one the function expression `(function __glimmer_template() {...})`, an `.hbs` file `export default function __glimmer_template() {...}`.
- `{{expr}}` is an expression container; `{{{expr}}}`, rendered unescaped, the element `<ember-raw innerHTML={expr} />`.
- `@name` is `this.args.name`; a helper is a call (`{{format-date @at "short"}}` -> `format_date(this.args.at, "short")`, named arguments one object literal); `if`/`unless` are conditionals, `array`/`hash` literals; an attribute value with mustaches in it a template literal.
- A component's `@arg={{v}}` is the attribute `arg={v}`; `<Foo::Bar>` is `<Foo.Bar>`.
- An element modifier `{{innerHtml this.snippet mode="raw"}}` is the spread attribute `{...innerHtml(undefined, [this.snippet], {"mode": "raw"})}`: a modifier function is called with the element, its positional and its named arguments.
- `{{#if}}`/`{{else if}}`/`{{else}}`/`{{#unless}}` are conditionals, `{{#each xs as |x i|}}` `xs.map((x, i) => ...)`, `{{#let v as |x|}}` a call of `(x) => ...` with `v`, any other block a call with a callback of its block params.

Accepted losses: `{{yield}}`, `{{outlet}}`, named blocks' names, `...attributes`, comments and a template's `<style>`/`<script>` are dropped.

## Type maps and worker sharding

With `--tsTypes` on (the default), astgen builds a TypeScript program over the project, resolves a checker, and for each file records the inferred type string of interesting nodes, keyed by node start offset:

```json
{
  "61": "(a: any, b: any) => any",
  "92": "number",
  "108": "(a: number, b: number) => number"
}
```

A `tsconfig.json` or `jsconfig.json` found at or above the source root shapes the program, and its root file names expand the parse set beyond what filename discovery found, so files referenced only through the config are still parsed. The config never overrides discovery's own rules, which matters most for a config without `include`, since that lists every file under its directory. A file in a directory discovery skips (one named in `ASTGEN_IGNORE_DIRS`, a default such as `e2e` or `examples`, a dot directory, `node_modules`) or with a name matching `ASTGEN_IGNORE_FILE_PATTERN` is neither parsed nor part of the program, and test and minified files are not parsed. Declaration files the config lists are still parsed and still give the program their types, although discovery skips them by default. A directory below the source root with its own `tsconfig.json` or `jsconfig.json` above a discovered file is a nested project (juice-shop's `frontend/`, a workspace package): its files are typed by a program built from that configuration, `references` followed as `tsc -b` follows them, and the root program leaves them to it. Both engines find the projects the same way, and a project's own compiler options, its `extends` chain included, win over astgen's defaults in both.

A type is written in full up to 4,096 characters. A longer one is written by its alias name where it has one, so Playwright's `expect` becomes `import("@playwright/test").Expect<{}>`. Where it has none, it is left out, as an unresolved type would be. Written out in full, that one type runs to 1.7 million characters, and the checker kept what it built for every place it was printed, which exhausted the heap after a few files.

Every package under `node_modules/@types` at or above the project is part of the program unless the project's config sets `types`. TypeScript 6 includes none of them by default, which would leave Node built-ins such as `node:fs`, `Buffer` and `process` typed `any`; astgen sets `types: ["*"]`, the behaviour of earlier TypeScript versions. Without a config, the packages are looked up from the source root, not from the directory astgen runs in.

The checker is single-threaded, so parallelism comes from sharding: files are dealt round-robin to workers, and each worker builds its own program over the full project file set before processing its shard. Cross-file resolution is therefore identical to the single-threaded path, with one cosmetic difference: a small number of inferred union types may print their members in a different order (`A | B` becomes `B | A`, semantically identical). Leave `ASTGEN_TYPE_WORKERS` unset for byte-identical output across machines; set it to `auto` or a number to trade that cosmetic reordering for a large speedup on big projects. If any worker fails, the run falls back to inline processing, which is safe because writes are idempotent.

## Native type maps (the default)

With `--tsTypes` on and `ASTGEN_TYPES` unset or empty (the default since 2.0.0), astgen runs `parsa js --types-only` once for the project and moves the `.typemap` files it wrote into the output directory, under the names astgen would have used. Babel still parses every file; only the type phase changes. The binary type checks with TypeScript 7's checker (typescript-go), in one process with one checker per CPU (at most 8, `ASTGEN_TYPE_WORKERS` to choose), and reads the same `ASTGEN_*` variables for discovery, so both sides see the same files. `ASTGEN_TYPES=ts6` chooses the TypeScript 6 path instead; `ASTGEN_TYPES=native` names the default explicitly.

What differs from the `ts6` path, on purpose:

- Union and object member order and the quote style of literal types follow TypeScript 7 (`"ADMIN" | "USER"` where TypeScript 6 wrote `"USER" | "ADMIN"`). The output does not depend on the checker count or on the run.
- A JavaScript function prints as its signature, not `typeof name`. A required CommonJS module that exports an object is written `typeof import("./m")` everywhere outside the module itself, where TypeScript 6 used the local name in some places (`typeof morgan`) and the structure in others; a module that exports a function or a class keeps its signature or `typeof Name`. A `this` at the top level of a CommonJS file is the module too, as in TypeScript 6 (TypeScript 7 says `typeof globalThis`).
- `paths` entries are resolved from `baseUrl`, as TypeScript 6 read them (TypeScript 7 takes them from the tsconfig's directory). A bare specifier resolved through `baseUrl` alone (`import "src/lib/x"`) is not typed: TypeScript 7 no longer resolves it, and emulating it with a `"*"` paths entry would make package types print through `node_modules` paths.
- Offsets count a leading byte order mark, like Babel's offsets do (TypeScript 6's keys did not, so keys and AST nodes did not join in such files).
- A file whose type collection runs past a budget (checker work, wall time or memory; the cdxgen shape of an untyped array reassigned in many `if` blocks is one) keeps the entries before the point it stopped and gets none after. The budgets are reported, never silent.

Fallback. When the binary cannot be found (`ASTGEN_NATIVE_BIN`, next to `astgen.js`, the `@appthreat/parsa-<os>-<cpu>` package, `PATH`), exits with an error, does not finish within the shared kill timeout (`ATOM_TIMEOUT`, then `ASTGEN_TIMEOUT`), or its type maps cannot be moved into the output, astgen writes the TypeScript 6 type maps instead, so a run always has types, and keeps nothing the failed binary wrote. Under the default it says so in one line on stderr (`parsa was not found ...; using TypeScript 6 for types.`), since an install without the optional platform package (`--omit=optional`, or a host npm has no package for) has no `parsa`; after an explicit `ASTGEN_TYPES=native` the line is a warning that names the setting. A plain `npm install` brings the platform package, so cdxgen, atom and their container images need no setting.

Budgets on the TypeScript 6 path. The TypeScript 6 checker cannot be cancelled inside its flow analysis, which grows exponentially on an untyped array reassigned in many `if` blocks (cdxgen's `scanOnePathInner`: 20 blocks take 12 s, 25 would take minutes), nor while it sets itself up for a bundle that redeclares the same names (minutes for a 10 MB bundle). So the TypeScript 6 type phase runs in a worker thread, one per `ASTGEN_TYPE_WORKERS` shard, and astgen stops the worker when a file takes longer than `ASTGEN_TYPE_FILE_TIMEOUT_MS` (60 s) or the program is not built within `ASTGEN_TYPE_PROGRAM_TIMEOUT_MS` (300 s). A file past its budget keeps its AST and gets no types, and a new worker types the files after it, with a fresh program that can order a few union members differently, as sharding does. A program past its budget leaves every file with its AST and no types. Each case adds a `{"kind":"type_budget"}` record to `astgen_manifest.jsonl` with the reason (`file-wall-time` or `program-wall-time`) and the file. A run inside its budgets writes the same type maps as before.

Large files. An AST takes far more heap than its source: Babel's AST of a 10 MB minified bundle needs about 1.3 GB, and its JSON is about 700 MB, longer than the largest string V8 can hold. astgen writes each AST's JSON in chunks (`lib/streamJson.js`) rather than as one string, with the same bytes `JSON.stringify` would give, so the length of the JSON never limits a file. When a file's AST would not fit in the heap astgen has left, astgen parses and writes that file in a child process started with a larger heap (`ASTGEN_LARGE_FILE_HEAP_MB`), so running out of memory ends the child, not astgen, and the file gets a `file_error` record instead.

Limits. Besides the per-file budgets, the binary caps the heap of the whole run (6,144 MB, or `ASTGEN_NATIVE_MEMORY_MB`), and astgen sets `GOMEMLIMIT` to the same figure unless it is already set. Past the cap the files being typed stop and the rest are not typed; each is reported. The cap is a backstop for projects too large for the machine, and which files were done by then depends on timing.

Every run with `--tsTypes` on appends one record to `astgen_manifest.jsonl` in the output directory, whatever engine ran: what was requested (`requested`: `native` or `ts6`) and how (`requestedBy`: `default` when `ASTGEN_TYPES` was unset or empty, `env` when it was set), which engine wrote the type maps (`engine`: `native` or `ts6`), the reason for a fallback when the requested engine did not run, and for a native run the TypeScript commit the binary was built from, the checker count, the tsconfig it used (and, for a run with nested projects, each program under `projects`), the files that hit a budget with the reason, the number of types it gave up on, and its warnings. The name ends in `.jsonl` because consumers read every `*.json` under the output as an AST. A consumer that needs to know which engine ran reads `engine` from this record; chen's jssrc2cpg does, and falls back to its own request only when astgen wrote no record (atom-parsetools 1.x writes none). A run with `--no-tsTypes` writes none either.

## Environment variables

| Variable                              | Default   | Purpose                                                                                                                                                                                                            |
| ------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ASTGEN_TYPE_WORKERS`                 | `1` (off) | Worker threads for the type-generation phase, or `auto` to derive from available CPUs.                                                                                                                             |
| `ASTGEN_TYPES`                        | `native`  | Which engine writes the `.typemap` files: `native` (the `parsa` binary, run once for the project) or `ts6` (TypeScript 6, in this process). Unset or empty means `native`; an unknown value warns and means `ts6`. |
| `ASTGEN_NATIVE_BIN`                   | unset     | Path of the native binary; otherwise next to `astgen.js`, then the platform package, then `PATH`.                                                                                                                  |
| `ASTGEN_INCLUDE_TEST_FILES`           | `false`   | When `true`, include test files in AST and type generation.                                                                                                                                                        |
| `ASTGEN_CONCURRENCY`                  | `10`      | Chunk size for the in-thread file loop; bounds peak memory between `gc()` passes.                                                                                                                                  |
| `ASTGEN_INCLUDE_NODE_MODULES_BUNDLES` | `false`   | When `true`, parse bundled entrypoints inside `node_modules`.                                                                                                                                                      |
| `ASTGEN_INCLUDE_MINIFIED`             | `false`   | When `true`, parse minified files (`*.min.js`) in the project's own tree.                                                                                                                                          |
| `ASTGEN_IGNORE_DIRS`                  | unset     | Directories to ignore; setting it without `node_modules` also enables bundle parsing.                                                                                                                              |
| `ASTGEN_IGNORE_FILE_PATTERN`          | unset     | Regex of file names to exclude from parsing and from the tsconfig program, on both engines.                                                                                                                        |

## Output and the version contract

Each source file becomes `<output>/<relative-path>.json` with the shape `{"fullName", "relativeName", "ast"}`, and each type-mapped file also gets `<relative-path>.typemap`. See [Output Formats](OUTPUT_FORMATS.md).

`astgen --version` prints the AST format version (currently 4.9.0). It is not decorative: downstream frontends such as chen's `jssrc2cpg` fold it into their parse-cache fingerprint, so it must be bumped whenever the emitted AST or type shape changes. A stale version number means stale cached parses get silently reused, which is the one bug this contract exists to prevent.
