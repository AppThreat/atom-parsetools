// HTML templates for astgen: Alpine.js pages and Angular component templates.
//
// Both are plain `.html` files whose markup carries the framework's bindings as
// attributes - Alpine directives (`x-data`, `x-init`, `x-html`, `x-bind:href`,
// `@click`, ...), Angular bindings (`[innerHTML]="expr | pipe"`, `(click)`,
// `*ngIf`) - while the script behind them lives in a separate module. Neither
// half parses as the other, so - like Svelte and Astro - the file is segmented
// here and re-emitted as a regular Babel `File`:
//
//   * an inline `x-data="{ key: expr }"` object becomes one `var key = expr;`
//     statement per property, sub-parsed at the value's own absolute offsets;
//   * a named `x-data="component"` becomes `var component_data = component();`
//     - a call the recognizers resolve to the `Alpine.data('component', ...)`
//     callback in the script module;
//   * `x-init="stmt"` becomes the statement itself;
//   * an element carrying `x-html`, `x-bind:<attr>`/`:<attr>` or `x-text` is
//     re-emitted as a JSX element with those expressions as attribute values
//     (`x-html="v"` -> `innerHTML={v}`), so the existing template-sink
//     machinery applies unchanged; `x-text` interpolates as text and is inert;
//   * an Angular property binding `[prop]="expr"` is a JSX attribute that keeps
//     its bracketed name (`[innerHTML]={expr}`): Angular sanitises every
//     property binding, so the recognizers must tell it from a raw DOM write.
//     Pipes are calls (`expr | name:arg` -> `name(expr, arg)`), which the
//     recognizers resolve to the pipe class's `transform`. A two-way binding
//     `[(ngModel)]="field"` keeps its raw value: it names the field the control
//     writes.
//
// The markup is read the way a browser tokenizes it: comments, bogus comments
// (`<!...>`, `<?...>`), and the text of raw-text elements (`<script>`,
// `<style>`, `<textarea>`, `<title>`, ...) hold no tags, and a quote opens a
// quoted region only where an attribute value starts. The scan is linear in
// the size of the file.
//
// Every emitted node keeps absolute offsets into the original `.html`, counted
// in UTF-16 code units as Babel counts them (`loc.start.index === start`), the
// two invariants of svelteAst.

import { parse as babelParse, parseExpression } from "@babel/parser";

// Directives whose value is an expression rendered into the element.
const EXPR_DIRECTIVES = { "x-html": "innerHTML" };
// Directives whose value is a statement run at init.
const STMT_DIRECTIVES = new Set(["x-init"]);
// How deep the textual lowering of an Angular expression may nest before the
// rest of the value is left to the JavaScript parser alone. An adversarial
// value (a thousand nested parentheses around a pipe) then degrades to
// `__astgen_unparsed` instead of exhausting the stack.
const MAX_LOWERING_DEPTH = 64;

// Named references a browser decodes in an attribute value. The four legacy
// ones (and their uppercase spellings) are decoded without a semicolon too,
// unless an `=` or an alphanumeric follows, as the HTML tokenizer does.
const ENTITY_TEXT = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  AMP: "&",
  LT: "<",
  GT: ">",
  QUOT: '"'
};
const ENTITY_RE =
  /&(?:#([xX][0-9a-fA-F]+|\d+);?|(amp|lt|gt|quot|AMP|LT|GT|QUOT)(?:;|(?![=A-Za-z0-9]))|(apos);)/g;

/**
 * Decode entity references, returning the decoded text and a map from decoded
 * offsets to raw offsets (`map[i]` is where decoded UTF-16 unit `i` starts in
 * the raw value; `map[text.length]` is the raw length). Expressions parsed from
 * the decoded text are remapped through this after parsing, so every emitted
 * node still slices its own source text even when an entity shortened the
 * value. A numeric reference outside Unicode or to a surrogate decodes to
 * U+FFFD, as in a browser.
 */
const decodeWithMap = (raw) => {
  if (!raw.includes("&")) return { text: raw, map: null };
  let text = "";
  const map = [];
  let last = 0;
  let m;
  const pushRaw = (from, to) => {
    for (let i = from; i < to; i++) map.push(i);
    text += raw.slice(from, to);
  };
  ENTITY_RE.lastIndex = 0;
  while ((m = ENTITY_RE.exec(raw)) !== null) {
    let decoded;
    if (m[1] !== undefined) {
      const code = /^[xX]/.test(m[1])
        ? parseInt(m[1].slice(1), 16)
        : parseInt(m[1], 10);
      decoded =
        Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : "�";
    } else {
      decoded = ENTITY_TEXT[m[2] ?? m[3]];
    }
    pushRaw(last, m.index);
    // one entry per UTF-16 unit: an astral character is two
    for (let u = 0; u < decoded.length; u++) map.push(m.index);
    text += decoded;
    last = m.index + m[0].length;
  }
  if (last === 0) return { text: raw, map: null };
  pushRaw(last, raw.length);
  map.push(raw.length);
  return { text, map };
};

const isAsciiAlpha = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isHtmlSpace = (c) =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/**
 * Read one start or end tag from `from` (the first character of its name) the
 * way the HTML tokenizer does: the name runs to whitespace, `/` or `>`; an
 * attribute name runs to whitespace, `/`, `>` or `=` (a quote in a name is part
 * of the name); a quote opens a quoted value only right after `=`; the tag ends
 * at the first `>` outside such a value. `end` is the offset after the `>`, and
 * `closed` is false when the file ends inside the tag (a browser drops it).
 * Attribute offsets are absolute: `valueStart` is the value's first character
 * (inside the quotes when quoted), `rawLength` its length in the source, which
 * differs from `value.length` when entities were decoded.
 */
const scanTag = (code, from) => {
  const n = code.length;
  let i = from;
  while (i < n && !isHtmlSpace(code[i]) && code[i] !== "/" && code[i] !== ">")
    i++;
  const name = code.slice(from, i);
  const attrs = [];
  let selfClosing = false;
  while (i < n) {
    const c = code[i];
    if (isHtmlSpace(c)) {
      i++;
      continue;
    }
    if (c === ">")
      return { name, attrs, selfClosing, end: i + 1, closed: true };
    if (c === "/") {
      selfClosing = code[i + 1] === ">";
      i++;
      continue;
    }
    // an attribute; an `=` where a name starts belongs to the name
    const nameStart = i;
    i++;
    while (
      i < n &&
      !isHtmlSpace(code[i]) &&
      code[i] !== "/" &&
      code[i] !== ">" &&
      code[i] !== "="
    )
      i++;
    const attrName = code.slice(nameStart, i);
    let j = i;
    while (j < n && isHtmlSpace(code[j])) j++;
    if (code[j] !== "=") {
      attrs.push({
        name: attrName,
        nameStart,
        value: "",
        valueMap: null,
        valueStart: i,
        rawLength: 0,
        quoted: false,
        valueless: true
      });
      i = j;
      continue;
    }
    j++;
    while (j < n && isHtmlSpace(code[j])) j++;
    const q = code[j];
    let valueStart;
    let valueEnd;
    if (q === '"' || q === "'") {
      valueStart = j + 1;
      const close = code.indexOf(q, valueStart);
      valueEnd = close === -1 ? n : close;
      i = close === -1 ? n : close + 1;
    } else {
      valueStart = j;
      valueEnd = j;
      while (
        valueEnd < n &&
        !isHtmlSpace(code[valueEnd]) &&
        code[valueEnd] !== ">"
      )
        valueEnd++;
      i = valueEnd;
    }
    const raw = code.slice(valueStart, valueEnd);
    const decoded = decodeWithMap(raw);
    attrs.push({
      name: attrName,
      nameStart,
      value: decoded.text,
      valueMap: decoded.map,
      valueStart,
      rawLength: raw.length,
      quoted: q === '"' || q === "'",
      valueless: false
    });
  }
  return { name, attrs, selfClosing, end: n, closed: false };
};

// Elements whose content is text up to their own end tag: no tag inside one is
// a tag. (`<textarea>` and `<title>` are RCDATA, which differs from raw text
// only in decoding entities.)
const RAW_TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes"
]);

