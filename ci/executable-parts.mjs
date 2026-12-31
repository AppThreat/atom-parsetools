// What build-executable.mjs and build-standalone.mjs have in common: the check of the Bun
// version, the files each tool needs beside or inside its executable, and the licences.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { TYPESCRIPT_LIB } from "../lib/executable.js";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const windows = process.platform === "win32";
export const exe = windows ? ".exe" : "";

const MINIMUM_BUN = [1, 5, 0];

const PHP_PLUGIN = {
  needed: join("bin", "php-parse"),
  paths: ["autoload.php", "bin", "composer", "nikic"]
};
const RUBY_PLUGIN = {
  needed: join("rubyastgen", "bundle", "ruby"),
  paths: [join("rubyastgen", "bundle")]
};

/**
 * What each tool needs besides its code.
 *
 * - `assets`: read with node:fs inside the executable, so they are embedded: the scalasem API
 *   tables, and the standard library declarations the TypeScript 6 type maps are computed from.
 * - `files` and `plugins`: read by other programs (php, ruby, the Scala compiler), so they have
 *   to be on disk beside the executable.
 * - `parsa`: whether the tool starts parsa for native type maps.
 */
export const TOOLS = {
  astgen: { assets: [TYPESCRIPT_LIB], files: [], plugins: [], parsa: true },
  phpastgen: {
    assets: [],
    files: ["phpbatch.php", "php.ini"],
    plugins: [PHP_PLUGIN],
    parsa: false
  },
  rbastgen: { assets: [], files: [], plugins: [RUBY_PLUGIN], parsa: false },
  scalasem: {
    assets: [join("lib", "scalasem", "rules")],
    files: [join("lib", "scalasem", "inspector", "ScalasemInspector.scala")],
    plugins: [],
    parsa: false
  }
};

const tools = Object.values(TOOLS);
/** The four tools behind one entry, which needs what each of them needs. */
export const COMBINED = {
  assets: tools.flatMap(({ assets }) => assets),
  files: tools.flatMap(({ files }) => files),
  plugins: tools.flatMap(({ plugins }) => plugins),
  parsa: true
};

/**
 * The version of a Bun executable, which has to be new enough to compile the tools.
 *
 * @param {string} bun path or name of the executable
 * @returns {string}
 */
export function checkBun(bun) {
  const version = spawnSync(bun, ["--version"], { encoding: "utf-8" });
  if (version.status !== 0) {
    throw new Error(`cannot run ${bun}`);
  }
  const found = version.stdout.trim();
  const parts = found.split(/[.+-]/).map(Number);
  const older = MINIMUM_BUN.some(
    (wanted, i) =>
      parts[i] < wanted &&
      MINIMUM_BUN.slice(0, i).every((w, j) => parts[j] === w)
  );
  if (older) {
    throw new Error(
      `Bun ${MINIMUM_BUN.join(".")} or newer is needed, ${bun} is ${found}`
    );
  }
  return found;
}

/** Requires the plugins that build.sh makes. */
export function checkPlugins({ plugins }) {
  for (const { needed } of plugins) {
    if (!existsSync(join(root, "plugins", needed))) {
      throw new Error(
        `plugins/${needed} is missing; run build.sh or pass --without-plugins`
      );
    }
  }
}

/** Requires TypeScript 6 to be installed where the executable expects its declarations. */
export function checkTypescript() {
  const require = createRequire(join(root, "package.json"));
  const typescript = createRequire(require.resolve("@typescript/typescript6"));
  const installed = dirname(typescript.resolve("@typescript/old"));
  if (relative(root, installed) !== join(TYPESCRIPT_LIB)) {
    throw new Error(
      `expected TypeScript 6 in ${TYPESCRIPT_LIB}, found ${installed}`
    );
  }
}

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

/**
 * Copies the files that have to be on disk beside an executable. Plugins that were not built
 * are left out; checkPlugins is what requires them.
 *
 * @param {string} target the directory of the executable
 * @param {{ files: string[], plugins: Object[], parsa: boolean }} needs an entry of TOOLS
 * @param {string} [parsa] a parsa binary to ship
 */
export function copySupportFiles(target, needs, parsa) {
  for (const file of needs.files) {
    copy(join(root, file), join(target, file));
  }
  for (const path of needs.plugins.flatMap((p) => p.paths)) {
    const plugin = join("plugins", path);
    if (existsSync(join(root, plugin))) {
      copy(join(root, plugin), join(target, plugin));
    }
  }
  if (parsa && needs.parsa) {
    const binary = join(target, `parsa${exe}`);
    copyFileSync(parsa, binary);
    chmodSync(binary, 0o755);
  }
}

/** The npm packages the tools run with, as paths relative to the package root. */
export function productionPackages() {
  const lock = JSON.parse(
    readFileSync(join(root, "package-lock.json"), "utf-8")
  );
  return Object.entries(lock.packages)
    .filter(
      ([path, entry]) =>
        path && !entry.dev && !entry.optional && existsSync(join(root, path))
    )
    .map(([path]) => path);
}

/**
 * Copies the licences of the npm packages compiled into an executable. A package that publishes
 * no licence file gets a note of the licence its package.json declares.
 *
 * @param {string} target the directory to write them to, one directory for each package
 */
export function copyPackageLicenses(target) {
  for (const path of productionPackages()) {
    const directory = join(root, path);
    const own = join(target, path.replaceAll("node_modules/", ""));
    mkdirSync(own, { recursive: true });
    const files = readdirSync(directory).filter((file) =>
      /^(licen[cs]e|copying|notice|thirdpartynotice)/i.test(file)
    );
    for (const file of files) {
      copy(join(directory, file), join(own, file));
    }
    if (!files.length) {
      const { name, version, license, author, repository } = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf-8")
      );
      if (!license) {
        throw new Error(`${name} has no licence file and declares no licence`);
      }
      const by = author?.name || author;
      const source = repository?.url || repository;
      writeFileSync(
        join(own, "LICENSE.txt"),
        `${name} ${version}\nLicence declared in its package.json: ${license}\n${by ? `Author: ${by}\n` : ""}${source ? `Source: ${source}\n` : ""}`
      );
    }
  }
}
