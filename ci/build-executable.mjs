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
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import {
  checkBun,
  checkPlugins,
  checkTypescript,
  COMBINED,
  copyPackageLicenses,
  copySupportFiles,
  exe,
  root,
  TOOLS,
  windows
} from "./executable-parts.mjs";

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

try {
  checkBun(bun);
  checkTypescript();
  if (!values["without-plugins"]) {
    checkPlugins(COMBINED);
  }
} catch (error) {
  fail(error.message);
}
if (existsSync(out) && readdirSync(out).length) {
  fail(`${out} is not empty`);
}
mkdirSync(out, { recursive: true });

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
    ...COMBINED.assets.flatMap((asset) => ["--asset", asset]),
    "--outfile",
    join(out, `parsetools${exe}`)
  ],
  { cwd: root, stdio: "inherit" }
);
if (build.status !== 0) {
  fail("bun compile failed");
}

// The names the tools are run by. Symlinks need a privilege on Windows, so those are copies.
for (const name of Object.keys(TOOLS)) {
  if (windows) {
    copyFileSync(join(out, "parsetools.exe"), join(out, `${name}.exe`));
  } else {
    symlinkSync("parsetools", join(out, name));
  }
}

copySupportFiles(out, COMBINED, values.parsa);
copyFileSync(join(root, "LICENSE"), join(out, "LICENSE"));
// The plugins carry their own licences.
copyPackageLicenses(join(out, "licenses"));

console.log(`Executable and its files are in ${out}`);