/**
 * The start tags of the file, in source order, as a browser would see them.
 * Comments (`<!--` to the first `-->` or `--!>`), bogus comments (`<!...>`,
 * `<?...>`, `</` not followed by a letter) and the text of raw-text elements
 * are skipped, so a tag mentioned only inside one of those is never a tag. A
 * raw-text element ends at `</name` followed by whitespace, `/` or `>`, as a
 * browser closes it (`</script foo>` included). One left-to-right pass.
 */
const scanStartTags = (code) => {
  const tags = [];
  const n = code.length;
  let i = 0;
  while (i < n) {
    const lt = code.indexOf("<", i);
    if (lt === -1) break;
    i = lt;
    if (code.startsWith("<!--", i)) {
      // `<!-->` and `<!--->` close at once
      if (code[i + 4] === ">") {
        i += 5;
        continue;
      }
      if (code.startsWith("->", i + 4)) {
        i += 6;
        continue;
      }
      const close = /--!?>/g;
      close.lastIndex = i + 4;
      const m = close.exec(code);
      i = m ? m.index + m[0].length : n;
      continue;
    }
    const next = code[i + 1] ?? "";
    if (
      next === "!" ||
      next === "?" ||
      (next === "/" && !isAsciiAlpha(code[i + 2] ?? ""))
    ) {
      if (next === "/" && code[i + 2] === ">") {
        i += 3;
        continue;
      }
      const gt = code.indexOf(">", i + 2);
      i = gt === -1 ? n : gt + 1;
      continue;
    }
    if (next === "/") {
      // an end tag: read like a start tag (its attributes are dropped)
      i = scanTag(code, i + 2).end;
      continue;
    }
    if (!isAsciiAlpha(next)) {
      i++;
      continue;
    }
    const tag = scanTag(code, i + 1);
    if (!tag.closed) break;
    tags.push({ ...tag, start: i });
    i = tag.end;
    const lower = tag.name.toLowerCase();
    if (RAW_TEXT_ELEMENTS.has(lower)) {
      const close = new RegExp(`</${lower}(?=[\\s/>])`, "gi");
      close.lastIndex = i;
      const m = close.exec(code);
      if (!m) break;
      i = m.index;
    }
  }
  return tags;
};

/** Line starts of the file, for rebuilding `loc`. */
const lineStartsOf = (src) => {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") starts.push(i + 1);
  }
  return starts;
};

const posOf = (starts, offset) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo], index: offset };
};

/**
 * Visit every positioned node of a tree once, without recursion (a parsed
 * value can nest thousands deep). `fn` may rewrite the node's offsets.
 */
const eachNode = (root, fn) => {
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (typeof node.start === "number" && typeof node.end === "number")
      fn(node);
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range" || key === "extra") continue;
      const v = node[key];
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return root;
};

const shiftNode = (starts, node, delta) =>
  eachNode(node, (n) => {
    n.start += delta;
    n.end += delta;
    if (n.loc)
      n.loc = { start: posOf(starts, n.start), end: posOf(starts, n.end) };
  });

/** Remap every node's [start, end) from decoded coordinates (base `start`) to raw ones. */
const remapDecoded = (starts, node, start, map) => {
  if (!map) return node;
  const rawAt = (decodedPos) => {
    const local = Math.max(0, Math.min(decodedPos - start, map.length - 1));
    return start + map[local];
  };
  return eachNode(node, (n) => {
    n.start = rawAt(n.start);
    n.end = rawAt(n.end);
    if (n.loc)
      n.loc = { start: posOf(starts, n.start), end: posOf(starts, n.end) };
  });
};

const synthNode = (ctx, type, props, start, end) => ({
  type,
  ...props,
  start,
  end,
  loc: { start: posOf(ctx.starts, start), end: posOf(ctx.starts, end) }
});

const identifier = (ctx, name, start, end) =>
  synthNode(ctx, "Identifier", { name }, start, end);

/** The stand-in for a value that could not be parsed, covering its source text. */
const unparsed = (ctx, start, end) =>
  identifier(ctx, "__astgen_unparsed", start, end);

const isUnparsed = (node) =>
  node?.type === "Identifier" && node.name === "__astgen_unparsed";

/**
 * Parse `text` (a slice of the file at absolute offset `start`) as an expression.
 * `valueMap`, when given, maps decoded offsets in `text` back to raw ones (see
 * decodeWithMap); the parsed tree is remapped through it before returning.
 */
const subExpression = (ctx, text, start, valueMap = null) => {
  let parsed;
  try {
    parsed = parseExpression(`(${text})`, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
      plugins: ["typescript", "jsx"]
    });
  } catch {
    return remapDecoded(
      ctx.starts,
      unparsed(ctx, start, start + text.length),
      start,
      valueMap
    );
  }
  // the wrapper parens put the value at offset 1
  const shifted = shiftNode(ctx.starts, parsed, start - 1);
  return remapDecoded(ctx.starts, shifted, start, valueMap);
};

/** Parse `text` (a slice of the file at absolute offset `start`) as statements. */
const subStatements = (ctx, text, start, valueMap = null) => {
  try {
    const parsed = babelParse(text, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
      plugins: ["typescript", "jsx"]
    });
    return parsed.program.body.map((s) =>
      remapDecoded(ctx.starts, shiftNode(ctx.starts, s, start), start, valueMap)
    );
  } catch {
    return [];
  }
};

