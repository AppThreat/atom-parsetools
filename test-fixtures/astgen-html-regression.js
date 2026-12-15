// HTML template regression tests for astgen: Alpine pages and Angular templates.
//
// astgen lowers an Alpine `.html` page to stock Babel AST: an inline x-data
// object's properties become one variable each, a named x-data becomes a call
// of that name, x-init becomes its statements, and elements with x-html /
// x-bind:* / x-text become JSX elements whose attribute values are the
// directive expressions (see htmlAst.js). The contract these tests pin:
//
//   1. Every emitted node's [start, end) is an absolute offset into the
//      original `.html` file, counted in UTF-16 units, and `loc` agrees with
//      it; every identifier slices to its own (entity-decoded) name.
//   2. Every emitted node `type` is a stock Babel node type.
//   3. The shapes downstream relies on: the inline object's property value is
//      the original expression at its own offsets; x-init is an expression
//      statement; x-html lowers to a JSXAttribute whose name is innerHTML and
//      whose value is the directive's expression; x-bind:href to href.
//   4. A page without Alpine directives or Angular bindings is dropped (null),
//      custom elements and all.
//   5. Angular: a property binding keeps its bracketed name and an expression
//      value; a pipe is a call of the pipe with the piped value first and the
//      pipe arguments after it, each at its own offsets (whitespace around the
//      segments included); `||` is no pipe; a two-way binding keeps its raw
//      value; nothing but the bindings is emitted.
//   6. Pipes nested in parens/calls/arrays/objects/conditionals, pipe
//      arguments and operator chains are lowered; single-quoted values keep
//      their offsets; entities are decoded with exact offsets.
//   7. The markup is tokenized as a browser does: bindings in comments, bogus
//      comments, CDATA and raw-text elements emit nothing, and a quote opens a
//      quoted region only as an attribute value.
//   8. Elements with only plain/event/structural/unquoted attributes emit too
//      (presence), and no element is fabricated from script text, attribute
//      value substrings, or a prefixed attribute name.
//   9. Structural directives emit the expressions of their microsyntax;
//      Alpine event handlers are plain JavaScript statements.
//  10. Adversarial nesting degrades to `__astgen_unparsed` and never drops the
//      file.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseHtmlFile } from "../htmlAst.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixture = join(__dirname, "projects", "alpine-precision", "index.html");
const code = readFileSync(fixture, "utf-8");

let babelTypes = null;
try {
  babelTypes = new Set(
    Object.keys((await import("@babel/types")).VISITOR_KEYS)
  );
} catch {
  console.warn(
    "@babel/types not resolvable; skipping the node-type vocabulary check"
  );
}

const ast = parseHtmlFile(fixture, code);
assert.ok(ast, "the Alpine page parses");

const walk = (node, fn) => {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, fn);
    return;
  }
  if (!node || typeof node !== "object") return;
  fn(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range") continue;
    walk(node[key], fn);
  }
};

const lineStarts = [0];
for (let i = 0; i < code.length; i++)
  if (code[i] === "\n") lineStarts.push(i + 1);

walk(ast, (node) => {
  if (typeof node.start === "number" && typeof node.end === "number") {
    assert.ok(
      node.start >= 0 && node.end <= code.length,
      "offsets are inside the file"
    );
    assert.ok(node.end >= node.start, "end is not before start");
    if (node.loc) {
      assert.equal(
        node.loc.start.index,
        node.start,
        "loc.start.index agrees with start"
      );
      assert.equal(
        node.loc.end.index,
        node.end,
        "loc.end.index agrees with end"
      );
    }
  }
  if (babelTypes && node.type) {
    assert.ok(babelTypes.has(node.type), `stock Babel node type: ${node.type}`);
  }
});

const body = ast.program.body;

// the inline object's property: `var fragment = decodeURIComponent(...)`
const fragment = body.find(
  (s) =>
    s.type === "VariableDeclaration" &&
    s.declarations[0]?.id?.name === "fragment"
);
assert.ok(fragment, "the inline x-data object's property becomes a variable");
assert.equal(
  fragment.declarations[0].init.type,
  "CallExpression",
  "the property's value is the original call"
);
assert.equal(
  code.slice(
    fragment.declarations[0].init.start,
    fragment.declarations[0].init.end
  ),
  "decodeURIComponent(location.hash.slice(1))",
  "the value's offsets select its own source text"
);

