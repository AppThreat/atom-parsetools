// A dynamic import with a query or a fragment (`import("./helper.js?raw")`, Vite's
// `import("./logo.svg?url")`) names a module, and the suffix is not part of its path.
// TypeScript prints the suffix verbatim in the type strings it writes, where it would
// name a module that exists on no filesystem.

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createOutputRoot,
  readJson,
  runAstgen
} from "./ast-regression-helpers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(__dirname, "projects", "import-query-regression");
const outputRoot = createOutputRoot("atom-parsetools-import-query-");

const loadTypemap = (relativeName) => {
  const typemapPath = join(outputRoot, `${relativeName}.typemap`);
  assert.ok(existsSync(typemapPath), `${relativeName} produced no type map`);
  return readJson(typemapPath);
};

try {
  runAstgen(fixtureRoot, outputRoot);

  const types = Object.values(loadTypemap("dyn.ts"));
  const typeStrings = types.join(" | ");

  // no type string keeps a query or a fragment
  assert.ok(
    !typeStrings.includes("?raw") && !typeStrings.includes("#load"),
    `a query or a fragment survived in a type string: ${typeStrings}`
  );

  // and the modules the suffixes selected still carry their types
  assert.ok(
    types.some((t) => t.includes('typeof import("./helper")')),
    `no module type for "./helper": ${typeStrings}`
  );

  // a leading `#` names a subpath of the package's own `imports` field; it is no fragment
  // and must survive with its query stripped
  assert.ok(
    types.some((t) => t.includes('typeof import("#lib/db")')),
    `no module type for the "#lib/db" subpath: ${typeStrings}`
  );
  assert.ok(
    !typeStrings.includes('typeof import("")'),
    `a specifier was emptied: ${typeStrings}`
  );

  console.log("astgen import query regression tests passed");
} finally {
  rmSync(outputRoot, { recursive: true, force: true });
}