/** Whether the quote at `i` in `text` is escaped (odd run of backslashes before it). */
const isEscaped = (text, i) => {
  let bs = 0;
  while (text[i - 1 - bs] === "\\") bs++;
  return bs % 2 === 1;
};

/**
 * Call `visit(i, c)` for every character of `text` outside quotes and outside
 * brackets (bracket depth 0 relative to the start of `text`). `visit` may
 * return `true` to stop the scan, or a number to continue after that index.
 */
const eachTopLevel = (text, visit, from = 0) => {
  let depth = 0;
  let quote = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && !isEscaped(text, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0) {
      const r = visit(i, c);
      if (r === true) return;
      if (typeof r === "number") i = r;
    }
  }
};

/**
 * The top-level segments of `text` separated by any character of `seps`, as
 * [from, to) offsets into `text`. A `|` separates only as a pipe: never as part
 * of `||` or `|=`.
 */
const splitTopLevel = (text, seps) => {
  const segments = [];
  let from = 0;
  eachTopLevel(text, (i, c) => {
    if (!seps.includes(c)) return;
    if (
      c === "|" &&
      (text[i + 1] === "|" || text[i - 1] === "|" || text[i + 1] === "=")
    )
      return;
    segments.push([from, i]);
    from = i + 1;
  });
  segments.push([from, text.length]);
  return segments;
};

/**
 * A pipe's name and arguments, split at the top-level `:` characters that do
 * not close a `?` of a conditional inside an argument (`t:c ? 1 : 2` is the
 * pipe `t` with one argument). Object literals are bracketed and never split.
 */
const splitPipeArgs = (text) => {
  const segments = [];
  let from = 0;
  let pendingConditionals = 0;
  eachTopLevel(text, (i, c) => {
    if (c === "?") {
      if (text[i + 1] === "." || text[i + 1] === "?") return i + 1;
      pendingConditionals++;
    } else if (c === ":") {
      if (pendingConditionals > 0) pendingConditionals--;
      else {
        segments.push([from, i]);
        from = i + 1;
      }
    }
  });
  segments.push([from, text.length]);
  return segments;
};

/** `text.slice(from, to)` without its surrounding whitespace, and where that starts. */
const trimmedSlice = (text, from, to) => {
  const raw = text.slice(from, to);
  const lead = raw.length - raw.trimStart().length;
  return [raw.trim(), from + lead];
};

/** Index of the bracket matching the opener at `open` in `text`, or -1. Quote-aware. */
const matchingClose = (text, open) => {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const close = pairs[text[open]];
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && !isEscaped(text, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === text[open]) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
};

/** First bracket group at relative depth 0 in `text`: {open, close} indices, or null. */
const firstGroup = (text) => {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && !isEscaped(text, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") {
      const close = matchingClose(text, i);
      return close === -1 ? null : { open: i, close };
    }
  }
  return null;
};

/** First top-level `?` of a conditional in `text` (not `?.` or `??`), or -1. */
const conditionalQuestion = (text) => {
  let at = -1;
  eachTopLevel(text, (i, c) => {
    if (c !== "?") return;
    if (text[i + 1] === "." || text[i + 1] === "?") return i + 1;
    at = i;
    return true;
  });
  return at;
};

/** The `:` that closes the conditional whose `?` is at `q`, or -1. */
const conditionalColon = (text, q) => {
  let nested = 0;
  let at = -1;
  eachTopLevel(
    text,
    (i, c) => {
      if (c === "?") {
        if (text[i + 1] === "." || text[i + 1] === "?") return i + 1;
        nested++;
      } else if (c === ":") {
        if (nested === 0) {
          at = i;
          return true;
        }
        nested--;
      }
    },
    q + 1
  );
  return at;
};

const ASSIGNMENT_OPERATORS = [
  ">>>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "<<=",
  ">>=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "="
];

/**
 * First top-level assignment in `text` - plain or compound - as {index, op}
 * (index of the operator's first character), or null. `==`, `===`, `!=`,
 * `<=`, `>=` and `=>` are no assignments.
 */
const findTopLevelAssignment = (text) => {
  let found = null;
  eachTopLevel(text, (i, c) => {
    if (c !== "=" || text[i + 1] === "=" || text[i + 1] === ">") return;
    const before = text[i - 1] ?? "";
    if (before === "=" || before === "!") return;
    for (const op of ASSIGNMENT_OPERATORS) {
      const at = i + 1 - op.length;
      if (at < 0 || !text.startsWith(op, at)) continue;
      // `a <= b` and `a >= b` compare; `a <<= b` and `a >>= b` assign
      if (op === "=" && (before === "<" || before === ">")) return;
      found = { index: at, op };
      return true;
    }
  });
  return found;
};

const isIdentChar = (c) => /[\w$]/.test(c ?? "");

/** The character before `i` in `text`, skipping whitespace ("" at the start). */
const prevNonSpace = (text, i) => {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  return j < 0 ? { c: "", at: -1 } : { c: text[j], at: j };
};

/** Whether the binary-operator candidate at `i` follows an operand (otherwise it is a unary sign). */
const followsOperand = (text, i) => {
  const { c, at } = prevNonSpace(text, i);
  if (/[\w$)\]}'"`]/.test(c)) return true;
  // a TypeScript non-null `x!` ends an operand
  return c === "!" && /[\w$)\]]/.test(prevNonSpace(text, at).c);
};

// Binary operators by precedence, loosest first.
const BINARY_GROUPS = [
  ["||"],
  ["??"],
  ["&&"],
  ["===", "!==", "==", "!="],
  ["instanceof", "in", "<=", ">=", "<", ">"],
  [">>>", "<<", ">>"],
  ["+", "-"],
  ["*", "/", "%"],
  ["**"]
];

/** Whether `op` read at `i` is that operator and not part of a longer one. */
const isOperatorAt = (text, i, op) => {
  if (!text.startsWith(op, i)) return false;
  const before = text[i - 1] ?? "";
  const after = text[i + op.length] ?? "";
  if (/^[a-z]/.test(op)) return !isIdentChar(before) && !isIdentChar(after);
  switch (op) {
    case "<":
    case ">":
      return after !== op && before !== op && after !== "=" && before !== "=";
    case "<<":
    case ">>":
      return after !== ">" && after !== "=";
    case "*":
      return after !== "*" && before !== "*" && after !== "=";
    case "+":
    case "-":
      return after !== op && before !== op && after !== "=";
    case "/":
    case "%":
      return after !== "=";
    default:
      return after !== "=" || op.endsWith("=");
  }
};

/**
 * The top-level binary operators of the loosest precedence group present in
 * `text`, with the operands between them, as {ops, operands} where operands are
 * [from, to) trimmed ranges - or null. A `-` or `+` that does not follow an
 * operand is a unary sign, not a binary operator. Quote- and bracket-aware.
 */