// x-init is an expression statement at its own offsets
const init = body.find(
  (s) =>
    s.type === "ExpressionStatement" &&
    s.expression.type === "AssignmentExpression"
);
assert.ok(init, "x-init becomes an assignment statement");
assert.equal(
  code.slice(init.start, init.end),
  "next = new URLSearchParams(location.search).get('next') ?? '/'",
  "the x-init statement keeps its source text"
);

// a named x-data becomes a call of that name
const named = body.find(
  (s) =>
    s.type === "VariableDeclaration" &&
    s.declarations[0]?.id?.name === "search_data"
);
assert.ok(named, "a named x-data becomes <name>_data");
assert.equal(named.declarations[0].init.type, "CallExpression");

// the JSX elements: x-html -> innerHTML, x-bind:href -> href
const exprStmt = body.find(
  (s) => s.type === "ExpressionStatement" && s.expression.type === "JSXFragment"
);
assert.ok(exprStmt, "the lowered elements form one JSX fragment");
const elements = exprStmt.expression.children;
const byAttr = (name) =>
  elements.filter((el) =>
    el.openingElement.attributes.some((a) => a.name.name === name)
  );
assert.equal(byAttr("innerHTML").length, 3, "three x-html elements");
assert.equal(byAttr("href").length, 1, "x-bind:href becomes href");
assert.equal(byAttr("x-text").length, 1, "x-text keeps its own name");

// a page without directives stays unparsed, custom elements and reserved
// SVG/MathML names included; `@` in a value is no Alpine attribute
for (const page of [
  "<html><body><p>plain</p></body></html>",
  "<!doctype html><html><body><my-widget></my-widget></body></html>",
  '<site-header title="Home"></site-header><svg><font-face></font-face></svg>',
  '<a href="mailto:x@y.z">mail</a>'
]) {
  assert.equal(
    parseHtmlFile("x.html", page),
    null,
    `no binding -> no AST: ${page}`
  );
}

// Angular templates
const ngFixture = join(
  __dirname,
  "projects",
  "angular-template",
  "embed.component.html"
);
const ngCode = readFileSync(ngFixture, "utf-8");
const ngAst = parseHtmlFile(ngFixture, ngCode);
assert.ok(ngAst, "an Angular template parses");
walk(ngAst, (node) => {
  if (typeof node.start === "number" && node.loc) {
    assert.equal(
      node.loc.start.index,
      node.start,
      "loc.start.index agrees with start"
    );
    assert.equal(node.loc.end.index, node.end, "loc.end.index agrees with end");
  }
  if (node.type === "Identifier" && node.end > node.start) {
    assert.equal(
      ngCode.slice(node.start, node.end),
      node.name,
      `identifier ${node.name} at its offsets`
    );
  }
  if (babelTypes && node.type) {
    assert.ok(babelTypes.has(node.type), `stock Babel node type: ${node.type}`);
  }
});
const ngBody = ngAst.program.body;
assert.equal(ngBody.length, 1, "only the bindings' JSX fragment is emitted");
const ngAttrs = ngBody[0].expression.children.flatMap(
  (el) => el.openingElement.attributes
);
const ngAttr = (name) => ngAttrs.filter((a) => a.name.name === name);

const [captionHtml, noteHtml] = ngAttr("[innerHTML]");
assert.ok(captionHtml && noteHtml, "[innerHTML] keeps its brackets");
const piped = captionHtml.value.expression;
assert.equal(piped.type, "CallExpression", "a pipe is a call");
assert.equal(piped.callee.name, "safeHtml", "of the pipe");
assert.equal(
  ngCode.slice(piped.arguments[0].start, piped.arguments[0].end),
  "caption()",
  "the piped value first"
);
assert.equal(
  noteHtml.value.expression.type,
  "Identifier",
  "an unpiped value stays itself"
);

const title = ngAttr("[title]")[0].value.expression;
assert.equal(title.callee.name, "translate");
assert.deepEqual(
  title.arguments.map((a) => ngCode.slice(a.start, a.end)),
  ["label", "{ name: who }", "'x'"],
  "pipe arguments follow the piped value, trimmed, at their own offsets"
);

const cls = ngAttr("[class.active]")[0].value.expression;
assert.equal(cls.type, "LogicalExpression", "`||` is an operator, not a pipe");

const twoWay = ngAttr("[(ngModel)]")[0];
assert.equal(
  twoWay.value.type,
  "StringLiteral",
  "a two-way binding keeps its raw value"
);
assert.equal(twoWay.value.value, "term");

