# Lesson 12: HTML templates: Alpine and Angular

## Learning Objective

Understand when `htmlAst.js` emits an AST for an `.html` file, how Alpine and Angular bindings are lowered to standard Babel nodes, and what a consumer must know about offsets, sanitisation boundaries and accepted losses.

## Pre-requisites

```text
Node.js >= 22 or Bun
astgen from @appthreat/atom-parsetools 2.0.6 or later
```

## When a page produces an AST

A `.html` file is parsed only when its markup carries a framework binding: an attribute whose name starts with `x-`, `:`, `@`, `[`, `(` or `*`. A plain page yields no AST, custom elements and all; a binding anywhere in the file turns every binding-bearing element into JSX. The reader tokenizes like a browser, not like a regex: a quote opens a quoted region only where an attribute value starts, comments and the raw text of `script`, `style`, `textarea` and friends hold no tags, and a tag the file ends inside is dropped. Attribute values are entity-decoded for parsing, with node offsets remapped to the raw source, so offsets are absolute positions into the file as it exists on disk (UTF-16 code units, as Babel counts them).

## Run it

Save this page and run astgen over it with types off (the bindings are what matters here):

```html
<div x-data="{ open: false }" @click="open = !open">
  <span [innerHTML]="caption() | safeHtml"></span>
  <p [title]="user?.format(d | date)"></p>
  <input [(ngModel)]="field" />
  <li *ngFor="let item of items | async; let i = index; trackBy: byId"></li>
  <app-child html="fixed"></app-child>
</div>
```

```shell
node astgen.js -i . -o /tmp/out -t js --tsTypes false
```

The emitted `Program` holds one synthetic state declaration and one `JSXFragment`. Reading the fragment back (offsets slice the original file):

```text
var open = false

<div @click>      => open = !open
<span [innerHTML]> => safeHtml(caption())
<p [title]>        => user?.format?.(date(d))
<input [(ngModel)]> => "field"            (a StringLiteral: the raw value is kept)
<li *ngFor>        => async(items); byId
<app-child html>   => "fixed"             (a StringLiteral: presence, not computation)
```

## What each framework binding becomes

**Alpine.** An inline `x-data="{ key: expr }"` becomes one `var key = expr;` per property; a named `x-data="search"` becomes `var search_data = search();`, a call the recognizers resolve to the `Alpine.data('search', ...)` callback. An element with `x-html` becomes an `innerHTML` write, `x-show`/`x-model`/`x-bind` become attributes on the JSX element. An event handler (`@click`, `x-on:click`) is plain JavaScript: one expression, or a `SequenceExpression` of its statements. Alpine has no pipes, so `|` in an Alpine binding is bitwise-or, exactly as the language defines it.

**Angular.** A pipe is a call of the pipe: `caption() | safeHtml` becomes `safeHtml(caption())`, `x | translate:a:b` becomes `translate(x, a, b)`. Pipes lower wherever they sit: inside optional calls (`user?.format(d | date)` becomes `user?.format?.(date(d))`), inside conditionals, arrays, operator chains, and other pipes' arguments. A structural directive's value is microsyntax, not an expression: `*ngFor="let item of items | async; let i = index; trackBy: byId"` emits `async(items)` and `byId`; the `let` bindings and `as` aliases, which only name template locals, are left out. A two-way binding `[(ngModel)]="field"` keeps its raw value as a string, which names the component field the control writes.

**Elements.** In a file that carries bindings, an element also emits for its presence when it has any attribute or is a custom element (a hyphenated name), with plain attributes kept as string literals, so `<app-child html="fixed">` survives even though nothing in it computes.

## The sanitisation boundary a consumer must respect

`[innerHTML]="..."` is a bracketed property binding: Angular sanitises every property binding, so the emitted `innerHTML={...}` attribute is not a raw DOM write. Downstream security tooling must tell the two apart, and the distinction is the bracket in the name. A pipe that bypasses the sanitiser (`safeHtml` above) is reached through its own `transform`, which is exactly why the pipe lowers to a call of the pipe.

## Accepted losses

Element nesting and text content are not emitted: elements are flat, self-closing, in source order. Inline Angular templates (`template:` strings inside a component decorator) are not parsed; only `.html` files are. Very deep nesting around an argument-carrying pipe (more than 64 levels of brackets or pipes) is left to the JavaScript parser and may come out as `__astgen_unparsed`, with the file and its other bindings kept. Interpolations (`{{ x }}`) stay attribute text and are not lowered.

## Where to go next

[Lesson 13](LESSON13.md) covers the other template frontends: Astro components and Ember Glimmer templates.