const topLevelBinaryOps = (text) => {
  for (const group of BINARY_GROUPS) {
    const hits = [];
    eachTopLevel(text, (i) => {
      for (const op of group) {
        if (!isOperatorAt(text, i, op)) continue;
        if (!followsOperand(text, i)) return;
        hits.push({ index: i, op });
        return i + op.length - 1;
      }
    });
    if (!hits.length) continue;
    const operands = [];
    let from = 0;
    for (const { index, op } of hits) {
      operands.push(trimmedSlice(text, from, index));
      from = index + op.length;
    }
    operands.push(trimmedSlice(text, from, text.length));
    if (operands.some(([t]) => !t)) continue;
    return { ops: hits.map((h) => h.op), operands };
  }
  return null;
};

const isOptionalChain = (node) =>
  node?.type === "OptionalMemberExpression" ||
  node?.type === "OptionalCallExpression";

const isCalleeShaped = (node) =>
  !!node &&
  !isUnparsed(node) &&
  [
    "Identifier",
    "MemberExpression",
    "OptionalMemberExpression",
    "CallExpression",
    "OptionalCallExpression",
    "ThisExpression",
    "TSNonNullExpression"
  ].includes(node.type);

const hasPipeChar = (text) => /(?:^|[^|])\|(?![|=])/.test(text);

/**
 * Post-order rewrite of parsed JS: a bitwise-OR node whose right side is a plain
 * identifier is an Angular pipe the JS parser could not know about
 * (`wrap(note | trustHtml)` parses as `wrap(note | trustHtml)` bitwise) - lower it
 * to the pipe call `trustHtml(note)`, keeping every node's own offsets.
 */
const transformPipes = (node) => {
  if (Array.isArray(node)) return node.map(transformPipes);
  if (!node || typeof node !== "object" || !node.type) return node;
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range" || key === "extra") continue;
    const v = node[key];
    if (v && typeof v === "object") node[key] = transformPipes(v);
  }
  if (
    node.type === "BinaryExpression" &&
    node.operator === "|" &&
    node.right &&
    node.right.type === "Identifier"
  ) {
    return {
      type: "CallExpression",
      callee: node.right,
      arguments: [node.left],
      optional: false,
      start: node.left.start,
      end: node.right.end,
      loc: { start: node.left.loc.start, end: node.right.loc.end }
    };
  }
  return node;
};

/** Lower the comma-separated elements of a bracket group's inner text. */
const lowerElements = (ctx, inner, innerStart) =>
  splitTopLevel(inner, ",")
    .map(([a, b]) => trimmedSlice(inner, a, b))
    .filter(([t]) => t.length > 0)
    .map(([t, at]) => lowerAngular(ctx, t, innerStart + at));

/**
 * Apply a member/call suffix chain (`.name`, `?.name`, `[expr]`, `?.[expr]`,
 * `(args)`, `?.(args)`, `!`) to a rebuilt base node, or null when the suffix is
 * something else.
 */
const applySuffix = (ctx, base, suffix, start) => {
  let cur = base;
  let rest = suffix;
  let abs = start;
  for (;;) {
    const [t, lead] = trimmedSlice(rest, 0, rest.length);
    rest = t;
    abs += lead;
    if (!rest) return cur;
    if (rest[0] === "!" && rest[1] !== "=") {
      cur = synthNode(
        ctx,
        "TSNonNullExpression",
        { expression: cur },
        cur.start,
        abs + 1
      );
      rest = rest.slice(1);
      abs += 1;
      continue;
    }
    const optional = rest.startsWith("?.");
    const inChain = optional || isOptionalChain(cur);
    const step = optional ? rest.slice(2) : rest;
    const stepAt = abs + (optional ? 2 : 0);
    if (optional || rest[0] === ".") {
      const nameText = optional ? step : step.slice(1);
      const nameAt = optional ? stepAt : stepAt + 1;
      const m = nameText.match(/^[A-Za-z_$][\w$]*/);
      if (m) {
        const property = identifier(ctx, m[0], nameAt, nameAt + m[0].length);
        cur = synthNode(
          ctx,
          inChain ? "OptionalMemberExpression" : "MemberExpression",
          { object: cur, property, computed: false, optional },
          cur.start,
          nameAt + m[0].length
        );
        rest = nameText.slice(m[0].length);
        abs = nameAt + m[0].length;
        continue;
      }
      if (!optional) return null;
    }
    if (step[0] === "[") {
      const close = matchingClose(step, 0);
      if (close === -1) return null;
      const property = lowerAngular(ctx, step.slice(1, close), stepAt + 1);
      cur = synthNode(
        ctx,
        inChain ? "OptionalMemberExpression" : "MemberExpression",
        { object: cur, property, computed: true, optional },
        cur.start,
        stepAt + close + 1
      );
      rest = step.slice(close + 1);
      abs = stepAt + close + 1;
    } else if (step[0] === "(") {
      const close = matchingClose(step, 0);
      if (close === -1) return null;
      const args = lowerElements(ctx, step.slice(1, close), stepAt + 1);
      cur = synthNode(
        ctx,
        inChain ? "OptionalCallExpression" : "CallExpression",
        { callee: cur, arguments: args, optional },
        cur.start,
        stepAt + close + 1
      );
      rest = step.slice(close + 1);
      abs = stepAt + close + 1;
    } else {
      return null;
    }
  }
};

/** `v = a | p:x`, `v += (a | p:x)`: an assignment over a value that holds pipes. */
const assignmentFallback = (ctx, text, start) => {
  const assign = findTopLevelAssignment(text);
  if (!assign) return null;
  const left = text.slice(0, assign.index);
  const right = text.slice(assign.index + assign.op.length);
  if (!left.trim() || !right.trim()) return null;
  const lhs = lowerAngular(ctx, left, start);
  const rhs = lowerAngular(ctx, right, start + assign.index + assign.op.length);
  return synthNode(
    ctx,
    "AssignmentExpression",
    { operator: assign.op, left: lhs, right: rhs },
    lhs.start,
    start + text.length
  );
};

/** `c ? (x | p:a) : y`: a conditional with an argument-carrying pipe in it. */
const conditionalFallback = (ctx, text, start) => {
  const q = conditionalQuestion(text);
  if (q <= 0) return null;
  const colon = conditionalColon(text, q);
  if (colon <= q) return null;
  const test = lowerAngular(ctx, text.slice(0, q), start);
  const consequent = lowerAngular(ctx, text.slice(q + 1, colon), start + q + 1);
  const alternate = lowerAngular(ctx, text.slice(colon + 1), start + colon + 1);
  return synthNode(
    ctx,
    "ConditionalExpression",
    { test, consequent, alternate },
    start,
    start + text.length
  );
};