// pipes nested in brackets, single-quoted values, comments
{
  const dir = join(__dirname, "projects", "html-templates");
  const src = readFileSync(join(dir, "bindings.html"), "utf-8");
  const a = parseHtmlFile(join(dir, "bindings.html"), src);
  assert.ok(a, "bindings fixture parses");
  const els = [];
  walk(a, (n) => n.openingElement && els.push(n));
  const exprs = els
    .map((e) => e.openingElement.attributes[0]?.value?.expression)
    .filter(Boolean);
  assert.equal(
    exprs.length,
    13,
    "commented bindings (lines 13, 15) emit nothing; the other 13 do"
  );
  // line 2: pipe with an argument inside parentheses is a call, not a bitwise-or
  assert.equal(exprs[1].type, "CallExpression");
  assert.equal(exprs[1].callee.name, "trustHtml");
  assert.deepEqual(
    exprs[1].arguments.map((x) => src.slice(x.start, x.end)),
    ["note", "mode"],
    "paren-wrapped pipe with argument: piped value first, argument second"
  );
  // line 3: pipe inside a call argument
  assert.equal(exprs[2].type, "CallExpression");
  assert.equal(exprs[2].callee.name, "wrap");
  assert.equal(
    exprs[2].arguments[0].type,
    "CallExpression",
    "nested pipe lowered inside wrap(...)"
  );
  assert.equal(exprs[2].arguments[0].callee.name, "trustHtml");
  // line 4: pipe inside an array
  assert.equal(exprs[3].type, "ArrayExpression");
  assert.equal(
    exprs[3].elements[0].type,
    "CallExpression",
    "pipe lowered inside array literal"
  );
  // line 5: pipe as a pipe argument
  assert.equal(
    exprs[4].arguments[1].type,
    "CallExpression",
    "pipe lowered in pipe argument"
  );
  assert.equal(exprs[4].arguments[1].callee.name, "p2");
  // line 6: logical-or stays logical
  assert.equal(exprs[5].type, "LogicalExpression");
  assert.equal(exprs[5].operator, "||");
  // line 7: pipe inside a string literal is not a separator
  assert.equal(exprs[6].callee.name, "uppercase");
  assert.equal(exprs[6].arguments[0].type, "StringLiteral");
  // line 8: pipe in a ternary branch
  assert.equal(exprs[7].type, "ConditionalExpression");
  assert.equal(
    exprs[7].consequent.type,
    "CallExpression",
    "pipe lowered in ternary branch"
  );
  // lines 9-12: single-quoted values keep their own offsets (not the attr name's)
  assert.equal(
    src.slice(exprs[8].start, exprs[8].end),
    "label()",
    "single-quoted Angular binding offsets"
  );
  assert.equal(
    src.slice(exprs[9].start, exprs[9].end),
    "msg",
    "single-quoted x-html offsets"
  );
  assert.equal(
    src.slice(exprs[10].start, exprs[10].end),
    "go()",
    "single-quoted event offsets"
  );
  assert.equal(
    src.slice(exprs[11].start, exprs[11].end),
    "show",
    "single-quoted structural offsets"
  );
  // line 17: the real binding after the comments still parses
  assert.equal(exprs[12].callee.name, "real");
}

// elements with no directive-shaped attribute, in a file that carries bindings
{
  const dir = join(__dirname, "projects", "html-templates");
  const src = readFileSync(join(dir, "elements.html"), "utf-8");
  const a = parseHtmlFile(join(dir, "elements.html"), src);
  assert.ok(a, "elements fixture parses");
  const names = [];
  walk(a, (n) => n.openingElement && names.push(n.openingElement.name.name));
  assert.deepEqual(
    [...names].sort(),
    [
      "app-anim",
      "app-bound",
      "app-event",
      "app-interp",
      "app-nested",
      "app-noattr",
      "app-plainattr",
      "app-selfclose",
      "app-static",
      "app-struct",
      "app-unquoted",
      "div"
    ],
    "every element form emits: static, event, structural, interpolation, unquoted, animation, self-closing, nested, bare"
  );
}

// unterminated comment runs to EOF
{
  const dir = join(__dirname, "projects", "html-templates");
  const src = readFileSync(join(dir, "unterminated.html"), "utf-8");
  const a = parseHtmlFile(join(dir, "unterminated.html"), src);
  const names = [];
  walk(a, (n) => n.openingElement && names.push(n.openingElement.name.name));
  assert.deepEqual(
    names,
    ["p"],
    "only the binding before the unterminated comment emits"
  );
}

