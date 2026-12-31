#!/usr/bin/env node
// Builds each command of the package as one file that needs no Node.js or Bun: the tool compiled
// ahead of time by Bun and packed by caxa with the files that other programs read. PHP, Ruby
// and a JDK are still needed for their languages.
//
// Usage: node ci/build-standalone.mjs --out <dir> --platform <name> [--tool <name>]...
//                                     [--bun <path>] [--parsa <path>] [--without-plugins]
//
//   --out              the directory to write to
//   --platform         the name of this host in the file names, such as linux-amd64-musl
//   --tool             astgen, phpastgen, rbastgen, scalasem or parsetools (all four behind one
//                      entry); repeatable, default all five
//   --bun              the Bun release that bun.json names (see setup-bun.mjs); default
//                      BUN_COMPILER, else `bun` on PATH
//   --parsa            a parsa binary to pack into astgen and parsetools for native type maps
//   --without-plugins  do not require the PHP and Ruby plugins that build.sh makes
//
// For each tool it writes <tool>-<platform>[.exe], its .sha256 and <tool>-<platform>-metadata.json.
// Bun cannot compile ahead of time for another platform, so --platform has to name this host.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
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
  productionPackages,
  root,
  TOOLS
} from "./executable-parts.mjs";
import { hostPlatform } from "./host.mjs";

const targets = { ...TOOLS, parsetools: COMBINED };
const pinned = JSON.parse(
  readFileSync(join(root, "ci", "bun.json"), "utf-8")
).version;

const { values } = parseArgs({
  options: {
    bun: { type: "string" },
    out: { type: "string" },
    parsa: { type: "string" },
    platform: { type: "string" },
    tool: { type: "string", multiple: true },
    "without-plugins": { type: "boolean", default: false }
  }
});

/** The absolute path of a command, because the builds run in another directory. */
function locate(command) {
  if (basename(command) !== command) {
    return resolve(command);
  }
  const name = command.endsWith(exe) ? command : `${command}${exe}`;
  const directory = (process.env.PATH || "")
    .split(delimiter)
    .find((entry) => entry && existsSync(join(entry, name)));
  if (!directory) {
    throw new Error(`${command} was not found on PATH`);
  }
  return resolve(directory, name);
}

function checkArguments() {
  if (!values.out || !values.platform) {
    throw new Error("--out <dir> and --platform <name> are required");
  }
  if (values.platform !== hostPlatform()) {
    throw new Error(
      `this host builds for ${hostPlatform()}, not for ${values.platform}`
    );
  }
  const names = [...new Set(values.tool || Object.keys(targets))];
  for (const name of names) {
    if (!Object.hasOwn(targets, name)) {
      throw new Error(
        `unknown tool ${name}; the tools are ${Object.keys(targets).join(", ")}`
      );
    }
    if (!values["without-plugins"]) {
      checkPlugins(targets[name]);
    }
  }
  if (values.parsa && !statSync(values.parsa).isFile()) {
    throw new Error(`${values.parsa} is not a file`);
  }
  checkTypescript();
  const bun = locate(values.bun || process.env.BUN_COMPILER || "bun");
  // The licence text that is packed is the one of the pinned release.
  const found = checkBun(bun);
  if (found !== pinned) {
    throw new Error(
      `Bun ${pinned} is needed, ${bun} is ${found}; ci/setup-bun.mjs downloads it`
    );
  }
  return { names, bun };
}

/** Copies the code of the package and of the npm packages it runs with. */
function stageSources(staging) {
  const sources = readdirSync(root).filter((name) => name.endsWith(".js"));
  // The nested packages of a package are copied with it.
  const packages = productionPackages().filter(
    (path) => path.split("node_modules/").length === 2
  );
  for (const name of ["package.json", "lib", ...sources, ...packages]) {
    cpSync(join(root, name), join(staging, name), {
      recursive: true,
      verbatimSymlinks: true
    });
  }
  // Bun looks for a tsconfig.json in the parent directories too, and the staging directory is
  // inside a temporary directory that other users may write to.
  writeFileSync(join(staging, "tsconfig.json"), "{}\n");
}

/** Lays out `app/`, the directory in which caxa puts the compiled program. */
function stageApp(staging, needs) {
  const app = join(staging, "app");
  rmSync(app, { recursive: true, force: true });
  mkdirSync(app);
  copySupportFiles(app, needs, values.parsa);
  copyFileSync(join(root, "LICENSE"), join(app, "LICENSE"));
  // The plugins carry their own licences.
  const licenses = join(app, "licenses");
  copyPackageLicenses(licenses);
  mkdirSync(join(licenses, "bun"));
  copyFileSync(
    join(root, "ci", "licenses", `bun-v${pinned}.txt`),
    join(licenses, "bun", "LICENSE.txt")
  );
  // The program that unpacks the file is caxa's.
  mkdirSync(join(licenses, "@cdxgen", "caxa"), { recursive: true });
  copyFileSync(
    join(dirname(caxa), "..", "LICENSE"),
    join(licenses, "@cdxgen", "caxa", "LICENSE")
  );
  if (values.parsa && needs.parsa) {
    mkdirSync(join(licenses, "parsa"));
    copyFileSync(
      join(root, "parsa", "THIRD-PARTY-NOTICES.md"),
      join(licenses, "parsa", "THIRD-PARTY-NOTICES.md")
    );
  }
}

// caxa reads settings from CAXA_ variables, two of which leave files out of the first
// extraction. NODE_OPTIONS and BUN_ variables could load other code into the build.
function buildEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(CAXA_|BUN_|NODE_OPTIONS$)/i.test(name)
    )
  );
}

/**
 * Compiles and packs one tool. The build warns about the same code as build-executable.mjs,
 * which says why each warning is expected.
 */
function build(name, staging, out, bun) {
  const output = join(out, `${name}-${values.platform}${exe}`);
  const metadata = join(out, `${name}-${values.platform}-metadata.json`);
  const result = spawnSync(
    process.execPath,
    [
      caxa,
      "--input",
      staging,
      "--output",
      output,
      "--metadata-file",
      metadata,
      "--runtime",
      "bun",
      "--bun-mode",
      "aot",
      "--bun",
      bun,
      "--entry",
      `${name}.js`,
      ...targets[name].assets.map(
        (asset) => `--bun-build-arg=--asset=${asset.replaceAll("\\", "/")}`
      ),
      // The code is in the compiled program. What remains is app/ and package.json.
      ...["node_modules", "lib", "*.js", "tsconfig.json"].flatMap((pattern) => [
        "--exclude",
        pattern
      ])
    ],
    { cwd: staging, env: buildEnvironment(), stdio: "inherit" }
  );
  if (result.status !== 0) {
    throw new Error(`caxa failed for ${name}`);
  }
  const hash = createHash("sha256").update(readFileSync(output)).digest("hex");
  writeFileSync(`${output}.sha256`, `${hash}  ${basename(output)}\n`);
  console.log(`${output}: ${(statSync(output).size / 1e6).toFixed(1)} MB`);
}

const caxa = createRequire(join(root, "package.json")).resolve("@cdxgen/caxa");
let staging;
try {
  const { names, bun } = checkArguments();
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  staging = realpathSync(mkdtempSync(join(tmpdir(), "parsetools-build-")));
  stageSources(staging);
  for (const name of names) {
    stageApp(staging, targets[name]);
    build(name, staging, out, bun);
  }
} catch (error) {
  console.error(`build-standalone: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (staging) {
    rmSync(staging, { recursive: true, force: true });
  }
}