/**
 * `a && (x | p:a)`, `a * -(b | p:1)`, `k in (o | p:1)`: the binary operators of
 * the loosest group, folded left (`**` right) over operands lowered once each,
 * so a long chain costs one pass per precedence level, not one per operator.
 */
const binaryFallback = (ctx, text, start) => {
  const found = topLevelBinaryOps(text);
  if (!found) return null;
  const operands = found.operands.map(([t, at]) => ({
    node: lowerAngular(ctx, t, start + at),
    end: start + at + t.length
  }));
  const make = (left, op, right, end) =>
    synthNode(
      ctx,
      op === "||" || op === "&&" || op === "??"
        ? "LogicalExpression"
        : "BinaryExpression",
      { left, operator: op, right },
      left.start,
      end
    );
  if (found.ops[0] === "**") {
    let acc = operands[operands.length - 1].node;
    for (let k = operands.length - 2; k >= 0; k--) {
      acc = make(
        operands[k].node,
        "**",
        acc,
        operands[operands.length - 1].end
      );
    }
    return acc;
  }
  let acc = operands[0].node;
  for (let k = 1; k < operands.length; k++) {
    acc = make(acc, found.ops[k - 1], operands[k].node, operands[k].end);
  }
  return acc;
};

/** `!(x | p:a)`, `-(x | p:a)`, `typeof (x | p:a)`: a unary operator over such a value. */
const unaryFallback = (ctx, text, start) => {
  const m = /^(?:(typeof|void)(?![\w$])|([!\-+~]))\s*/.exec(text);
  if (!m || !text.slice(m[0].length).trim()) return null;
  const argument = lowerAngular(
    ctx,
    text.slice(m[0].length),
    start + m[0].length
  );
  return synthNode(
    ctx,
    "UnaryExpression",
    { operator: m[1] ?? m[2], prefix: true, argument },
    start,
    start + text.length
  );
};

/**
 * A call, array, member access or object literal holding an argument-carrying
 * pipe, rebuilt over its first bracket group: `wrap(note | trustHtml: mode)`,
 * `user?.format(d | date:'short')`, `[x | p:a, y]`, `a[(x | p:a)]`,
 * `{k: x | p:a}`, followed by any member/call suffix.
 */
const groupFallback = (ctx, text, start) => {
  const group = firstGroup(text);
  if (!group) return null;
  const opener = text[group.open];
  const inner = text.slice(group.open + 1, group.close);
  const innerStart = start + group.open + 1;
  const suffix = text.slice(group.close + 1);
  let [prefixText, prefixLead] = trimmedSlice(text, 0, group.open);
  let optional = false;
  if (prefixText.endsWith("?.")) {
    optional = true;
    prefixText = prefixText.slice(0, -2).trimEnd();
  }
  let base = null;
  if (opener === "(" && prefixText) {
    const callee = subExpression(ctx, prefixText, start + prefixLead);
    if (isCalleeShaped(callee)) {
      base = synthNode(
        ctx,
        optional || isOptionalChain(callee)
          ? "OptionalCallExpression"
          : "CallExpression",
        { callee, arguments: lowerElements(ctx, inner, innerStart), optional },
        start,
        start + group.close + 1
      );
    }
  } else if (opener === "(" && !optional) {
    base = lowerAngular(ctx, inner, innerStart);
  } else if (opener === "[" && !prefixText && !optional) {
    base = synthNode(
      ctx,
      "ArrayExpression",
      { elements: lowerElements(ctx, inner, innerStart) },
      start,
      start + group.close + 1
    );
  } else if (opener === "[" && prefixText) {
    const object = subExpression(ctx, prefixText, start + prefixLead);
    if (isCalleeShaped(object)) {
      base = synthNode(
        ctx,
        optional || isOptionalChain(object)
          ? "OptionalMemberExpression"
          : "MemberExpression",
        {
          object,
          property: lowerAngular(ctx, inner, innerStart),
          computed: true,
          optional
        },
        start,
        start + group.close + 1
      );
    }
  } else if (opener === "{" && !prefixText && !optional) {
    const properties = splitTopLevel(inner, ",")
      .map(([a, b]) => trimmedSlice(inner, a, b))
      .filter(([t]) => t.length > 0)
      .map(([t, at]) => {
        const abs = innerStart + at;
        let colonAt = -1;
        eachTopLevel(t, (i, c) => {
          if (c !== ":") return;
          colonAt = i;
          return true;
        });
        if (colonAt === -1) {
          const key = subExpression(ctx, t, abs);
          return synthNode(
            ctx,
            "ObjectProperty",
            {
              key,
              value: { ...key, loc: { ...key.loc } },
              computed: false,
              shorthand: true
            },
            key.start,
            key.end
          );
        }
        const [keyText, keyLead] = trimmedSlice(t, 0, colonAt);
        const computed = keyText.startsWith("[") && keyText.endsWith("]");
        const key = computed
          ? lowerAngular(ctx, keyText.slice(1, -1), abs + keyLead + 1)
          : subExpression(ctx, keyText, abs + keyLead);
        const value = lowerAngular(
          ctx,
          t.slice(colonAt + 1),
          abs + colonAt + 1
        );
        return synthNode(
          ctx,
          "ObjectProperty",
          { key, value, computed, shorthand: false },
          abs,
          abs + t.length
        );
      });
    base = synthNode(
      ctx,
      "ObjectExpression",
      { properties },
      start,
      start + group.close + 1
    );
  }
  if (!base) return null;
  if (!suffix.trim()) return base;
  return applySuffix(ctx, base, suffix, start + group.close + 1);
};

/**
 * Lower a pipe-free segment of an Angular binding value. Parses as JS first
 * (nested pipes without arguments come out as bitwise-or and are rewritten by
 * transformPipes); only when JS cannot parse the segment at all - a pipe with
 * arguments inside brackets, e.g. `wrap(note | trustHtml: mode)` - falls back to
 * a textual rebuild, loosest construct first: assignment, conditional, binary
 * operators, unary operators, then the first bracket group.
 */
const lowerNested = (ctx, text, start) => {
  const [trimmed, lead] = trimmedSlice(text, 0, text.length);
  text = trimmed;
  start += lead;
  if (!text) return subExpression(ctx, text, start);
  const parsed = subExpression(ctx, text, start);
  if (!isUnparsed(parsed))
    return hasPipeChar(text) ? transformPipes(parsed) : parsed;
  if (ctx.depth >= MAX_LOWERING_DEPTH) return parsed;
  return (
    assignmentFallback(ctx, text, start) ??
    conditionalFallback(ctx, text, start) ??
    binaryFallback(ctx, text, start) ??
    unaryFallback(ctx, text, start) ??
    groupFallback(ctx, text, start) ??
    parsed
  );
};