// fake tags: script strings, attr-value substrings, prefixed names, entities
{
  const dir = join(__dirname, "projects", "html-templates");
  const src = readFileSync(join(dir, "fake.html"), "utf-8");
  const a = parseHtmlFile(join(dir, "fake.html"), src);
  assert.ok(a, "fake-tags fixture parses");
  const attrs = [];
  walk(a, (n) => {
    if (n.openingElement)
      for (const at of n.openingElement.attributes) attrs.push(at.name.name);
  });
  assert.ok(
    !attrs.includes("innerHTML"),
    "no innerHTML from a script string, a title substring, or data-x-html"
  );
  assert.ok(
    attrs.includes("data-x-html"),
    "data-x-html stays a plain attribute"
  );
  const exprs = [];
  walk(
    a,
    (n) =>
      n.openingElement &&
      n.openingElement.attributes.forEach(
        (at) => at.value?.expression && exprs.push(at.value.expression)
      )
  );
  assert.ok(
    exprs.some((e) => e.type === "LogicalExpression" && e.operator === "&&"),
    "entity-encoded && parses as a logical expression"
  );
}

// pipe precedence tails, textual fallback shapes, entity offsets, comment and
// script interplay, standalone event/structural bindings, emission discipline
{
  const dir = join(__dirname, "projects", "html-templates");
  const elementsOf = (name) => {
    const src = readFileSync(join(dir, name), "utf-8");
    const a = parseHtmlFile(join(dir, name), src);
    const els = [];
    if (a) walk(a, (n) => n.openingElement && els.push(n));
    return { src, a, els };
  };
  const exprsOf = (els) =>
    els.flatMap((e) =>
      e.openingElement.attributes
        .map((at) => at.value?.expression)
        .filter(Boolean)
    );

  // `a | uppercase || c`: the pipe binds first, the logical-or continues over its result
  const rev = elementsOf("precedence.html");
  const revExprs = exprsOf(rev.els);
  assert.equal(
    revExprs[0].type,
    "LogicalExpression",
    "pipe tail: logical-or over the piped call"
  );
  assert.equal(
    revExprs[0].left.type,
    "CallExpression",
    "pipe tail: left is the pipe call"
  );
  assert.equal(revExprs[0].left.callee.name, "uppercase");
  // `a && (x | p:a)`: binary fallback, not a fabricated call on `a &&`
  assert.equal(revExprs[1].type, "LogicalExpression");
  assert.equal(
    revExprs[1].right.type,
    "CallExpression",
    "binary fallback lowers the pipe side"
  );
  assert.equal(revExprs[1].right.callee.name, "p");
  // `c ? a ?? (x | p:a) : y`: ?? does not consume the ternary colon
  assert.equal(revExprs[2].type, "ConditionalExpression");
  assert.equal(
    revExprs[2].consequent.type,
    "LogicalExpression",
    "?? branch keeps its operator"
  );
  assert.equal(revExprs[2].consequent.right.callee.name, "p");
  // object fallback: per-property spans and computed keys
  const obj = revExprs[3];
  assert.equal(obj.type, "ObjectExpression");
  assert.equal(
    rev.src.slice(obj.properties[0].start, obj.properties[0].end),
    "k: x | p:a",
    "property span is its own"
  );
  assert.equal(obj.properties[0].value.callee.name, "p");
  const computed = revExprs[4];
  assert.equal(computed.properties[0].computed, true, "computed key flagged");
  assert.equal(
    computed.properties[0].key.callee.name,
    "p",
    "computed key lowered"
  );
  // member chain over a bracket group
  assert.equal(revExprs[5].type, "MemberExpression");
  assert.equal(
    revExprs[5].property.callee.name,
    "p",
    "pipe lowered inside the index"
  );
  // escaped backslash before the closing quote does not swallow the string
  assert.equal(
    revExprs[6].type,
    "CallExpression",
    "escaped-backslash string still pipes"
  );
  // entity offsets: the right operand slices to itself in the raw source
  assert.equal(
    revExprs[7].type,
    "LogicalExpression",
    "entity-encoded && parses"
  );
  assert.equal(
    rev.src.slice(revExprs[7].right.start, revExprs[7].right.end),
    "b",
    "operand offsets survive decoding"
  );
  // (the &#999999999; title above must not throw - reaching this line proves it)
  // event sequence + @click shorthand
  assert.equal(
    revExprs[8].type,
    "SequenceExpression",
    "two event statements sequence"
  );
  const atClick = rev.els.find((e) =>
    e.openingElement.attributes.some((at) => at.name.name === "@click")
  );
  assert.ok(atClick, "@click emits an element");
  assert.equal(
    atClick.openingElement.attributes[0].value.expression.callee.name,
    "go",
    "@click keeps its expression (Alpine semantics)"
  );
  // attribute order is source order, valueless attributes present
  const appX = rev.els.find((e) => e.openingElement.name.name === "app-x");
  assert.deepEqual(
    appX.openingElement.attributes.map((at) => at.name.name),
    ["html", "[title]", "class", "disabled"],
    "attributes keep source order, valueless included"
  );

  // standalone (click)/*ngIf on a non-custom element qualify the file on their own
  const solo = elementsOf("standalone.html");
  assert.equal(
    solo.els.length,
    2,
    "event-only and structural-only files emit their elements"
  );
  assert.equal(exprsOf(solo.els)[0].callee.name, "go");

  // shadow interplay: comments, script strings and attribute values do not eat real bindings
  const shadow = elementsOf("shadow.html");
  const shadowCallees = exprsOf(shadow.els).map((e) => e.callee?.name);
  assert.deepEqual(
    shadowCallees,
    ["real", "also", "kept", "after"],
    "every real binding survives its neighbours"
  );

  // a realistic page: structural/metadata tags never become elements, x-data still lowers
  const page = elementsOf("page.html");
  assert.deepEqual(
    page.els,
    [],
    "no html/head/title/meta/script/p elements from a plain Alpine page"
  );
  assert.ok(
    page.a?.program.body.some(
      (s) =>
        s.type === "VariableDeclaration" && s.declarations[0]?.id?.name === "a"
    ),
    "inline x-data still becomes a variable"
  );
}

