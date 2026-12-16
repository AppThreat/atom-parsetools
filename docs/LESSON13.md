# Lesson 13: Astro and Ember: the rewritten-source trick

## Learning Objective

Read the ASTs astgen emits for `.astro` components and `.hbs`/`.gjs`/`.gts` Glimmer templates, and understand the one idea both rely on: a template that is not JavaScript is rewritten into JavaScript-shaped text, and the offsets point where the consumer must look.

## Pre-requisites

```text
Node.js >= 22 or Bun
astgen from @appthreat/atom-parsetools 2.x
```

## Astro

An `.astro` component has a frontmatter (a fenced JS/TS block), then a template. astgen parses the frontmatter's statements as ordinary top-level statements, then re-emits the template as one `JSXFragment` appended after them, so the template renders after the frontmatter ran. Each fragment carries `astroKind: "Template"` on the node, and frontmatter-derived nodes are the plain Babel ones, so a consumer tells the two phases apart by that key.

Save this component and run:

```astro
---
const { title } = Astro.props;
---
<article set:html={title}></article>
```

```shell
node astgen.js -i . -o /tmp/out -t js --tsTypes false
```

The record's `program.body` holds the `const { title } = Astro.props;` declaration first, then the `ExpressionStatement` whose expression is the `JSXFragment` with `astroKind: "Template"`. Namespaced directives keep their namespaced form: `set:html={title}` is a `JSXAttribute` named by the `JSXNamespacedName` `set:html`, exactly as `class:list`, `client:load` and `define:vars` keep theirs. The shorthand `{title}` becomes `title={title}`, and `{...rest}` a `JSXSpreadAttribute`. Offsets are Babel's (UTF-16 code units) and point into the original file, so slicing `code` from disk works without the rewrite.

`Astro.url`, `Astro.params` and `Astro.cookies` reads are what the recognizers consume; atom tags them as sources and `set:html={x}` as a markup sink.

## Ember

A Glimmer template, a whole `.hbs` file or a `<template>` block in a `.gjs`/`.gts` file, is no JavaScript, and its semantics are JavaScript's in a different syntax. `emberAst.js` rewrites the file into TSX and lets Babel parse that:

- a class body's template becomes the method `__glimmer_template() { return <>...</>; }`,
- any other template becomes the function expression `(function __glimmer_template() {...})`,
- an `.hbs` file becomes `export default function __glimmer_template() {...}`.

```gjs
import Component from '@glimmer/component';
export default class Hello extends Component {
  msg = 'world';
  <template><p>{{this.msg}}</p></template>
}
```

```shell
node astgen.js -i . -o /tmp/out -t js --tsTypes false
```

The record for this file carries `source`: the rewritten text the AST offsets index. That is the difference from every other frontend, and the invariant to remember: **Ember offsets index the rewritten text, not the file on disk.** A consumer slices `code` from the record's `source` field, never from the file. Every newline stays where it was, so line numbers are the original file's; columns inside a template are the rewritten text's. `{{expr}}` is a `JSXExpressionContainer`, `{{{expr}}}` (rendered unescaped) is the element `<ember-raw innerHTML={expr} />`, and modifier spreads and `@arg={{v}}` bindings become ordinary JSX attributes of the rewritten markup.

## Where to go next

[Lesson 2](LESSON2.md) shows how the type maps of these files are produced and read.