/** Whether `name` occurs in `text` as a whole identifier. */
const containsIdentifier = (text, name) => {
  let at = text.indexOf(name);
  while (at !== -1) {
    if (!isIdentChar(text[at - 1]) && !isIdentChar(text[at + name.length]))
      return true;
    at = text.indexOf(name, at + 1);
  }
  return false;
};

/** Replace the identifier `name` at `at` in the tree with `replacement`. */
const substituteIdentifier = (node, name, at, replacement) => {
  if (Array.isArray(node))
    return node.map((n) => substituteIdentifier(n, name, at, replacement));
  if (!node || typeof node !== "object") return node;
  if (node.type === "Identifier" && node.name === name && node.start === at)
    return replacement;
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range" || key === "extra") continue;
    const v = node[key];
    if (v && typeof v === "object")
      node[key] = substituteIdentifier(v, name, at, replacement);
  }
  return node;
};

/**
 * Parse an Angular binding value, lowering pipes to calls: `expr | name` becomes
 * `name(expr)` and `expr | name:arg1` becomes `name(expr, arg1)`. Pipes nested in
 * parentheses, call arguments, arrays, objects or pipe arguments are lowered too.
 * Every segment is parsed at its own absolute offset, so every emitted node keeps
 * its file coordinates. Past MAX_LOWERING_DEPTH levels of nesting the value is
 * left to the JavaScript parser alone.
 */
const lowerAngular = (ctx, text, start) => {
  if (ctx.depth >= MAX_LOWERING_DEPTH) {
    const [t, lead] = trimmedSlice(text, 0, text.length);
    return subExpression(ctx, t, start + lead);
  }
  ctx.depth++;
  try {
    return lowerPipes(ctx, text, start);
  } finally {
    ctx.depth--;
  }
};

const lowerPipes = (ctx, text, start) => {
  const segments = splitTopLevel(text, "|");
  if (segments.length === 1) return lowerNested(ctx, text, start);
  // an assignment at the head binds looser than the pipe: `v = a | p:x` is `v = p(a, x)`,
  // not `p(v = a, x)` - split it off before the pipe loop sees the value as its accumulator
  const headRaw = text.slice(segments[0][0], segments[0][1]);
  const assign = findTopLevelAssignment(headRaw);
  if (assign && headRaw.slice(0, assign.index).trim()) {
    const lhs = lowerAngular(
      ctx,
      headRaw.slice(0, assign.index),
      start + segments[0][0]
    );
    const rhsStart = segments[0][0] + assign.index + assign.op.length;
    const rhs = lowerAngular(ctx, text.slice(rhsStart), start + rhsStart);
    return synthNode(
      ctx,
      "AssignmentExpression",
      { operator: assign.op, left: lhs, right: rhs },
      lhs.start,
      rhs.end
    );
  }
  const [headText, headAt] = trimmedSlice(text, ...segments[0]);
  let acc = lowerAngular(ctx, headText, start + headAt);
  for (const [from, to] of segments.slice(1)) {
    const segText = text.slice(from, to);
    const parts = splitPipeArgs(segText);
    const [name, nameAt] = trimmedSlice(
      text,
      from + parts[0][0],
      from + parts[0][1]
    );
    if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      const args = parts
        .slice(1)
        .map(([a, b]) => trimmedSlice(text, from + a, from + b))
        .filter(([argText]) => argText.length > 0)
        .map(([argText, argAt]) => lowerAngular(ctx, argText, start + argAt));
      acc = synthNode(
        ctx,
        "CallExpression",
        {
          callee: identifier(
            ctx,
            name,
            start + nameAt,
            start + nameAt + name.length
          ),
          arguments: [acc, ...args],
          optional: false
        },
        acc.start,
        start + nameAt + trimmedSlice(text, from + parts[0][0], to)[0].length
      );
      continue;
    }
    // the segment is `name` followed by a lower-precedence continuation (`a | p || c`,
    // `a | b + c`): the pipe binds to the accumulator first, the rest continues over its
    // result. Lower the continuation over a same-length placeholder identifier so every
    // offset stays exact, then substitute the piped call back in.
    const m = segText.match(/^\s*([A-Za-z_$][\w$]*)/);
    const afterName = m ? from + m[0].length : -1;
    const rest = m ? text.slice(afterName) : "";
    if (m && rest.trim() && !rest.trimStart().startsWith(":")) {
      const nameStart = start + afterName - m[1].length;
      const piped = synthNode(
        ctx,
        "CallExpression",
        {
          callee: identifier(ctx, m[1], nameStart, nameStart + m[1].length),
          arguments: [acc],
          optional: false
        },
        acc.start,
        start + afterName
      );
      const spanLen = Math.max(1, piped.end - piped.start);
      const placeholder = "_" + "x".repeat(spanLen - 1);
      if (containsIdentifier(rest, placeholder)) return piped;
      const cont = lowerAngular(ctx, placeholder + rest, piped.start);
      return substituteIdentifier(cont, placeholder, piped.start, piped);
    }
    // not a pipe name at all (`a | 0`): keep the value, mark the pipe as unparsed
    const [bad, badAt] = trimmedSlice(text, from, to);
    acc = synthNode(
      ctx,
      "CallExpression",
      {
        callee: unparsed(ctx, start + badAt, start + badAt + bad.length),
        arguments: [acc],
        optional: false
      },
      acc.start,
      start + badAt + bad.length
    );
  }
  return acc;
};

/** Whether every bracket of `text` outside quotes is closed, in order. */
const isBalanced = (text) => {
  const open = [];
  const pairs = { ")": "(", "]": "[", "}": "{" };
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && !isEscaped(text, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") open.push(c);
    else if (pairs[c] && open.pop() !== pairs[c]) return false;
  }
  return open.length === 0 && quote === null;
};

/**
 * An Angular binding value with its pipes lowered, in raw coordinates. A value
 * with unbalanced brackets or quotes is left to the JavaScript parser alone:
 * the textual lowering splits only well-formed text.
 */
const pipeExpression = (ctx, text, start, valueMap = null) =>
  isBalanced(text)
    ? remapDecoded(ctx.starts, lowerAngular(ctx, text, start), start, valueMap)
    : subExpression(ctx, text, start, valueMap);

/**
 * An event handler's value is a statement list (`save(); close()`), not one
 * expression: lower it to a sequence, or its single statement's expression.
 * Angular event bindings go through the pipe lowering first; Alpine ones
 * (`@click`, `x-on:click`) are plain JavaScript.
 */
const eventExpression = (ctx, text, start, valueMap, angular) => {
  const first = angular
    ? pipeExpression(ctx, text, start, valueMap)
    : subExpression(ctx, text, start, valueMap);
  if (!isUnparsed(first)) return first;
  const exprs = subStatements(ctx, text, start, valueMap)
    .map((s) =>
      s.type === "ExpressionStatement"
        ? s.expression
        : s.type === "VariableDeclaration"
          ? (s.declarations[0]?.init ?? s.declarations[0]?.id ?? null)
          : null
    )
    .filter(Boolean);
  if (!exprs.length) return first;
  if (exprs.length === 1) return exprs[0];
  return synthNode(
    ctx,
    "SequenceExpression",
    { expressions: exprs },
    exprs[0].start,
    exprs[exprs.length - 1].end
  );
};

