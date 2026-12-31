#!/usr/bin/env node
// Prepares the app a standalone file extracted for `cdxgen -t caxa --caxa-app-dir`, and checks
// what cdxgen made of it.
//
// Usage: describe-app.mjs prepare <CAXA_TEMP_DIR> <parsa dist>   prints the app directory
//        describe-app.mjs check <tool> <sbom>
//
// cdxgen finds the PHP parser on its own. It lists gems from a Gemfile.lock and native programs
// from a plugins-manifest.json, neither of which the file ships, so `prepare` writes them into the
// extracted copy.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SBOM = "sbom-parsa-postbuild.cdx.json";
const PHP = "pkg:composer/nikic/php-parser@";
const GEM = "pkg:gem/ruby_ast_gen@";
const PARSA = "pkg:golang/github.com/appthreat/atom-parsetools/parsa@";
const EXPECTED = {
  astgen: [PARSA],
  phpastgen: [PHP],
  rbastgen: [GEM],
  scalasem: [],
  parsetools: [PARSA, PHP, GEM]
};

const readJson = (file) => JSON.parse(readFileSync(file, "utf-8"));

/** The only extracted app in a caxa directory: apps/<identifier>/<attempt>. */
function findApp(caxaDir) {
  const apps = join(caxaDir, "apps");
  const found = readdirSync(apps).flatMap((id) =>
    readdirSync(join(apps, id))
      .map((attempt) => join(apps, id, attempt))
      .filter((path) => statSync(path).isDirectory())
  );
  if (found.length !== 1 || !existsSync(join(found[0], "package.json"))) {
    throw new Error(`expected one extracted app in ${apps}, found ${found}`);
  }
  return found[0];
}

function prepare(caxaDir, parsaDist) {
  const app = findApp(caxaDir);
  const ruby = join(app, "app", "plugins", "rubyastgen");
  if (existsSync(ruby)) {
    // build.sh removes racc from the bundle: the Ruby that runs the gem brings its own.
    const lock = readFileSync(
      join(root, "plugins", "rubyastgen", "Gemfile.lock"),
      "utf-8"
    )
      .split("\n")
      .filter((line) => !/^ +racc\b/.test(line));
    writeFileSync(join(ruby, "Gemfile.lock"), lock.join("\n"));
  }
  const binary = ["parsa", "parsa.exe"].find((name) =>
    existsSync(join(app, "app", name))
  );
  if (binary) {
    const directory = join(app, "parsa-sbom");
    mkdirSync(directory);
    copyFileSync(join(parsaDist, SBOM), join(directory, SBOM));
    const { component } = readJson(join(parsaDist, SBOM)).metadata;
    writeFileSync(
      join(directory, "plugins-manifest.json"),
      JSON.stringify({
        plugins: [
          {
            name: "parsa",
            binaryPath: `app/${binary}`,
            sbomFile: `parsa-sbom/${SBOM}`,
            component
          }
        ]
      })
    );
  }
  console.log(app);
}

function check(tool, file) {
  const purls = readJson(file).components.map(({ purl }) => purl || "");
  for (const expected of ["pkg:generic/oven-sh/bun@", ...EXPECTED[tool]]) {
    if (!purls.some((purl) => purl.startsWith(expected))) {
      throw new Error(`${file} does not list ${expected}`);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === "prepare" && args.length === 2) {
  prepare(...args);
} else if (command === "check" && args.length === 2) {
  check(...args);
} else {
  console.error("Usage: describe-app.mjs prepare|check <argument> <argument>");
  process.exitCode = 2;
}
