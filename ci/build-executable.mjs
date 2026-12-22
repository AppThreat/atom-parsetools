#!/usr/bin/env node
// Builds the four tools as one Bun executable and lays out the directory it ships in.
//
// Usage: node ci/build-executable.mjs --out <dir> [--bun <path>] [--parsa <path>]
//                                     [--without-plugins]
//
//   --bun              Bun 1.5.0 or newer; default BUN_COMPILER, else `bun` on PATH
//   --out              the directory to create; it must not exist or be empty
//   --parsa            a parsa binary to ship beside the executable for native type maps
//   --without-plugins  do not require the PHP and Ruby plugins that build.sh makes
//
// The executable is built for the platform this script runs on.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { TYPESCRIPT_LIB } from "../lib/executable.js";

const MINIMUM_BUN = [1, 5, 0];
const NAMES = ["astgen", "phpastgen", "rbastgen", "scalasem"];
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";

function fail(message) {
  console.error(`build-executable: ${message}`);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    bun: { type: "string" },
    out: { type: "string" },
    parsa: { type: "string" },
    "without-plugins": { type: "boolean", default: false }
  }
});
if (!values.out) {
  fail("--out <dir> is required");
}
const bun = values.bun || process.env.BUN_COMPILER || "bun";
const out = resolve(values.out);

const version = spawnSync(bun, ["--version"], { encoding: "utf-8" });
if (version.status !== 0) {
  fail(`cannot run ${bun}`);
}
const found = version.stdout.trim();
const parts = found.split(/[.+-]/).map(Number);
const older = MINIMUM_BUN.some(
  (wanted, i) =>
    parts[i] < wanted && MINIMUM_BUN.slice(0, i).every((w, j) => parts[j] === w)
);
if (older) {
  fail(`Bun ${MINIMUM_BUN.join(".")} or newer is needed, ${bun} is ${found}`);
}

const plugins = join(root, "plugins");
if (!values["without-plugins"]) {
  for (const needed of [
    join("bin", "php-parse"),
    join("rubyastgen", "bundle", "ruby")
  ]) {
    if (!existsSync(join(plugins, needed))) {
      fail(
        `plugins/${needed} is missing; run build.sh or pass --without-plugins`
      );
    }
  }
}
if (existsSync(out) && readdirSync(out).length) {
  fail(`${out} is not empty`);
}
mkdirSync(out, { recursive: true });

// Read with node:fs inside the executable, so they are embedded: the scalasem API tables, and
// the standard library declarations the TypeScript 6 type maps are computed from.
const require = createRequire(join(root, "package.json"));
const typescript = createRequire(require.resolve("@typescript/typescript6"));
const typescriptLib = dirname(typescript.resolve("@typescript/old"));
if (relative(root, typescriptLib) !== join(TYPESCRIPT_LIB)) {
  fail(`expected TypeScript 6 in ${TYPESCRIPT_LIB}, found ${typescriptLib}`);
}
const assets = [join("lib", "scalasem", "rules"), TYPESCRIPT_LIB];

// The build warns about code it cannot see through. All of it is expected:
// - lib/largeFileAst.js "looked for on disk": that branch of astgen.js is only taken under Node
//   and Bun; an executable starts itself with LARGE_FILE_FLAG instead.
// - the watchdog of supervise.js is a worker started from source text and runs interpreted.
// - lib/typemap/native.mjs resolves the parsa platform packages, which are not installed in a
//   checkout and are never looked up by an executable.
// - TypeScript's optional source-map-support, its plugin loader (both unused here) and its
//   uses of its own file name, which adaptTypeScriptSystem answers.
// - regular expressions built at run time.
//
// The autoload switches keep a bunfig.toml, .env, tsconfig.json or package.json of the scanned
// project from configuring the tool.
const build = spawnSync(
  bun,
  [
    "compile",
    "parsetools.js",
    "--no-script",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    ...assets.flatMap((asset) => ["--asset", asset]),
    "--outfile",
    join(out, `parsetools${exe}`)
  ],
  { cwd: root, stdio: "inherit" }
);
if (build.status !== 0) {
  fail("bun compile failed");
}

// The names the tools are run by. Symlinks need a privilege on Windows, so those are copies.
for (const name of NAMES) {
  if (windows) {
    copyFileSync(join(out, "parsetools.exe"), join(out, `${name}.exe`));
  } else {
    symlinkSync("parsetools", join(out, name));
  }
}

// Files that other programs read: php and ruby the plugins and the batch driver, the Scala
// compiler the inspector.
const inspector = join(
  "lib",
  "scalasem",
  "inspector",
  "ScalasemInspector.scala"
);
for (const file of ["phpbatch.php", "php.ini", "LICENSE", inspector]) {
  mkdirSync(dirname(join(out, file)), { recursive: true });
  copyFileSync(join(root, file), join(out, file));
}
if (existsSync(plugins)) {
  cpSync(plugins, join(out, "plugins"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => !/[\\/]\.(gitkeep|npmignore)$/.test(source)
  });
}
if (values.parsa) {
  const target = join(out, `parsa${exe}`);
  copyFileSync(values.parsa, target);
  chmodSync(target, 0o755);
}

// The licences of the npm packages compiled into the executable. The plugins carry their own.
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf-8"));
for (const [path, entry] of Object.entries(lock.packages)) {
  const directory = join(root, path);
  if (!path || entry.dev || entry.optional || !existsSync(directory)) {
    continue;
  }
  const target = join(out, "licenses", path.replaceAll("node_modules/", ""));
  for (const file of readdirSync(directory)) {
    if (/^(licen[cs]e|copying|notice|thirdpartynotice)/i.test(file)) {
      mkdirSync(target, { recursive: true });
      cpSync(join(directory, file), join(target, file), { recursive: true });
    }
  }
}

console.log(`Executable and its files are in ${out}`);