// Offsets of every node of every fixture: inside the file, `loc` in agreement,
// inside the parent, and every real identifier slicing to its own name once
// entities are decoded. The synthetic names (`__astgen_unparsed` stand-ins and
// zero-width `<name>_data` scopes) are exempt from the name check only.
const decodeEntities = (s) =>
  s.replace(
    /&(?:#([xX][0-9a-fA-F]+|\d+);?|(amp|lt|gt|quot|AMP|LT|GT|QUOT)(?:;|(?![=A-Za-z0-9]))|(apos);)/g,
    (m, num, named, apos) => {
      if (num) {
        const c = /^[xX]/.test(num)
          ? parseInt(num.slice(1), 16)
          : parseInt(num, 10);
        return c > 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff)
          ? String.fromCodePoint(c)
          : "�";
      }
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[
        (named ?? apos).toLowerCase()
      ];
    }
  );
const fileLineStarts = (src) => {
  const st = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") st.push(i + 1);
  return st;
};
const checkOffsets = (src, ast, label) => {
  if (!ast) return;
  const st = fileLineStarts(src);
  const lineOf = (o) => {
    let l = 0;
    while (l + 1 < st.length && st[l + 1] <= o) l++;
    return l;
  };
  const visit = (node, parent) => {
    if (Array.isArray(node)) return node.forEach((c) => visit(c, parent));
    if (!node || typeof node !== "object") return;
    if (typeof node.start === "number") {
      const where = `${label}: ${node.type}@${node.start}-${node.end}`;
      assert.ok(
        node.start >= 0 && node.end <= src.length && node.end >= node.start,
        `range ${where}`
      );
      assert.equal(node.loc.start.index, node.start, `loc.start ${where}`);
      assert.equal(node.loc.end.index, node.end, `loc.end ${where}`);
      assert.equal(
        node.loc.start.line,
        lineOf(node.start) + 1,
        `loc line ${where}`
      );
      assert.equal(
        node.loc.start.column,
        node.start - st[lineOf(node.start)],
        `loc column ${where}`
      );
      if (
        parent &&
        parent.type !== "Program" &&
        typeof parent.start === "number"
      ) {
        assert.ok(
          node.start >= parent.start && node.end <= parent.end,
          `inside its parent ${where}`
        );
      }
      if (
        node.type === "Identifier" &&
        node.end > node.start &&
        node.name !== "__astgen_unparsed"
      ) {
        assert.equal(
          decodeEntities(src.slice(node.start, node.end)),
          node.name,
          `name ${where}`
        );
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range" || key === "extra") continue;
      visit(node[key], node.type ? node : parent);
    }
  };
  visit(ast, null);
};
const templatesDir = join(__dirname, "projects", "html-templates");
const parseTemplate = (name) => {
  const src = readFileSync(join(templatesDir, name), "utf-8");
  const a = parseHtmlFile(join(templatesDir, name), src);
  checkOffsets(src, a, name);
  const els = [];
  if (a) walk(a, (n) => n.openingElement && els.push(n));
  const attrs = els.flatMap((e) => e.openingElement.attributes);
  return {
    src,
    a,
    els,
    attrs,
    exprs: attrs.map((at) => at.value?.expression).filter(Boolean)
  };
};
for (const name of [
  "alpine-events.html",
  "bindings.html",
  "elements.html",
  "entities.html",
  "fake.html",
  "fallbacks.html",
  "page.html",
  "precedence.html",
  "shadow.html",
  "standalone.html",
  "structural.html",
  "tokenizer.html",
  "unterminated.html"
]) {
  parseTemplate(name);
}
checkOffsets(code, ast, "alpine-precision/index.html");
checkOffsets(ngCode, ngAst, "angular-template/embed.component.html");

// entities: astral references, legacy references without a semicolon, uppercase names
{
  const t = parseTemplate("entities.html");
  const slice = (n) => t.src.slice(n.start, n.end);
  const [thumbs, astral, legacy, upper, notLegacy] = t.exprs;
  assert.equal(thumbs.type, "BinaryExpression");
  assert.equal(
    slice(thumbs.left),
    "'&#x1F44D; '",
    "string after an astral entity keeps its span"
  );
  assert.equal(thumbs.left.value, "\u{1F44D} ", "astral entity decoded");
  assert.equal(thumbs.right.callee.name, "translate");
  assert.equal(
    slice(thumbs.right.arguments[0]),
    "name",
    "operand after an astral entity keeps its offsets"
  );
  assert.equal(
    slice(astral.arguments[0].arguments[1]),
    "zz",
    "argument after an astral entity keeps its offsets"
  );
  assert.equal(
    legacy.arguments[0].operator,
    "&",
    "`&amp b` decodes without a semicolon"
  );
  assert.equal(slice(legacy.arguments[0].right), "b");
  assert.equal(upper.arguments[0].operator, "&&", "`&AMP;` decodes");
  assert.equal(
    notLegacy.arguments[0].value,
    "&amp=x",
    "`&amp=` stays as written"
  );
  const named = t.a.program.body.find(
    (s) => s.declarations?.[0]?.id?.name === "abc_data"
  );
  assert.ok(named, "an x-data name spelled with an entity is decoded");
  assert.equal(
    slice(named.declarations[0].init.callee),
    "&#x61;bc",
    "its callee spans its raw spelling"
  );
}

// tokenizer: quotes only open values, comments and raw text hide markup
{
  const t = parseTemplate("tokenizer.html");
  const names = t.attrs.map((a) => a.name.name);
  for (const evil of ["[innerHTML]"]) {
    assert.ok(
      !names.includes(evil),
      "no binding from a comment, bogus comment, CDATA or raw text"
    );
  }
  assert.deepEqual(
    t.exprs.map((e) => e.name),
    ["ok1", "ok2", "ok3", "ok4", "ok5", "ok6", "ok7"],
    "every real binding survives apostrophes, quoted `>`, `</script foo>` and `<!-->`"
  );
}

// textual fallbacks: conditional pipe arguments, optional chains, non-null,
// compound assignment, unary signs, `in`/`instanceof`, a non-identifier pipe
{
  const t = parseTemplate("fallbacks.html");
  const slice = (n) => t.src.slice(n.start, n.end);
  const [
    condArg,
    optCall,
    nonNull,
    compound,
    unaryMinus,
    inOp,
    instanceOf,
    notPipe,
    assign,
    callFallback,
    arrayFallback,
    unaryNot,
    escaped,
    minusMinus,
    optIndex,
    assignGroup
  ] = t.exprs;
  assert.equal(condArg.callee.name, "t");
  assert.equal(
    condArg.arguments.length,
    2,
    "a conditional pipe argument is one argument"
  );
  assert.equal(condArg.arguments[1].type, "ConditionalExpression");
  assert.equal(
    optCall.type,
    "OptionalCallExpression",
    "an optional-chain callee keeps its chain"
  );
  assert.equal(slice(optCall.callee), "user?.format");
  assert.equal(optCall.arguments[0].callee.name, "date");
  assert.equal(
    nonNull.type,
    "TSNonNullExpression",
    "a trailing `!` is a non-null assertion"
  );
  assert.equal(nonNull.expression.arguments[0].callee.name, "p");
  assert.equal(compound.type, "AssignmentExpression");
  assert.equal(
    compound.operator,
    "+=",
    "a compound assignment keeps its operator"
  );
  assert.equal(slice(compound.left), "v");
  assert.equal(compound.right.callee.name, "p");
  assert.equal(unaryMinus.operator, "*", "a unary minus is no binary operator");
  assert.equal(unaryMinus.right.type, "UnaryExpression");
  assert.equal(unaryMinus.right.argument.callee.name, "p");
  assert.equal(inOp.operator, "in");
  assert.equal(inOp.right.callee.name, "p");
  assert.equal(instanceOf.operator, "instanceof");
  assert.equal(instanceOf.left.callee.name, "p");
  assert.equal(
    notPipe.type,
    "CallExpression",
    "a pipe that is no name keeps the value"
  );
  assert.equal(
    notPipe.callee.name,
    "__astgen_unparsed",
    "and marks the pipe unparsed"
  );
  assert.equal(slice(notPipe.arguments[0]), "a");
  assert.equal(
    assign.type,
    "AssignmentExpression",
    "`v = a | p:x` assigns the piped value"
  );
  assert.equal(assign.right.callee.name, "p");
  assert.equal(
    callFallback.callee.name,
    "wrap",
    "a pipe with arguments inside a call"
  );
  assert.equal(callFallback.arguments[0].callee.name, "trustHtml");
  assert.deepEqual(callFallback.arguments[0].arguments.map(slice), [
    "note",
    "mode"
  ]);
  assert.equal(
    arrayFallback.type,
    "ArrayExpression",
    "a pipe with arguments inside an array"
  );
  assert.equal(arrayFallback.elements[0].callee.name, "p");
  assert.equal(slice(arrayFallback.elements[1]), "y");
  assert.equal(unaryNot.type, "UnaryExpression", "`!(x | p:a)`");
  assert.equal(unaryNot.argument.callee.name, "p");
  assert.equal(
    escaped.callee.name,
    "p",
    "an escaped quote does not end the string"
  );
  assert.equal(escaped.arguments[0].type, "StringLiteral");
  assert.equal(escaped.arguments[0].value, "a'|b");
  assert.equal(minusMinus.operator, "-");
  assert.equal(
    minusMinus.right.operator,
    "-",
    "`a - -x` is a subtraction of a negation"
  );
  assert.equal(
    optIndex.type,
    "OptionalMemberExpression",
    "`?.[` indexes optionally"
  );
  assert.equal(optIndex.property.callee.name, "p");
  assert.equal(
    assignGroup.type,
    "AssignmentExpression",
    "`v = (a | p:1)` assigns"
  );
  assert.equal(assignGroup.right.callee.name, "p");
}

// structural directives: the expressions of their microsyntax
{
  const t = parseTemplate("structural.html");
  const show = (n) => t.src.slice(n.start, n.end);
  const [forAsync, forSlice, ifElse, ifAs, outlet] = t.exprs;
  assert.equal(
    forAsync.callee.name,
    "async",
    "`let it of items$ | async` emits the iterated value"
  );
  assert.equal(show(forAsync.arguments[0]), "items$");
  assert.equal(forSlice.type, "SequenceExpression");
  assert.equal(forSlice.expressions[0].callee.name, "slice");
  assert.deepEqual(forSlice.expressions[0].arguments.map(show), [
    "items",
    "0",
    "5"
  ]);
  assert.equal(
    show(forSlice.expressions[1]),
    "byId",
    "trackBy is its own expression"
  );
  assert.equal(ifElse.type, "SequenceExpression");
  assert.equal(
    ifElse.expressions[0].callee.name,
    "async",
    "`as user` is an alias, not a cast"
  );
  assert.equal(show(ifElse.expressions[1]), "loading");
  assert.equal(ifAs.type, "CallExpression");
  assert.equal(ifAs.callee.name, "async");
  assert.equal(outlet.type, "SequenceExpression");
  assert.equal(show(outlet.expressions[0]), "tpl");
  assert.equal(outlet.expressions[1].type, "ObjectExpression");
  assert.equal(outlet.expressions[1].properties[0].value.callee.name, "p");
  for (const e of t.exprs) {
    walk(e, (n) =>
      assert.notEqual(
        n.name,
        "__astgen_unparsed",
        "no microsyntax form is unparsed"
      )
    );
  }
}

// Alpine event handlers are JavaScript statements, with no pipes
{
  const t = parseTemplate("alpine-events.html");
  const [seq, toggle, bitwise] = t.exprs;
  assert.equal(seq.type, "SequenceExpression", "`@click` with two statements");
  assert.equal(seq.expressions.length, 2);
  assert.equal(
    toggle.type,
    "SequenceExpression",
    "`x-on:click` with two statements"
  );
  assert.equal(toggle.expressions[0].type, "AssignmentExpression");
  assert.equal(toggle.expressions[1].type, "UpdateExpression");
  assert.equal(bitwise.type, "BinaryExpression", "an Alpine `|` is bitwise-or");
}

// adversarial nesting and lengths: the file still parses, with exact offsets
{
  const cases = [
    `<p [x]="` + "(".repeat(2000) + "a | p:1" + ")".repeat(2000) + `"></p>`,
    `<p [x]="` + "f(".repeat(3000) + "a | p:1" + ")".repeat(3000) + `"></p>`,
    `<p [x]="a` + " | p || b".repeat(3000) + `"></p>`,
    `<p [x]="` + Array(5000).fill("(a | p:1)").join(" + ") + `"></p>`,
    `<p [x]="c ? (a | p:1) : `.repeat(1) +
      "c ? (a | p:1) : ".repeat(3000) +
      `d"></p>`,
    `<p [x]="f(` + "'&amp;' + ".repeat(8000) + `1)"></p>`,
    `<p [x]="f(` + "x,".repeat(20000) + `1) | p || c"></p>`
  ];
  const lowered = [];
  for (const [k, src] of cases.entries()) {
    const a = parseHtmlFile("deep.html", src);
    assert.ok(a, `adversarial case ${k} still yields an AST`);
    const attr =
      a.program.body[0].expression.children[0].openingElement.attributes[0];
    assert.equal(
      attr.name.name,
      "[x]",
      `adversarial case ${k} keeps its binding`
    );
    assert.ok(attr.value.expression, `adversarial case ${k} has an expression`);
    lowered.push(attr.value.expression);
  }
  // long chains are lowered, not given up on
  assert.equal(lowered[1].callee.name, "f", "deep calls are lowered");
  assert.equal(
    lowered[2].type,
    "LogicalExpression",
    "a long pipe-and-or chain is lowered"
  );
  assert.equal(
    lowered[3].type,
    "BinaryExpression",
    "a long sum of piped values is lowered"
  );
  assert.equal(lowered[3].right.callee.name, "p");
  assert.equal(
    lowered[5].callee.name,
    "f",
    "thousands of entities are remapped"
  );
  assert.equal(
    lowered[6].type,
    "LogicalExpression",
    "a long piped value continues"
  );
  // unclosed quotes and tags are scanned in linear time
  const started = Date.now();
  parseHtmlFile("quotes.html", `<style a="`.repeat(50000) + `<p [x]="y"></p>`);
  parseHtmlFile("quotes.html", `<a "`.repeat(50000) + `<p [x]="y"></p>`);
  assert.ok(
    Date.now() - started < 5000,
    "unclosed quotes do not make the scan quadratic"
  );
}

// a tag the file ends inside is dropped, as a browser drops it; reserved
// hyphenated SVG names are no custom elements
{
  const src = `<p [x]="ok"></p><font-face></font-face><app-y></app-y><p [y]="cut`;
  const a = parseHtmlFile("eof.html", src);
  const names = a.program.body[0].expression.children.map(
    (e) => e.openingElement.name.name
  );
  assert.deepEqual(
    names,
    ["p", "app-y"],
    "the unterminated tag and <font-face> do not emit"
  );
}

// the JSX value container spans the quoted value, inside its attribute
{
  const src = `<p [x]="a | p" [y]='b' [z]=c></p>`;
  const a = parseHtmlFile("span.html", src);
  checkOffsets(src, a, "span.html");
  const attrs =
    a.program.body[0].expression.children[0].openingElement.attributes;
  assert.deepEqual(
    attrs.map((at) => src.slice(at.value.start, at.value.end)),
    ['"a | p"', "'b'", "c"],
    "the container covers the value and its quotes"
  );
  assert.deepEqual(
    attrs.map((at) => src.slice(at.start, at.end)),
    ['[x]="a | p"', "[y]='b'", "[z]=c"],
    "the attribute covers its name and value"
  );
}

console.log("astgen-html-regression: all assertions passed");