/**
 * A structural directive's value is Angular microsyntax, not an expression:
 * `let item of items | async; let i = index; trackBy: byId`,
 * `user$ | async as user; else loading`, `tpl; context: {$implicit: x}`. Its
 * expressions are the directive's own (the first segment unless it is a `let`)
 * and the value of each `key expr` or `key: expr` pair; `let` bindings and
 * `as` aliases name template locals and are left out. One expression comes out
 * as itself, several as a sequence; null when there is none.
 */
const structuralExpression = (ctx, text, start, valueMap) => {
  if (!isBalanced(text)) return subExpression(ctx, text, start, valueMap);
  const exprs = [];
  splitTopLevel(text, ";,").forEach(([from, to], index) => {
    let [seg, at] = trimmedSlice(text, from, to);
    const letBinding =
      /^let\s+[A-Za-z_$][\w$]*\s*(?:=\s*[A-Za-z_$][\w$.]*\s*)?/.exec(seg);
    if (letBinding) {
      seg = seg.slice(letBinding[0].length);
      at += letBinding[0].length;
    }
    if (index > 0 || letBinding) {
      const key = /^[A-Za-z_$][\w$]*(?:\s*:\s*|\s+)/.exec(seg);
      if (key) {
        seg = seg.slice(key[0].length);
        at += key[0].length;
      }
    }
    const alias = /\s+as\s+[A-Za-z_$][\w$]*\s*$/.exec(seg);
    if (alias) seg = seg.slice(0, alias.index);
    const [expr, lead] = trimmedSlice(seg, 0, seg.length);
    if (expr) exprs.push(lowerAngular(ctx, expr, start + at + lead));
  });
  if (!exprs.length) return null;
  const tree =
    exprs.length === 1
      ? exprs[0]
      : synthNode(
          ctx,
          "SequenceExpression",
          { expressions: exprs },
          exprs[0].start,
          exprs[exprs.length - 1].end
        );
  return remapDecoded(ctx.starts, tree, start, valueMap);
};

const varDeclaration = (ctx, id, valueExpr, start, end) => ({
  type: "VariableDeclaration",
  kind: "var",
  declarations: [
    synthNode(ctx, "VariableDeclarator", { id, init: valueExpr }, start, end)
  ],
  start,
  end,
  loc: { start: posOf(ctx.starts, start), end: posOf(ctx.starts, end) }
});

/** Where an attribute ends in the source, and the span of its value (quotes included). */
const attrSpans = (attr) => {
  if (attr.valueless) {
    const end = attr.nameStart + attr.name.length;
    return { end, valueStart: end, valueEnd: end };
  }
  const valueStart = attr.quoted ? attr.valueStart - 1 : attr.valueStart;
  const valueEnd = attr.valueStart + attr.rawLength + (attr.quoted ? 1 : 0);
  return { end: valueEnd, valueStart, valueEnd };
};

const jsxName = (ctx, name, attr) =>
  synthNode(
    ctx,
    "JSXIdentifier",
    { name },
    attr.nameStart,
    attr.nameStart + attr.name.length
  );

const jsxAttribute = (ctx, name, valueExpr, attr) => {
  const spans = attrSpans(attr);
  return synthNode(
    ctx,
    "JSXAttribute",
    {
      name: jsxName(ctx, name, attr),
      value: synthNode(
        ctx,
        "JSXExpressionContainer",
        { expression: valueExpr },
        spans.valueStart,
        spans.valueEnd
      )
    },
    attr.nameStart,
    spans.end
  );
};

const stringAttribute = (ctx, attr) => {
  const spans = attrSpans(attr);
  return synthNode(
    ctx,
    "JSXAttribute",
    {
      name: jsxName(ctx, attr.name, attr),
      value: synthNode(
        ctx,
        "StringLiteral",
        { value: attr.value },
        spans.valueStart,
        spans.valueEnd
      )
    },
    attr.nameStart,
    spans.end
  );
};

const jsxElement = (ctx, tag, attributes, start, end) => {
  const opening = synthNode(
    ctx,
    "JSXOpeningElement",
    {
      name: synthNode(
        ctx,
        "JSXIdentifier",
        { name: tag },
        start + 1,
        start + 1 + tag.length
      ),
      attributes,
      selfClosing: true
    },
    start,
    end
  );
  return synthNode(
    ctx,
    "JSXElement",
    { openingElement: opening, closingElement: null, children: [] },
    start,
    end
  );
};

// A binding attribute: an Alpine directive or shorthand, or an Angular binding.
const isBindingAttr = (name) =>
  name.startsWith("x-") || [":", "[", "(", "*", "@"].includes(name[0]);

// Document-structure and raw-text tags are never emitted for their presence
// alone (a script's own tag is not a component rendering).
const NEVER_EMIT = new Set([
  "script",
  "style",
  "meta",
  "link",
  "title",
  "base",
  "head",
  "html"
]);
// Hyphenated names that HTML reserves for SVG and MathML, not custom elements.
const NOT_CUSTOM_ELEMENTS = new Set([
  "annotation-xml",
  "color-profile",
  "font-face",
  "font-face-src",
  "font-face-uri",
  "font-face-format",
  "font-face-name",
  "missing-glyph"
]);

/**
 * Convert one `.html` file to a Babel File. Returns null when the file carries
 * no Alpine directive and no Angular binding (a plain page stays unparsed).
 */
