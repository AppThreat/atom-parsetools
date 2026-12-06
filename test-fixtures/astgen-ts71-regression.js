// TypeScript 7.1 syntax and library defaults.
//
// Declaration files with import attributes on ambient modules
// (`declare module "*.css" with { type: "css" } { ... }`) do not parse in
// Babel 8; astgen blanks the attribute clause and keeps every offset. A
// project without its own `lib` gets lib.esnext, so ES2023 and later APIs are
// typed on both engines. With the native binary, the 7.1 checker also types
// imports matched by those ambient modules, source phase imports and
// `readonly.X` namespace references.
//
// The native checks need the Go binary (parsa/_deps/bin/parsa, or
// ASTGEN_NATIVE_BIN); without it they are skipped with a reason, unless
// ASTGEN_NATIVE_REQUIRED is set.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectType, readJson } from "./ast-regression-helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(here);
const fixtures = join(here, "projects", "ts71");
const exe = process.platform === "win32" ? ".exe" : "";
const nativeBinary =
  process.env.ASTGEN_NATIVE_BIN ||
  join(repo, "parsa", "_deps", "bin", `parsa${exe}`);
const haveBinary = existsSync(nativeBinary);
const outputs = [];
let skipped = 0;

if (process.env.ASTGEN_NATIVE_REQUIRED && !haveBinary) {
  console.error(
    `not ok - ASTGEN_NATIVE_REQUIRED is set and there is no binary at ${nativeBinary}`
  );
  process.exit(1);
}

const runAstgen = (project, env) => {
  const out = mkdtempSync(join(tmpdir(), "astgen-ts71-"));
  outputs.push(out);
  execFileSync(
    process.execPath,
    [join(repo, "astgen.js"), "-i", project, "-o", out, "-t", "ts"],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  return out;
};

const load = (project, out, relativeName) => {
  const astPath = join(out, `${relativeName}.json`);
  assert.ok(existsSync(astPath), `${relativeName} produced no AST`);
  const typemapPath = join(out, `${relativeName}.typemap`);
  return {
    relativeName,
    code: readFileSync(join(project, relativeName), "utf8"),
    ast: readJson(astPath).ast,
    typemap: existsSync(typemapPath) ? readJson(typemapPath) : {}
  };
};

const nodesOf = (node, found = []) => {
  if (Array.isArray(node)) {
    for (const child of node) {
      nodesOf(child, found);
    }
  } else if (node && typeof node === "object") {
    if (typeof node.type === "string") {
      found.push(node);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "loc") {
        nodesOf(value, found);
      }
    }
  }
  return found;
};

const checkAmbientModules = (file) => {
  assert.deepEqual(
    file.ast.errors ?? [],
    [],
    `${file.relativeName} parsed with errors`
  );
  const nodes = nodesOf(file.ast);
  const modules = nodes
    .filter((node) => node.type === "TSModuleDeclaration")
    .map((node) => node.id?.value);
  assert.deepEqual(
    modules,
    ["*.css", "*.txt"],
    "both ambient modules are kept"
  );
  // Offsets index the original text, so the type map and chen's line numbers line up.
  for (const name of ["sheet", "text"]) {
    const id = nodes.find(
      (node) => node.type === "Identifier" && node.name === name
    );
    assert.ok(id, `${name} is declared`);
    assert.equal(
      id.start,
      file.code.indexOf(`${name}:`),
      `${name} keeps its offset`
    );
  }
  const txt = nodes.find(
    (node) => node.type === "TSModuleDeclaration" && node.id?.value === "*.txt"
  );
  assert.equal(
    txt.loc.start.line,
    6,
    "the multi-line attribute clause keeps its lines"
  );
};

const checkEngine = (engine, env) => {
  const withConfig = join(fixtures, "with-config");
  const out = runAstgen(withConfig, env);
  checkAmbientModules(load(withConfig, out, "src/assets.d.ts"));
  for (const name of [
    "src/styles.ts",
    "src/wasm.ts",
    "src/namespaces.ts",
    "src/lazy.ts"
  ]) {
    load(withConfig, out, name);
  }

  const noConfig = join(fixtures, "no-config");
  const plainOut = runAstgen(noConfig, env);
  const collections = load(noConfig, plainOut, "src/collections.ts");
  expectType(collections, "lastPositive =", ["number", "number | undefined"]);
  console.log(
    `ok - ${engine}: ambient module attributes parse, lib.esnext is the default`
  );
  return { withConfig, out, noConfig, plainOut, collections };
};

try {
  checkEngine("ts6", { ASTGEN_TYPES: "ts6" });

  if (!haveBinary) {
    skipped++;
    console.log(
      `skip - native: no binary at ${nativeBinary}; run npm run test:native first`
    );
  } else {
    const { withConfig, out, collections } = checkEngine("native", {
      ASTGEN_TYPES: "native",
      ASTGEN_NATIVE_BIN: nativeBinary
    });
    const styles = load(withConfig, out, "src/styles.ts");
    expectType(styles, "sheet from", "CSSStyleSheet");
    expectType(styles, "notes from", "string");
    expectType(
      load(withConfig, out, "src/wasm.ts"),
      "wasmModule from",
      "AbstractModuleSource"
    );
    expectType(
      load(withConfig, out, "src/namespaces.ts"),
      "options:",
      "readonly.Options"
    );
    // The attributes of an import type are dropped, so chen reads the module name.
    expectType(
      load(withConfig, out, "src/lazy.ts"),
      "loadTheme()",
      '() => Promise<typeof import("*.css")>'
    );
    expectType(collections, "bucket =", "Array<number>");
    console.log(
      "ok - native: ambient module attributes, source phase imports and readonly.X are typed"
    );
  }
  console.log(
    `astgen TypeScript 7.1 regression tests passed${skipped ? ` (${skipped} skipped)` : ""}`
  );
} finally {
  for (const out of outputs) {
    rmSync(out, { recursive: true, force: true });
  }
}