export const parseHtmlFile = (file, code, options) => {
  const starts = lineStartsOf(code);
  const ctx = { file, starts, options, depth: 0 };
  const tags = scanStartTags(code);
  // a plain page, custom elements and all, yields no AST
  if (!tags.some((t) => t.attrs.some((a) => isBindingAttr(a.name))))
    return null;

  const statements = [];
  const jsxElements = [];
  // named x-data scopes by offset, for qualifying bare reads in expressions
  const namedScopes = [];

  for (const tag of tags) {
    const lowerTag = tag.name.toLowerCase();
    for (const attr of tag.attrs) {
      if (attr.name === "x-data") {
        const lead = attr.value.length - attr.value.trimStart().length;
        const value = attr.value.trim();
        if (value.startsWith("{")) {
          // inline state object: one variable per property, at its own offsets
          const obj = subExpression(
            ctx,
            attr.value,
            attr.valueStart,
            attr.valueMap
          );
          if (obj.type === "ObjectExpression") {
            for (const prop of obj.properties) {
              if (prop.type !== "ObjectProperty") continue;
              const key =
                prop.key.type === "Identifier"
                  ? prop.key.name
                  : prop.key.extra?.rawValue;
              if (!key) continue;
              const id =
                prop.key.type === "Identifier"
                  ? identifier(ctx, key, prop.key.start, prop.key.end)
                  : identifier(ctx, key, prop.key.start, prop.key.start);
              statements.push(
                varDeclaration(ctx, id, prop.value, prop.start, prop.end)
              );
            }
          }
        } else if (/^[A-Za-z_$][\w$]*$/.test(value)) {
          // the callee's raw span (an entity may spell the name)
          const rawOf = (i) =>
            attr.valueStart + (attr.valueMap ? attr.valueMap[i] : i);
          const from = rawOf(lead);
          const to = rawOf(lead + value.length);
          const call = synthNode(
            ctx,
            "CallExpression",
            {
              callee: identifier(ctx, value, from, to),
              arguments: [],
              optional: false
            },
            from,
            to
          );
          // the `<name>_data` variable is synthetic: a zero-width name at the callee
          statements.push(
            varDeclaration(
              ctx,
              identifier(ctx, `${value}_data`, from, from),
              call,
              from,
              to
            )
          );
          namedScopes.push({ offset: from, name: value });
        }
      } else if (STMT_DIRECTIVES.has(attr.name)) {
        statements.push(
          ...subStatements(ctx, attr.value, attr.valueStart, attr.valueMap)
        );
      }
    }

    // the element's rendered expressions, in source order
    const jsxAttrs = [];
    let bound = false;
    for (const attr of tag.attrs) {
      const name = attr.name;
      let attrName = null;
      let kind = "js";
      if (EXPR_DIRECTIVES[name]) {
        attrName = EXPR_DIRECTIVES[name];
      } else if (name.startsWith("x-bind:")) {
        attrName = name.slice("x-bind:".length);
      } else if (name.startsWith(":")) {
        attrName = name.slice(1);
      } else if (
        name === "x-text" ||
        name === "x-model" ||
        name === "x-show" ||
        name === "x-for"
      ) {
        attrName = name;
      } else if (
        name.startsWith("x-on:") ||
        (name.startsWith("@") && name.length > 1)
      ) {
        // Alpine event handlers (`@click` is `x-on:click`): plain-JS statements
        attrName = name;
        kind = "alpine-event";
      } else if (name.startsWith("[(")) {
        // a two-way binding writes the component field with what the user typed;
        // its raw value names the field
        jsxAttrs.push(stringAttribute(ctx, attr));
        bound = true;
        continue;
      } else if (name.startsWith("[")) {
        // an Angular property binding keeps its brackets: the framework sanitises
        // it, which the recognizers need to know
        attrName = name;
        kind = "angular";
      } else if (name.startsWith("(")) {
        attrName = name;
        kind = "angular-event";
      } else if (name.startsWith("*")) {
        attrName = name;
        kind = "structural";
      } else if (!name.startsWith("#") && !name.startsWith("x-")) {
        // a plain static attribute (valueless and empty ones included): present with its
        // literal value, so the element itself survives emission (e.g. `<app-child html="fixed">`)
        jsxAttrs.push(stringAttribute(ctx, attr));
        continue;
      }
      if (!attrName || !attr.value.trim()) continue;
      let expr;
      try {
        if (kind === "angular") {
          expr = pipeExpression(
            ctx,
            attr.value,
            attr.valueStart,
            attr.valueMap
          );
        } else if (kind === "angular-event" || kind === "alpine-event") {
          expr = eventExpression(
            ctx,
            attr.value,
            attr.valueStart,
            attr.valueMap,
            kind === "angular-event"
          );
        } else if (kind === "structural") {
          expr = structuralExpression(
            ctx,
            attr.value,
            attr.valueStart,
            attr.valueMap
          );
        } else {
          expr = subExpression(ctx, attr.value, attr.valueStart, attr.valueMap);
        }
      } catch {
        // a value deep enough to exhaust the stack keeps its element, unparsed
        ctx.depth = 0;
        expr = unparsed(ctx, attr.valueStart, attr.valueStart + attr.rawLength);
      }
      if (!expr) continue;
      // a bare identifier that no inline state defined refers to the nearest
      // named component's state: `highlighted` -> `search_data.highlighted`
      if (
        expr.type === "Identifier" &&
        !isUnparsed(expr) &&
        !statements.some(
          (s) =>
            s.type === "VariableDeclaration" &&
            s.declarations.some((d) => d.id.name === expr.name)
        )
      ) {
        let scope = null;
        for (const s of namedScopes) {
          if (s.offset < attr.valueStart) scope = s;
        }
        if (scope) {
          expr = synthNode(
            ctx,
            "MemberExpression",
            {
              object: identifier(
                ctx,
                `${scope.name}_data`,
                expr.start,
                expr.start
              ),
              property: identifier(ctx, expr.name, expr.start, expr.end),
              computed: false,
              optional: false
            },
            expr.start,
            expr.end
          );
        }
      }
      jsxAttrs.push(jsxAttribute(ctx, attrName, expr, attr));
      bound = true;
    }
    // An element with a binding always emits. In a file that carries bindings, other
    // elements emit for their presence when they carry attributes or are custom elements
    // (a component no binding computes on still renders), but document-structure tags
    // never do.
    const custom = lowerTag.includes("-") && !NOT_CUSTOM_ELEMENTS.has(lowerTag);
    if (
      bound ||
      (!NEVER_EMIT.has(lowerTag) && (jsxAttrs.length > 0 || custom))
    ) {
      jsxElements.push(jsxElement(ctx, tag.name, jsxAttrs, tag.start, tag.end));
    }
  }

  if (statements.length === 0 && jsxElements.length === 0) return null;

  if (jsxElements.length > 0) {
    const first = jsxElements[0];
    const last = jsxElements[jsxElements.length - 1];
    const fragment = synthNode(
      ctx,
      "JSXFragment",
      {
        openingFragment: synthNode(
          ctx,
          "JSXOpeningFragment",
          { attributes: [], selfClosing: false },
          first.start,
          first.start + 1
        ),
        closingFragment: synthNode(
          ctx,
          "JSXClosingFragment",
          {},
          last.end - 1,
          last.end
        ),
        children: jsxElements
      },
      first.start,
      last.end
    );
    statements.push(
      synthNode(
        ctx,
        "ExpressionStatement",
        { expression: fragment },
        first.start,
        last.end
      )
    );
  }

  return {
    type: "File",
    program: {
      type: "Program",
      body: statements,
      sourceType: "module",
      start: 0,
      end: code.length,
      loc: { start: posOf(starts, 0), end: posOf(starts, code.length) }
    },
    comments: [],
    tokens: [],
    errors: []
  };
};
